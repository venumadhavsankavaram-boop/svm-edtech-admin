// db.js — MySQL-backed drop-in replacement for @neondatabase/serverless's `sql`.
//
// This exists so the 200+ `await sql\`...\`` / `await sql.query(text, params)`
// call sites throughout server.js — written against Neon's Postgres driver —
// don't all need to be hand-rewritten to talk to MySQL. Only this file knows
// the database underneath is now GoDaddy's MySQL, not Neon's Postgres.
//
// What this shim does NOT paper over: actual Postgres-only SQL syntax
// (ON CONFLICT, RETURNING, the ->> JSON operator, NULLS LAST) still had to be
// rewritten by hand at each of those specific call sites — see the migration
// notes in ensureSchema() and the handful of routes that use
// nextDocSeq()/insertNotificationEventIfNew() below instead of plain sql``.
import mysql from 'mysql2/promise';

// Columns that hold a JSON payload (as either a real MySQL JSON column, or —
// when testing against MariaDB, which has no native JSON type — a LONGTEXT
// column with a JSON check constraint). mysql2 only auto-parses a true MySQL
// JSON column; naming them explicitly here means reads come back as real
// objects/arrays either way, matching what this app always got from Neon's
// jsonb columns.
const JSON_COLUMNS = new Set([
  'meta', 'last_heartbeat_meta', 'plan_modules', 'plan_addons', 'replies', 'counts', 'backup_data', 'lines', 'billing_config',
]);

function typeCast(field, next) {
  // TINYINT(1) is how MySQL stores BOOLEAN; give the app real true/false back (it was written against Postgres).
  if (field.type === 'TINY' && field.length === 1) { const v = field.string(); return v === null ? null : v === '1'; }
  if (JSON_COLUMNS.has(field.name)) {
    // Read the bytes and decode them as UTF-8 ourselves. reading a native JSON column as text decodes it as latin1 on some
    // MySQL servers, which turned the rupee sign (and any Telugu text) into garbage each time it was read and saved back.
    const buf = field.buffer();
    if (buf === null) return null;
    const raw = buf.toString('utf8');
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return next();
}

// Some managed MySQL hosts (GoDaddy's included, on at least some plans)
// require TLS on the connection and silently hang the TCP handshake rather
// than reject it when a plaintext client connects — set DB_SSL=true in the
// hosting environment's variables if the app hangs on startup even though
// DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME all look correct. Left off by
// default since it isn't needed for local/self-hosted MySQL or MariaDB.
// GoDaddy's MySQL (version 8) only accepts an encrypted connection, so TLS is on by default for any real host. It is off for a
// database on this same machine (local testing). DB_SSL=false switches it off, DB_SSL=true forces it on, and
// DB_SSL_REJECT_UNAUTHORIZED=true makes it also verify the server certificate.
const sslMode = String(process.env.DB_SSL || '').toLowerCase();
const localDb = /^(localhost|127\.0\.0\.1|::1)$/.test(String(process.env.DB_HOST || ''));
const ssl = (sslMode === 'true' || (sslMode !== 'false' && !localDb))
  ? { rejectUnauthorized: /^true$/i.test(process.env.DB_SSL_REJECT_UNAUTHORIZED || '') }
  : undefined;

// connectionLimit was 5 — far too low for how this app actually loads.
// Every login fires ~33 API requests in parallel (see index.html's
// loadAllAppData(), already parallelized once before for the same reason),
// each one grabbing its own connection from this pool for the life of its
// query. With only 5 available, the other ~28 requests queue up waiting
// for one to free, so a login's total time became several serialized
// batches instead of one real parallel batch — and it keeps getting worse
// as attendance_records/students grow, since each queued query also takes
// a bit longer. Raised to comfortably cover that fan-out with headroom for
// a few staff logging in at once; if GoDaddy's MySQL plan ever reports "Too
// many connections", lower this to whatever max_connections it allows
// minus some slack for other clients, rather than going all the way back to 5.
export const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 30,
  maxIdle: 10,
  idleTimeout: 20000,
  // Without this, mysql2 has no upper bound on how long it will wait for
  // the initial TCP/TLS handshake — a wrong host, a DNS name that doesn't
  // resolve from the hosting platform's network, or a network/firewall path
  // that just drops packets all hang indefinitely instead of erroring. That
  // hang is what previously looked identical to app.listen() never being
  // reached at all (see server.js's initDb()): now a bad connection fails
  // loudly within 15s and gets logged, instead of hanging forever silently.
  connectTimeout: 15000,
  // Keep-alive packets stop a router or the host's network from silently dropping a connection that is
  // quiet for a while. A connection dropped that way never errors: the next query on it just waits forever,
  // which is what froze the whole ERP once overnight (health check never answered, logs showed no crash).
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  ssl,
  timezone: 'Z',   // timestamps are stored and read as UTC, like the Neon database did
  typeCast,
});

pool.on('connection', (c) => { c.query("SET time_zone = '+00:00'"); });   // NOW() and defaults are UTC, matching how times are read

pool.on('error', (err) => {
  console.error('MySQL pool error:', err);
});

// The database server closes a connection that has sat idle too long ("The client was
// disconnected by the server because of inactivity"). The next request that happens to be handed
// that dead connection used to fail once. That failure happens before the query is sent, so it is
// safe to run it again on a fresh connection. Only this specific case is retried, never a query
// that may already have run.
function isIdleDisconnect(err) {
  return !!err && (err.code === 'ER_CLIENT_INTERACTION_TIMEOUT' || /disconnected by the server because of inactivity/i.test(String(err.message || '')));
}
async function withIdleRetry(fn) {
  try { return await fn(); }
  catch (err) { if (isIdleDisconnect(err)) return await fn(); throw err; }
}
// Every database request now has a time limit. Without one, a request waiting on a dead connection never
// ends, other requests pile up behind it, and the site looks frozen until someone restarts it.
// dbHealth feeds the self-check in server.js (restart itself when requests keep timing out).
const QUERY_TIMEOUT_MS = Number(process.env.DB_QUERY_TIMEOUT_MS || 120000);
export const dbHealth = { timeouts: 0, lastTimeoutAt: 0 };
function withTimeout(promise, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      dbHealth.timeouts++; dbHealth.lastTimeoutAt = Date.now();
      const err = new Error('Database did not answer within ' + Math.round(QUERY_TIMEOUT_MS / 1000) + 's (' + String(what).replace(/\s+/g, ' ').slice(0, 60) + ')');
      err.code = 'DB_QUERY_TIMEOUT'; reject(err);
    }, QUERY_TIMEOUT_MS);
  });
  promise.catch(() => {});   // a late answer after the timeout is ignored
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
function queryRetry(text, params) { return withIdleRetry(() => withTimeout(pool.query(text, params), text)); }
function getConnTimed() { return withTimeout(pool.getConnection(), 'get connection'); }
// Quick "is the database answering" check used by the self-check and /api/health. Resolves true/false, never throws.
export async function pingDb(ms = 10000) {
  let timer;
  try {
    const ok = await Promise.race([pool.query('SELECT 1').then(() => true), new Promise(r => { timer = setTimeout(() => r(false), ms); })]);
    return ok;
  } catch { return false; } finally { clearTimeout(timer); }
}

// Postgres cast syntax (`::jsonb`, `::int`, ...) has no MySQL equivalent and
// isn't needed there — a JSON column accepts a plain JSON string on write,
// and COUNT(*) is already numeric. Strip any `::word` cast out of the literal
// (non-interpolated) parts of a query before it reaches MySQL.
function stripPgCasts(text) {
  return text.replace(/::\w+/g, '');
}

// The app builds timestamps throughout with `new Date().toISOString()` (or
// stores one straight from request bodies) — Neon's Postgres driver accepted
// that ISO-8601 string ('2026-09-22T11:05:56.508Z') into a TIMESTAMPTZ column
// as-is, but MySQL's DATETIME columns reject the literal 'T'/'Z' characters
// outright (ER_TRUNCATED_WRONG_VALUE). Rather than hunt down and rewrite every
// call site that passes a timestamp, every query parameter is passed through
// this converter: an ISO-8601 string becomes 'YYYY-MM-DD HH:MM:SS[.ffffff]'
// (still UTC wall-clock — DATETIME has no timezone of its own, matching how
// this schema stores every other timestamp), and anything else passes through
// unchanged.
const ISO_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d+)?Z?$/;
function coerceParam(value) {
  if (typeof value === 'string') {
    const m = ISO_DATETIME_RE.exec(value);
    if (m) return `${m[1]} ${m[2]}${m[3] || ''}`;
  }
  return value;
}
function coerceParams(values) {
  return values.map(coerceParam);
}

// Mimics `sql\`...\``: turns template placeholders into MySQL `?` params and
// runs the query, always returning a plain array (matching what every
// `await sql\`...\`` call site here already expects — for a statement with no
// rows to return, that's an empty array, same as a non-RETURNING Postgres
// statement would give).
export async function sql(strings, ...values) {
  let text = stripPgCasts(strings[0]);
  for (let i = 0; i < values.length; i++) {
    text += '?' + stripPgCasts(strings[i + 1]);
  }
  const [rows] = await queryRetry(text, coerceParams(values));
  return Array.isArray(rows) ? rows : [];
}

// Mimics `sql.query(text, params)` (used where the table name itself is
// interpolated — see migrateAccountingFromKv's comment on why the tagged-
// template form can't do that). Converts Postgres's $1/$2-style positional
// placeholders to MySQL's `?`, honoring any placeholder that's reused or out
// of order (a naive global replace would desync the params array).
sql.query = async function (text, params = []) {
  const newParams = [];
  const converted = stripPgCasts(text).replace(/\$(\d+)/g, (_, n) => {
    newParams.push(params[Number(n) - 1]);
    return '?';
  });
  const [rows] = await queryRetry(converted, coerceParams(newParams));
  return Array.isArray(rows) ? rows : [];
};

// Sequential, never-reused numbers (invoice, quotation, receipt). Replaces Postgres sequences (nextval).
// LAST_INSERT_ID(expr) on one checked-out connection hands the new value back without a race.
async function nextSeqOnce(name) {
  const conn = await getConnTimed();
  try {
    await conn.query(
      `INSERT INTO vendor_seq (name, n) VALUES (?, LAST_INSERT_ID(1))
       ON DUPLICATE KEY UPDATE n = LAST_INSERT_ID(n + 1)`,
      [name]
    );
    const [[row]] = await conn.query('SELECT LAST_INSERT_ID() AS seq');
    return Number(row.seq);
  } finally {
    conn.release();
  }
}
export function nextSeq(name) { return withIdleRetry(() => nextSeqOnce(name)); }

// ---- Idempotent-boot helpers for ensureSchema() ----
// MySQL's `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` and
// `CREATE INDEX IF NOT EXISTS` aren't reliably supported across every
// MySQL/MariaDB version, unlike Postgres where the original code relied on
// both unconditionally. These swallow the "already exists" error instead, so
// ensureSchema() stays just as safe to run on every boot.
export async function addColumnIfMissing(table, columnDef) {
  try {
    await queryRetry(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  } catch (err) {
    if (err.code !== 'ER_DUP_FIELDNAME') throw err;
  }
}

export async function createIndexIfMissing(indexName, table, columnsExpr) {
  try {
    await queryRetry(`CREATE INDEX ${indexName} ON ${table} (${columnsExpr})`);
  } catch (err) {
    if (err.code === 'ER_DUP_KEYNAME') return;
    // Older live databases hold some columns as TEXT/BLOB, which MySQL cannot
    // index without a prefix length. Retry once with a prefix on those columns
    // only, so one legacy column type can never abort the whole start-up.
    if (err.code === 'ER_BLOB_KEY_WITHOUT_LENGTH') {
      const cols = String(columnsExpr).split(',').map(c => c.trim()).filter(Boolean);
      const [rows] = await queryRetry(
        `SELECT COLUMN_NAME AS name, DATA_TYPE AS dt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
        [table]
      );
      const types = {};
      (rows || []).forEach(r => { types[String(r.name).toLowerCase()] = String(r.dt).toLowerCase(); });
      const expr = cols.map(c => /text|blob/.test(types[c.toLowerCase()] || '') ? `${c}(191)` : c).join(', ');
      try {
        await queryRetry(`CREATE INDEX ${indexName} ON ${table} (${expr})`);
      } catch (err2) {
        if (err2.code !== 'ER_DUP_KEYNAME') throw err2;
      }
      return;
    }
    throw err;
  }
}

export async function closePool() {
  await pool.end();
}
