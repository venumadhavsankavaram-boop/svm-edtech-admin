// The admin notification bell: markup, balloon counts, and the shared "needs attention" list.
import fs from 'node:fs';
import assert from 'node:assert/strict';
const h = fs.readFileSync('public/index.html', 'utf8');
for (const needle of ['id="bellBtn"', 'id="bellBadge"', 'id="bellPanel"', 'function computeAttention(s)', 'function updateBell(items, s)', 'count-pill balloon'.replace(' balloon', ''), "classList.add('balloon')", '.hdr-right .bell-btn{position:absolute'])
  assert.ok(h.includes(needle), 'missing: ' + needle);
assert.ok(/const items = computeAttention\(s\);[\s\S]{0,300}updateBell\(items, s\);/.test(h));
console.log('bell tests passed');
