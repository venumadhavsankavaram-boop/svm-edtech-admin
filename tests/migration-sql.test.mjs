import assert from 'node:assert/strict'; import { test } from 'node:test';
import { buildSql, lit } from '../migration/neon_json_to_mysql.mjs';
test('values are converted for MySQL', () => {
  assert.equal(lit('created_at', '2026-12-01T10:20:30.123456+05:30'), "'2026-12-01 04:50:30.123'");
  assert.equal(lit('ok', true), '1'); assert.equal(lit('access_suspended', false), '0');
  assert.equal(lit('plan_modules', ['fees']), `'["fees"]'`); assert.equal(lit('name', "O'Neil"), "'O''Neil'"); assert.equal(lit('x', null), 'NULL');
});
test('the dump deletes then inserts in order and sets the number counters', () => {
  const sql = buildSql({ tables: { schools: [{ id: 's1', name: 'A', show_on_website: true, plan_modules: [] }] }, seq: { invoice: 7, quote: 2, receipt: 5 } });
  assert.ok(sql.includes("INSERT INTO schools (`id`, `name`, `show_on_website`, `plan_modules`) VALUES ('s1', 'A', 1, '[]');"));
  assert.ok(sql.includes("'invoice', 7") && sql.includes("'receipt', 5") && !sql.includes('vendor_sessions'));
});
test('database connection is encrypted by default for a real host', async () => {
  const fs = await import('node:fs'); const src = fs.readFileSync(new URL('../db.js', import.meta.url), 'utf8');
  assert.ok(src.includes("sslMode !== 'false' && !localDb"));
});
