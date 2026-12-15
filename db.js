const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

async function initDb() {
  if (!process.env.DATABASE_URL) {
    console.log('⚠ DATABASE_URL no configurada: la base de datos no va a funcionar hasta que la cargues.');
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reminders (
      id SERIAL PRIMARY KEY,
      message TEXT NOT NULL,
      time TEXT NOT NULL,
      day_of_week INTEGER,
      last_sent TEXT,
      done INTEGER DEFAULT 0
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS finances (
      id SERIAL PRIMARY KEY,
      tipo TEXT NOT NULL,
      monto NUMERIC(12,2) NOT NULL,
      descripcion TEXT NOT NULL,
      fecha TEXT NOT NULL
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vencimientos (
      id SERIAL PRIMARY KEY,
      descripcion TEXT NOT NULL,
      monto NUMERIC(12,2) NOT NULL,
      fecha TEXT NOT NULL,
      recordatorio INTEGER DEFAULT 1
    )`);
  console.log('✅ Base de datos lista');
}

async function addReminder(message, time, dayOfWeek) {
  const { rows } = await pool.query(
    'INSERT INTO reminders (message, time, day_of_week, last_sent) VALUES ($1,$2,$3,NULL) RETURNING id',
    [message, time, dayOfWeek ?? null]
  );
  return rows[0].id;
}

async function getReminders() {
  const { rows } = await pool.query('SELECT * FROM reminders ORDER BY time');
  return rows;
}

async function markSent(id, today) {
  await pool.query('UPDATE reminders SET last_sent = $1 WHERE id = $2', [today, id]);
}

async function getFinances() {
  const { rows } = await pool.query('SELECT * FROM finances ORDER BY fecha DESC, id DESC');
  return rows;
}

async function addFinance(tipo, monto, descripcion, fecha) {
  await pool.query(
    'INSERT INTO finances (tipo, monto, descripcion, fecha) VALUES ($1,$2,$3,$4)',
    [tipo, monto, descripcion, fecha]
  );
}

async function getVencimientos() {
  const { rows } = await pool.query('SELECT * FROM vencimientos ORDER BY fecha');
  return rows;
}

async function addVencimiento(descripcion, monto, fecha) {
  await pool.query(
    'INSERT INTO vencimientos (descripcion, monto, fecha) VALUES ($1,$2,$3)',
    [descripcion, monto, fecha]
  );
}

module.exports = {
  pool, initDb,
  addReminder, getReminders, markReminderSent: markSent,
  getFinances, addFinance,
  getVencimientos, addVencimiento
};
