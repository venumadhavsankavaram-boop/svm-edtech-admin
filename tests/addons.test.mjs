// Optional add-ons (Scouts & Guides): a separate field, kept out of plans and billing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const srv = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8'), ui = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), bl = fs.readFileSync(new URL('../billing-logic.js', import.meta.url), 'utf8');
let n = 0; const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
t('add-ons live in their own column and are added without touching existing data', () => {
  assert.ok(srv.includes(`'schools', "plan_addons JSON NOT NULL DEFAULT ('[]')"`));
});
t('only known add-on names are kept', () => {
  const m = /const PLAN_ADDON_KEYS = (\[[^\]]*\]);\nfunction cleanAddons\(v\) \{[^\n]*\}/.exec(srv); assert.ok(m);
  const cleanAddons = new Function(m[0] + '; return cleanAddons;')();
  assert.deepEqual(cleanAddons(['biometric', 'scouts', 'bogus', 'scouts', 'followup']), ['scouts', 'followup', 'biometric']); assert.deepEqual(cleanAddons(null), []); assert.deepEqual(cleanAddons('scouts'), []); assert.deepEqual(cleanAddons([]), []);
});
t('create, edit, list and heartbeat all carry planAddons', () => {
  assert.ok(srv.includes('plan_modules, plan_addons, plan_students') && srv.includes('${JSON.stringify(cleanAddons(planAddons))}'));
  assert.ok(srv.includes('planAddons !== undefined ? cleanAddons(planAddons) : cleanAddons(cur.plan_addons)'), 'an edit that does not send add-ons keeps them');
  assert.ok(srv.includes('planAddons: cleanAddons(row.plan_addons)') && srv.includes('planAddons: cleanAddons(school.plan_addons)'));
});
t('plan rules are untouched: add-ons are not plan modules, and plan pricing (priceFor) ignores them; add-ons are priced only by addonLines', () => {
  const k = /const PLAN_MODULE_KEYS = \[([^\]]*)\]/.exec(srv); assert.ok(k && !k[1].includes('scouts'));
  const pfn = bl.slice(bl.indexOf('export function priceFor'), bl.indexOf('// Clean the lines a user typed')); assert.ok(!/planAddons|addon/i.test(pfn.split('export function addonLines')[0]) && !/planAddons/.test(bl));
  const pf = srv.slice(srv.indexOf('function normalizePlanFields'), srv.indexOf('function normalizePlanFields') + 900); assert.ok(!pf.includes('Addon'));
});
t('the school form has an Add-ons tick box that tier plans do not lock', () => {
  assert.ok(ui.includes('class="plan-addon-cb" value="scouts"') && ui.includes('getSelectedPlanAddons()') && ui.includes('setPlanAddons(s.planAddons || [])'));
  const f = ui.slice(ui.indexOf('function updatePlanModulesUI'), ui.indexOf('function updatePlanStudentsHint')); assert.ok(!f.includes('plan-addon-cb'));
});
t('Spoken English can be ticked: known key, a tick box and a label', () => {
  assert.ok(/const PLAN_ADDON_KEYS = \[[^\]]*'spoken'/.test(srv));
  assert.ok(ui.includes('class="plan-addon-cb" value="spoken"') && ui.includes("spoken: 'Spoken English'"));
});
t('Learning Support can be ticked: known key, a tick box and a label', () => {
  assert.ok(/const PLAN_ADDON_KEYS = \[[^\]]*'learnsupport'/.test(srv));
  assert.ok(ui.includes('class="plan-addon-cb" value="learnsupport"') && ui.includes("learnsupport: 'Learning Support'"));
});
console.log('addons: ' + n + ' passed');
