require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const VERIFY_WALLET = process.env.VERIFY_WALLET;
const REQUIRED_GRAM = 0.05;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

// إنشاء الجداول تلقائياً إذا لم تكن موجودة
async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      telegram_id BIGINT PRIMARY KEY,
      username VARCHAR(100),
      wallet_address VARCHAR(120) UNIQUE,
      is_verified BOOLEAN DEFAULT FALSE,
      verified_at TIMESTAMP,
      verify_tx_hash VARCHAR(128) UNIQUE,
      energy INT DEFAULT 20,
      max_energy INT DEFAULT 20,
      last_energy_update TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      vault_token_balance NUMERIC(20, 6) DEFAULT 0,
      boost_multiplier INT DEFAULT 1,
      boost_expires_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS vault_rounds (
      round_id SERIAL PRIMARY KEY,
      max_hp BIGINT NOT NULL DEFAULT 100000,
      current_hp BIGINT NOT NULL DEFAULT 100000,
      reward_pool NUMERIC(20, 6) NOT NULL,
      last_hit_bonus_pct NUMERIC(5, 2) DEFAULT 7.00,
      top3_bonus_pct NUMERIC(5, 2) DEFAULT 13.00,
      contribution_pool_pct NUMERIC(5, 2) DEFAULT 80.00,
      last_hitter_id BIGINT REFERENCES users(telegram_id),
      status VARCHAR(20) DEFAULT 'active',
      starts_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      ends_at TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contributions (
      id SERIAL PRIMARY KEY,
      round_id INT REFERENCES vault_rounds(round_id) ON DELETE CASCADE,
      telegram_id BIGINT REFERENCES users(telegram_id) ON DELETE CASCADE,
      damage_points BIGINT DEFAULT 0,
      reward_claimed NUMERIC(20, 6) DEFAULT 0,
      UNIQUE(round_id, telegram_id)
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT REFERENCES users(telegram_id),
      tx_type VARCHAR(30),
      amount_gram NUMERIC(20, 6) DEFAULT 0,
      amount_token NUMERIC(20, 6) DEFAULT 0,
      tx_hash VARCHAR(128),
      status VARCHAR(20) DEFAULT 'confirmed',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

// التحقق من صحة بيانات Telegram Mini App (initData)
function verifyTelegramInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(BOT_TOKEN)
    .digest();

  const calculatedHash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  if (calculatedHash !== hash) return null;

  const userJson = params.get('user');
  return userJson ? JSON.parse(userJson) : null;
}

// تجدد الطاقة تلقائياً (+1 كل 3 دقائق)
function calculateRegeneratedEnergy(user) {
  const now = Date.now();
  const lastUpdate = new Date(user.last_energy_update).getTime();
  const minutesPassed = Math.floor((now - lastUpdate) / (3 * 60 * 1000));
  const gained = Math.max(0, minutesPassed);
  const newEnergy = Math.min(user.max_energy, user.energy + gained);
  return {
    energy: newEnergy,
    lastEnergyUpdate: gained > 0 ? new Date(lastUpdate + gained * 3 * 60 * 1000) : new Date(lastUpdate)
  };
}

// جلب الجولة النشطة أو إنشاء جولة جديدة (كل جولة 6 ساعات)
async function getOrCreateActiveRound(client) {
  let res = await client.query(
    `SELECT * FROM vault_rounds WHERE status = 'active' ORDER BY round_id DESC LIMIT 1`
  );

  if (res.rows.length > 0) {
    const round = res.rows[0];
    if (new Date() > new Date(round.ends_at)) {
      await client.query(`UPDATE vault_rounds SET status = 'expired' WHERE round_id = $1`, [round.round_id]);
    } else {
      return round;
    }
  }

  const endsAt = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const newRound = await client.query(
    `INSERT INTO vault_rounds (max_hp, current_hp, reward_pool, ends_at)
     VALUES ($1, $1, $2, $3) RETURNING *`,
    [100000, 10000, endsAt]
  );
  return newRound.rows[0];
}

// فحص صحة عمل السيرفر
app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'Lost Vaults API' });
});

// تسجيل الدخول وجلب حالة اللاعب والجولة
app.post('/api/auth/telegram', async (req, res) => {
  const { initData } = req.body;
  const tgUser = verifyTelegramInitData(initData);
  if (!tgUser) {
    return res.status(401).json({ error: 'Invalid Telegram initData' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let userRes = await client.query(`SELECT * FROM users WHERE telegram_id = $1`, [tgUser.id]);
    let user;

    if (userRes.rows.length === 0) {
      const insertRes = await client.query(
        `INSERT INTO users (telegram_id, username) VALUES ($1, $2) RETURNING *`,
        [tgUser.id, tgUser.username || tgUser.first_name || 'Player']
      );
      user = insertRes.rows[0];
    } else {
      user = userRes.rows[0];
      const regen = calculateRegeneratedEnergy(user);
      if (regen.energy !== user.energy || regen.lastEnergyUpdate.getTime() !== new Date(user.last_energy_update).getTime()) {
        const upd = await client.query(
          `UPDATE users SET energy = $1, last_energy_update = $2 WHERE telegram_id = $3 RETURNING *`,
          [regen.energy, regen.lastEnergyUpdate, user.telegram_id]
        );
        user = upd.rows[0];
      }
    }

    const round = await getOrCreateActiveRound(client);
    await client.query('COMMIT');

    res.json({ user, round, verifyWallet: VERIFY_WALLET, requiredGram: REQUIRED_GRAM });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
});

// توثيق المحفظة بـ 0.05 Gram
app.post('/api/wallet/verify', async (req, res) => {
  const { initData, walletAddress, txHash, amountGram } = req.body;
  const tgUser = verifyTelegramInitData(initData);
  if (!tgUser) return res.status(401).json({ error: 'Unauthorized' });

  if (!walletAddress || !txHash || Number(amountGram) < REQUIRED_GRAM) {
    return res.status(400).json({ error: '0.05 Gram verification transaction is required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existingWallet = await client.query(
      `SELECT telegram_id FROM users WHERE wallet_address = $1 AND telegram_id <> $2`,
      [walletAddress, tgUser.id]
    );
    if (existingWallet.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Wallet already linked to another account' });
    }

    const txExists = await client.query(`SELECT id FROM transactions WHERE tx_hash = $1`, [txHash]);
    if (txExists.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Transaction hash already used' });
    }

    const updatedUser = await client.query(
      `UPDATE users
       SET wallet_address = $1,
           is_verified = TRUE,
           verified_at = CURRENT_TIMESTAMP,
           verify_tx_hash = $2,
           energy = energy + 50,
           vault_token_balance = vault_token_balance + 100
       WHERE telegram_id = $3
       RETURNING *`,
      [walletAddress, txHash, tgUser.id]
    );

    await client.query(
      `INSERT INTO transactions (telegram_id, tx_type, amount_gram, amount_token, tx_hash)
       VALUES ($1, 'verify_005_gram', $2, 100, $3)`,
      [tgUser.id, Number(amountGram), txHash]
    );

    await client.query('COMMIT');
    res.json({ verified: true, user: updatedUser.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Verification failed' });
  } finally {
    client.release();
  }
});

// توجيه ضربة للصندوق وحساب الجوائز عند كسره
app.post('/api/round/hit', async (req, res) => {
  const { initData } = req.body;
  const tgUser = verifyTelegramInitData(initData);
  if (!tgUser) return res.status(401).json({ error: 'Unauthorized' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const userRes = await client.query(`SELECT * FROM users WHERE telegram_id = $1 FOR UPDATE`, [tgUser.id]);
    if (userRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User not found' });
    }

    const user = userRes.rows[0];
    if (!user.is_verified) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Verify wallet with 0.05 Gram first' });
    }

    const regen = calculateRegeneratedEnergy(user);
    if (regen.energy < 1) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Not enough energy' });
    }

    const round = await getOrCreateActiveRound(client);
    const activeMultiplier =
      user.boost_expires_at && new Date(user.boost_expires_at) > new Date()
        ? user.boost_multiplier
        : 1;

    const baseDamage = 10 * activeMultiplier;
    const appliedDamage = Math.min(baseDamage, round.current_hp);
    const newHp = round.current_hp - appliedDamage;

    const updUser = await client.query(
      `UPDATE users
       SET energy = $1, last_energy_update = $2
       WHERE telegram_id = $3 RETURNING *`,
      [regen.energy - 1, regen.lastEnergyUpdate, user.telegram_id]
    );

    await client.query(
      `INSERT INTO contributions (round_id, telegram_id, damage_points)
       VALUES ($1, $2, $3)
       ON CONFLICT (round_id, telegram_id)
       DO UPDATE SET damage_points = contributions.damage_points + EXCLUDED.damage_points`,
      [round.round_id, user.telegram_id, appliedDamage]
    );

    let brokenSummary = null;

    if (newHp <= 0) {
      await client.query(
        `UPDATE vault_rounds
         SET current_hp = 0, status = 'broken', last_hitter_id = $1
         WHERE round_id = $2`,
        [user.telegram_id, round.round_id]
      );

      // 80% مساهمة عامة، 7% ضربة أخيرة، 13% أعلى 3 مساهمين
      const poolAmount = Number(round.reward_pool);
      const lastHitReward = poolAmount * 0.07;
      const top3Pool = poolAmount * 0.13;
      const contribPool = poolAmount * 0.80;

      const contribsRes = await client.query(
        `SELECT telegram_id, damage_points FROM contributions
         WHERE round_id = $1 ORDER BY damage_points DESC`,
        [round.round_id]
      );

      const totalDamage = contribsRes.rows.reduce((sum, r) => sum + Number(r.damage_points), 0);
      const top3Weights = [0.50, 0.30, 0.20];

      for (const row of contribsRes.rows) {
        const share = totalDamage > 0 ? (Number(row.damage_points) / totalDamage) * contribPool : 0;
        await client.query(
          `UPDATE contributions SET reward_claimed = reward_claimed + $1
           WHERE round_id = $2 AND telegram_id = $3`,
          [share, round.round_id, row.telegram_id]
        );
        await client.query(
          `UPDATE users SET vault_token_balance = vault_token_balance + $1 WHERE telegram_id = $2`,
          [share, row.telegram_id]
        );
      }

      await client.query(
        `UPDATE contributions SET reward_claimed = reward_claimed + $1
         WHERE round_id = $2 AND telegram_id = $3`,
        [lastHitReward, round.round_id, user.telegram_id]
      );
      await client.query(
        `UPDATE users SET vault_token_balance = vault_token_balance + $1 WHERE telegram_id = $2`,
        [lastHitReward, user.telegram_id]
      );

      for (let i = 0; i < Math.min(3, contribsRes.rows.length); i++) {
        const topReward = top3Pool * top3Weights[i];
        await client.query(
          `UPDATE contributions SET reward_claimed = reward_claimed + $1
           WHERE round_id = $2 AND telegram_id = $3`,
          [topReward, round.round_id, contribsRes.rows[i].telegram_id]
        );
        await client.query(
          `UPDATE users SET vault_token_balance = vault_token_balance + $1 WHERE telegram_id = $2`,
          [topReward, contribsRes.rows[i].telegram_id]
        );
      }

      brokenSummary = {
        roundId: round.round_id,
        lastHitterId: user.telegram_id,
        lastHitReward
      };

      await getOrCreateActiveRound(client);
    } else {
      await client.query(
        `UPDATE vault_rounds SET current_hp = $1 WHERE round_id = $2`,
        [newHp, round.round_id]
      );
    }

    const currentRound = await getOrCreateActiveRound(client);
    await client.query('COMMIT');

    res.json({
      user: updUser.rows[0],
      round: currentRound,
      damageDealt: appliedDamage,
      brokenSummary
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Hit failed' });
  } finally {
    client.release();
  }
});

// المتصدرون في الجولة الحالية
app.get('/api/round/leaderboard', async (req, res) => {
  try {
    const roundRes = await pool.query(
      `SELECT * FROM vault_rounds WHERE status = 'active' ORDER BY round_id DESC LIMIT 1`
    );
    if (roundRes.rows.length === 0) return res.json({ leaders: [] });

    const round = roundRes.rows[0];
    const leaders = await pool.query(
      `SELECT c.telegram_id, u.username, c.damage_points
       FROM contributions c
       JOIN users u ON u.telegram_id = c.telegram_id
       WHERE c.round_id = $1
       ORDER BY c.damage_points DESC
       LIMIT 20`,
      [round.round_id]
    );

    res.json({ round, leaders: leaders.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load leaderboard' });
  }
});

const PORT = process.env.PORT || 3000;
initDatabase()
  .then(() => {
    app.listen(PORT, () => console.log(`Lost Vaults API running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('Database init failed:', err);
    process.exit(1);
  });
