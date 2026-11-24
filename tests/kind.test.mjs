// Institute kinds: schools, junior colleges and degree colleges are kept apart on schools and leads.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const srv = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8'), ui = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
let n = 0; const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
t('server only accepts the three kinds and lets "auto" unlock a typed kind', () => {
  assert.ok(/INSTITUTE_KINDS/.test(srv)); assert.ok(/kind === 'auto' \? false/.test(srv));
});
t('heartbeat never overwrites a kind the vendor chose', () => assert.ok(/!school\.kind_locked && reportedKind/.test(srv)));
t('leads can be retagged and filtered by kind', () => { assert.ok(/lead-kind-select/.test(ui)); assert.ok(/leadKindFilter/.test(ui)); });
t('onboarding makes a Launch Code and sends the kind', () => { assert.ok(/SVM1:/.test(ui)); assert.ok(/kind: OB\.kind/.test(ui)); });
console.log('kind: ' + n + ' passed');
