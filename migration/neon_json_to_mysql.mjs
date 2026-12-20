// One-time: turns the Neon (Postgres) data export into a MySQL .sql file for GoDaddy's "Import SQL".
//   node migration/neon_json_to_mysql.mjs neon-export.json out.sql
// neon-export.json = { "tables": { "<table>": [ {row}, ... ], ... }, "seq": { "invoice": N, "quote": N, "receipt": N } }
// (see migration/README.md for the exact queries). Data only; the app creates the tables itself on first start.
import fs from 'node:fs';
export const TABLES_IN_ORDER = ['vendor_admins', 'vendor_settings', 'schools', 'school_errors', 'vendor_invoices', 'vendor_queries', 'vendor_leads',
  'vendor_support_logins', 'vendor_deploy_actions', 'vendor_wipe_actions', 'vendor_expenses', 'site_visits', 'vendor_quotes', 'vendor_payments', 'vendor_backups'];
// vendor_sessions is skipped on purpose: everyone signs in again after the move.
const JSON_COLS = new Set(['meta', 'last_heartbeat_meta', 'plan_modules', 'plan_addons', 'replies', 'counts', 'backup_data', 'lines', 'billing_config']);
const BOOL_COLS = new Set(['ok', 'gst_applicable', 'kind_locked', 'students_auto', 'access_suspended', 'show_on_website']);
const ISO = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;
const q = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\0/g, '') + "'";
const tick = (c) => '`' + c + '`';
export function lit(col, v) {
  if (v === null || v === undefined) return 'NULL';
  if (JSON_COLS.has(col)) return q(typeof v === 'string' ? v : JSON.stringify(v));
  if (BOOL_COLS.has(col) || typeof v === 'boolean') return v === true || v === 1 || v === 't' || v === 'true' ? '1' : '0';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') {
    const m = ISO.exec(v);
    if (m) {   // convert to UTC wall clock, millisecond precision
      const d = new Date(v); if (!isNaN(d)) return q(d.toISOString().replace('T', ' ').replace('Z', ''));
    }
    return q(v);
  }
  return q(JSON.stringify(v));
}
export function buildSql(data) {
  const out = ['SET NAMES utf8mb4;', 'SET FOREIGN_KEY_CHECKS = 0;', 'SET time_zone = \'+00:00\';'];
  const tables = data.tables || {};
  for (const t of TABLES_IN_ORDER) {
    const rows = tables[t] || [];
    out.push(`DELETE FROM ${t};`);
    for (const r of rows) {
      const cols = Object.keys(r);
      out.push(`INSERT INTO ${t} (${cols.map(tick).join(', ')}) VALUES (${cols.map(c => lit(c, r[c])).join(', ')});`);
    }
  }
  const seq = data.seq || {};
  for (const k of ['invoice', 'quote', 'receipt']) out.push(`INSERT INTO vendor_seq (name, n) VALUES ('${k}', ${Number(seq[k]) || 0}) ON DUPLICATE KEY UPDATE n = GREATEST(n, ${Number(seq[k]) || 0});`);
  out.push('SET FOREIGN_KEY_CHECKS = 1;');
  return out.join('\n') + '\n';
}
if (import.meta.url === 'file://' + process.argv[1]) {
  const [inp, outp] = process.argv.slice(2);
  if (!inp || !outp) { console.error('usage: node migration/neon_json_to_mysql.mjs neon-export.json out.sql'); process.exit(1); }
  fs.writeFileSync(outp, buildSql(JSON.parse(fs.readFileSync(inp, 'utf8'))));
  console.log('Wrote ' + outp);
}
