const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

if (!process.env.DATABASE_URL && process.env.NODE_ENV === 'production') {
  throw new Error('Production requires DATABASE_URL from your Neon PostgreSQL project.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX || 5),
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000,
  ...(process.env.DATABASE_URL ? { ssl: { rejectUnauthorized: false } } : {})
});

// Convert the starter's SQLite-style positional placeholders to PostgreSQL.
function pgSql(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

async function initializeDatabase() {
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    access_until TEXT,
    access_source TEXT,
    paystack_customer_code TEXT,
    subscription_code TEXT,
    subscription_email_token TEXT,
    subscription_status TEXT,
    subscription_plan_code TEXT,
    last_payment_at TEXT
  )`);
  const userColumns = {
    access_until: 'TEXT', access_source: 'TEXT', paystack_customer_code: 'TEXT',
    subscription_code: 'TEXT', subscription_email_token: 'TEXT',
    subscription_status: 'TEXT', subscription_plan_code: 'TEXT', last_payment_at: 'TEXT'
  };
  for (const [name, type] of Object.entries(userColumns)) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${name} ${type}`);
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS payments (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    reference TEXT NOT NULL UNIQUE,
    plan TEXT NOT NULL,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_key TEXT PRIMARY KEY,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS invite_redemptions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
    redeemed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    access_until TEXT NOT NULL
  )`);
  // connect-pg-simple-compatible session table, stored in the same durable DB.
  await pool.query(`CREATE TABLE IF NOT EXISTS user_sessions (
    sid VARCHAR NOT NULL PRIMARY KEY,
    sess JSON NOT NULL,
    expire TIMESTAMP(6) NOT NULL
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS user_sessions_expire_idx ON user_sessions (expire)');
}

const ready = initializeDatabase();

async function queryWith(executor, sql, params = []) {
  await ready;
  return executor.query(pgSql(sql), params);
}
async function run(sql, params = []) {
  const result = await queryWith(pool, sql, params);
  return { id: result.rows[0]?.id ?? null, changes: result.rowCount ?? 0 };
}
async function get(sql, params = []) {
  const result = await queryWith(pool, sql, params);
  return result.rows[0];
}
async function all(sql, params = []) {
  const result = await queryWith(pool, sql, params);
  return result.rows;
}
async function transaction(work) {
  await ready;
  const client = await pool.connect();
  const txRun = async (sql, params = []) => {
    const result = await client.query(pgSql(sql), params);
    return { id: result.rows[0]?.id ?? null, changes: result.rowCount ?? 0 };
  };
  const txGet = async (sql, params = []) => {
    const result = await client.query(pgSql(sql), params);
    return result.rows[0];
  };
  const txAll = async (sql, params = []) => {
    const result = await client.query(pgSql(sql), params);
    return result.rows;
  };
  try {
    await client.query('BEGIN');
    const value = await work({ run: txRun, get: txGet, all: txAll });
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function createUser(email, password) {
  const hash = await bcrypt.hash(password, 12);
  const result = await run('INSERT INTO users(email,password_hash) VALUES(?,?) RETURNING id', [email, hash]);
  return get('SELECT id,email,access_until,access_source FROM users WHERE id=?', [result.id]);
}
async function verifyUser(email, password) {
  const user = await get('SELECT * FROM users WHERE email=?', [email]);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) return null;
  return publicUser(user);
}
function publicUser(user) {
  return user && ({ id: user.id, email: user.email, access_until: user.access_until, access_source: user.access_source });
}
async function findUser(id) {
  return publicUser(await get('SELECT * FROM users WHERE id=?', [id]));
}

module.exports = { pool, ready, run, get, all, transaction, createUser, verifyUser, findUser, publicUser };
