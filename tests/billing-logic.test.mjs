// Run: node tests/billing-logic.test.mjs
import assert from 'node:assert/strict';
import * as B from '../billing-logic.js';
let n = 0; const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };

t('selected modules are priced one line per module, plus setup, and missing prices are reported not guessed', () => {
  const cfg = B.cleanBillingConfig({ moduleYearly: { fees: 4000, attendance: 2500 }, setupFees: { erp_selected_modules: 5000 } });
  const r = B.priceFor({ planType: 'erp_selected_modules', planModules: ['fees', 'attendance', 'hostel'], cfg });
  assert.equal(r.lines.length, 4);
  assert.deepEqual(r.lines.map(l => l.amount), [5000, 4000, 2500, 0]);
  assert.deepEqual(r.missing, ['Hostel']);
});
t('all-modules and website bundles use the package price and own setup fee', () => {
  const cfg = B.cleanBillingConfig({ setupFees: { erp_all_modules: 10000, erp_all_modules_website: 15000 } });
  const a = B.priceFor({ planType: 'erp_all_modules', cfg, bundle: { all: 30000, allWebsite: 38000 } });
  assert.deepEqual(a.lines.map(l => [l.kind, l.amount]), [['setup', 10000], ['subscription', 30000]]);
  const w = B.priceFor({ planType: 'erp_all_modules_website', cfg, bundle: { all: 30000, allWebsite: 38000 } });
  assert.deepEqual(w.lines.map(l => l.amount), [15000, 38000]);
  assert.deepEqual(B.priceFor({ planType: 'erp_all_modules', cfg: {}, bundle: {} }).missing, ['setup fee', 'yearly package price']);
});
t('renewal has no setup fee; the old combined transport_library module is priced as transport + library', () => {
  const cfg = B.cleanBillingConfig({ moduleYearly: { transport: 1500, library: 1000 } });
  const r = B.priceFor({ planType: 'erp_selected_modules', planModules: ['transport_library'], cfg, includeSetup: false });
  assert.deepEqual(r.lines.map(l => l.amount), [1500, 1000]);
});
t('unknown plan gives no lines', () => assert.deepEqual(B.priceFor({ planType: 'x' }).lines, []));
t('totals: discount first, then GST on what is left; GST off means total = amount', () => {
  const lines = B.cleanLines([{ description: 'A', qty: 1, rate: 10000, kind: 'setup' }, { description: 'B', qty: 2, rate: 2500, kind: 'subscription' }]);
  assert.equal(lines[1].amount, 5000);
  assert.deepEqual(B.computeTotals({ lines, discount: 1000, gstApplicable: false }), { subtotal: 15000, discount: 1000, taxable: 14000, gstAmount: 0, total: 14000 });
  assert.deepEqual(B.computeTotals({ lines, discount: 1000, gstApplicable: true, gstRate: 18 }), { subtotal: 15000, discount: 1000, taxable: 14000, gstAmount: 2520, total: 16520 });
  assert.equal(B.computeTotals({ amount: 999.995, gstApplicable: false }).total, 1000);
});
t('a discount can never push the total below zero', () => assert.equal(B.computeTotals({ amount: 500, discount: 900 }).total, 0));
t('bad lines are dropped (empty text, zero/negative numbers)', () => assert.equal(B.cleanLines([{ description: '', rate: 5 }, { description: 'x', qty: 0, rate: 5 }, { description: 'y', qty: 1, rate: -1 }, { description: 'ok', rate: 1 }]).length, 1));
t('payment status: pending, partial, paid; cancelled stays cancelled; overdue only while money is still owed', () => {
  assert.equal(B.paymentStatus({ total: 1000, paid: 0 }), 'pending');
  assert.equal(B.paymentStatus({ total: 1000, paid: 400 }), 'partial');
  assert.equal(B.paymentStatus({ total: 1000, paid: 1000 }), 'paid');
  assert.equal(B.paymentStatus({ total: 1000, paid: 999.996 }), 'paid');
  assert.equal(B.paymentStatus({ total: 1000, paid: 0, status: 'cancelled' }), 'cancelled');
  assert.equal(B.effectiveStatus({ status: 'partial', dueDate: '2026-01-01', today: '2026-02-01' }), 'overdue');
  assert.equal(B.effectiveStatus({ status: 'paid', dueDate: '2026-01-01', today: '2026-02-01' }), 'paid');
  assert.equal(B.effectiveStatus({ status: 'cancelled', dueDate: '2026-01-01', today: '2026-02-01' }), 'cancelled');
});
t('one year of service ends the day before the anniversary, including 29 Feb', () => {
  assert.equal(B.termEndForYear('2026-04-01'), '2027-03-31');
  assert.equal(B.termEndForYear('2026-11-17'), '2027-11-16');
  assert.equal(B.termEndForYear('2028-02-29'), '2029-02-27');
});
t('renewal starts the day after the current term ends, or today if it already lapsed', () => {
  assert.deepEqual(B.nextTerm({ planValidUntil: '2027-03-31', today: '2027-02-10' }), { termStart: '2027-04-01', termEnd: '2028-03-31' });
  assert.deepEqual(B.nextTerm({ planValidUntil: '2026-12-31', today: '2027-02-10' }), { termStart: '2027-02-10', termEnd: '2028-02-09' });
  assert.deepEqual(B.nextTerm({ planValidUntil: null, today: '2026-11-17' }), { termStart: '2026-11-17', termEnd: '2027-11-16' });
});
t('amount in words (Indian style)', () => {
  assert.equal(B.amountInWords(12500), 'Twelve Thousand Five Hundred Rupees Only');
  assert.equal(B.amountInWords(125000), 'One Lakh Twenty Five Thousand Rupees Only');
  assert.equal(B.amountInWords(10000000), 'One Crore Rupees Only');
  assert.equal(B.amountInWords(1234.5), 'One Thousand Two Hundred Thirty Four Rupees and Fifty Paise Only');
  assert.equal(B.amountInWords(0), 'Zero Rupees Only');
});
t('settings are cleaned: bad numbers ignored, GST limited, old values kept when a field is not sent', () => {
  const a = B.cleanBillingConfig({ moduleYearly: { fees: '4000', hostel: 'abc' }, gstRate: 99, gstin: ' 22aaaaa0000a1z5 ', quoteValidityDays: 0 });
  assert.equal(a.moduleYearly.fees, 4000); assert.equal(a.moduleYearly.hostel, null); assert.equal(a.gstRate, 28); assert.equal(a.gstin, '22AAAAA0000A1Z5'); assert.equal(a.quoteValidityDays, 1); assert.equal(a.gstEnabled, false);
  const b = B.cleanBillingConfig({ gstEnabled: true }, a);
  assert.equal(b.moduleYearly.fees, 4000); assert.equal(b.gstEnabled, true); assert.equal(b.gstin, '22AAAAA0000A1Z5');
});
t('per-student plans: yearly and setup = the larger of minimum and rate x students; Starter free to 100', () => {
  const cfg = B.cleanBillingConfig({});
  const a = B.priceFor({ planType: 'core', cfg, students: 120 });
  assert.deepEqual(a.lines.map(l => [l.kind, l.amount]), [['setup', 4000], ['subscription', 9000]]);
  const b = B.priceFor({ planType: 'complete_website', cfg, students: 500 });
  assert.deepEqual(b.lines.map(l => l.amount), [25000, 42500]);
  assert.deepEqual(B.priceFor({ planType: 'basic', cfg, students: 500, includeSetup: false }).lines.map(l => l.amount), [15000]);
  assert.deepEqual(B.priceFor({ planType: 'starter', cfg, students: 80 }).lines.map(l => [l.kind, l.amount]), [['subscription', 3000]]); // flat yearly fee, no setup line
  assert.equal(B.priceFor({ planType: 'starter', cfg, students: 150 }).missing.length, 1);
  assert.deepEqual(B.priceFor({ planType: 'core', cfg }).missing, ['number of students']);
  assert.equal(B.cleanBillingConfig({ tiers: { basic: { rate: 35 } } }).tiers.basic.min, 6000);
  assert.equal(B.cleanBillingConfig({ tiers: { basic: { rate: 35 } } }).tiers.basic.rate, 35);
});
t('College plan: Rs 100 per student, minimum 30,000 a year; setup Rs 50 per student, minimum 15,000', () => {
  const cfg = B.cleanBillingConfig({});
  assert.ok(B.isTier('college')); assert.equal(B.TIER_MODULES.college.length, B.MODULE_KEYS.length); assert.equal(B.TIER_FEATURES.college.teacherLogin, true);
  assert.deepEqual(B.priceFor({ planType: 'college', cfg, students: 300 }).lines.map(l => [l.kind, l.amount]), [['setup', 15000], ['subscription', 30000]]);
  assert.deepEqual(B.priceFor({ planType: 'college', cfg, students: 1000 }).lines.map(l => [l.kind, l.amount]), [['setup', 50000], ['subscription', 100000]]);
  assert.equal(B.cleanBillingConfig({ tiers: { college: { rate: 90 } } }).tiers.college.min, 30000);
  assert.equal(B.cleanBillingConfig({ tiers: { complete: { rate: 71 } } }, { tiers: { complete: { rate: 70 } } }).tiers.college.rate, 100);
});
t('Website only is one flat yearly fee, no setup, no student count needed, and the fee can be changed', () => {
  const cfg = B.cleanBillingConfig({});
  assert.equal(cfg.tiers.website_only.min, 6000);
  const r = B.priceFor({ planType: 'website_only', cfg });
  assert.deepEqual(r.missing, []); assert.equal(r.lines.length, 1); assert.equal(r.lines[0].amount, 6000); assert.equal(r.lines[0].kind, 'subscription');
  assert.equal(B.priceFor({ planType: 'website_only', cfg, students: 900 }).lines[0].amount, 6000);
  assert.equal(B.priceFor({ planType: 'website_only', cfg: B.cleanBillingConfig({ tiers: { website_only: { min: 4000 } } }) }).lines[0].amount, 4000);
  assert.equal(B.priceFor({ planType: 'website_only', cfg, includeSubscription: false }).lines.length, 0);
  assert.deepEqual(B.TIER_MODULES.website_only, []); assert.equal(B.TIER_FEATURES.website_only.parentLogin, false);
});
t('a discount comes off before GST', () => {
  const x = B.computeTotals({ lines: [{ amount: 5000 }], discount: 500, gstApplicable: true, gstRate: 18 });
  assert.equal(x.taxable, 4500); assert.equal(x.total, 5310);
});

t('add-on prices: defaults, per-bus, per-student and one-time setup', () => {
  const BL = B;
  const ls = BL.addonLines(['scouts', 'bustrack', 'spoken', 'biometric'], null, { students: 300, buses: 5 });
  const yearly = ls.filter(l => l.kind === 'subscription').reduce((t, l) => t + l.amount, 0);
  const setup = ls.filter(l => l.kind === 'setup').reduce((t, l) => t + l.amount, 0);
  assert.equal(yearly, 1500 + 5 * 1200 + 9000 + 3000);
  assert.equal(setup, 2000);
  // minimums: 3 buses when none given, Rs 5,000 for a small school's Spoken English
  assert.equal(BL.addonLines(['bustrack'], null, {})[0].amount, 3600);
  assert.equal(BL.addonLines(['spoken'], null, { students: 100 })[0].amount, 5000);
  assert.deepEqual(BL.addonLines(['nothing'], null, {}), []);
});

t('add-on prices can be changed in Billing setup and bad values are cleaned', () => {
  const BL = B;
  const c = BL.cleanBillingConfig({ addons: { scouts: { rate: '2000' }, followup: { rate: -5 }, bustrack: { unit: 'school', rate: 999 } } }, null);
  assert.equal(c.addons.scouts.rate, 2000);
  assert.equal(c.addons.followup.rate, 3000 * 0 + 0); // negative becomes 0, never stored as negative
  assert.equal(c.addons.bustrack.unit, 'bus'); // the unit cannot be changed from outside
  assert.equal(BL.addonLines(['scouts'], c, {})[0].amount, 2000);
  assert.equal(c.addons.helperapp.rate, 1000);
});

t('signatory: name, title and signature/seal images are kept only when they are small real images', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const c = B.cleanBillingConfig({ signatoryName: ' Venu ', signatoryTitle: 'Founder', signatureImage: png, sealImage: 'javascript:alert(1)', udyam: 'udyam-ap-24-1' }, null);
  assert.equal(c.signatoryName, 'Venu'); assert.equal(c.signatureImage, png); assert.equal(c.sealImage, ''); assert.equal(c.udyam, 'UDYAM-AP-24-1');
  const big = 'data:image/png;base64,' + 'A'.repeat(260000);
  assert.equal(B.cleanBillingConfig({ signatureImage: big }, null).signatureImage, '');
  // an edit that does not send the image keeps the saved one; sending an empty string removes it
  assert.equal(B.cleanBillingConfig({}, c).signatureImage, png);
  assert.equal(B.cleanBillingConfig({ signatureImage: '' }, c).signatureImage, '');
  assert.equal(B.cleanBillingConfig({}, null).signatoryName, 'Venu Madhav Sankavaram');
});

// ---- Quote calculator (180 students, the Sun Rise example) ----
t('calculator: 180 students, each plan applies its yearly and setup minimum', () => {
  const f = (plan, o) => B.quoteCalc(Object.assign({ plan, students: 180 }, o || {}), null);
  const b = f('basic'), c = f('core'), cp = f('complete'), cw = f('complete_website');
  assert.deepEqual([b.planYearly, b.planSetup], [6000, 5400]);
  assert.deepEqual([c.planYearly, c.planSetup], [9000, 5400]);
  assert.deepEqual([cp.planYearly, cp.planSetup], [18000, 7200]);
  assert.deepEqual([cw.planYearly, cw.planSetup], [25000, 10000]);
  assert.equal(cw.firstYear, 35000); assert.equal(cw.yearlyAfter, 25000);
});
t('calculator: the 3-year lock takes 10% off the yearly fee only, never the setup', () => {
  const r = B.quoteCalc({ plan: 'complete_website', students: 180, lock3: true }, null);
  assert.equal(r.lockDiscount, 2500); assert.equal(r.firstYear, 32500); assert.equal(r.yearlyAfter, 22500); assert.equal(r.threeYear, 10000 + 22500 * 3);
  const w = B.quoteCalc({ plan: 'website_only', lock3: true, website: { amount: 6000 } }, null);
  assert.equal(w.lockDiscount, 0); assert.ok(w.warnings.length, 'the lock is not applied to the website-only fee, and it says so');
});
t('calculator: website-only is a flat fee you can set, with or without the domain wording', () => {
  const w = B.quoteCalc({ plan: 'website_only', website: { amount: 6000 } }, null);
  assert.equal(w.firstYear, 6000); assert.equal(w.yearlyAfter, 6000); assert.ok(/domain name/.test(w.lines[0].description));
  assert.ok(!/domain name/.test(B.quoteCalc({ plan: 'website_only', website: { amount: 6000, domain: false } }, null).lines[0].description));
  assert.equal(B.quoteCalc({ plan: 'website_only' }, null).firstYear, 6000, 'without a typed price it uses the price list');
});
t('calculator: a website line is added to other plans, but not to Complete + Website, which already has one', () => {
  const k = B.quoteCalc({ plan: 'core', students: 180, website: { on: true, amount: 6000 } }, null);
  assert.equal(k.websiteYearly, 6000); assert.equal(k.firstYear, 9000 + 5400 + 6000);
  const cw = B.quoteCalc({ plan: 'complete_website', students: 180, website: { on: true, amount: 6000 } }, null);
  assert.equal(cw.websiteYearly, 0); assert.ok(cw.warnings.length);
});
t('calculator: add-ons, the 10% add-on discount from the third add-on, and bus minimum', () => {
  const two = B.quoteCalc({ plan: 'core', students: 180, addons: ['scouts', 'followup'] }, null);
  assert.equal(two.bundleDiscount, 0);
  const three = B.quoteCalc({ plan: 'core', students: 180, addons: ['scouts', 'followup', 'retention'] }, null);
  assert.equal(three.addonYearly, 8500); assert.equal(three.bundleDiscount, 850);
  assert.equal(B.quoteCalc({ plan: 'core', students: 180, addons: ['scouts', 'followup', 'retention'], addonBundle: false }, null).bundleDiscount, 0);
  const bus = B.quoteCalc({ plan: 'core', students: 180, addons: ['bustrack'], buses: 2 }, null);
  assert.equal(bus.addonYearly, 3600, 'two buses are still charged the 3-bus minimum');
  assert.equal(B.quoteCalc({ plan: 'core', students: 180, addons: ['biometric'] }, null).addonSetup, 2000);
});
t('calculator: nothing is guessed, bad input gives a warning and no price', () => {
  assert.ok(B.quoteCalc({ plan: 'core', students: 0 }, null).warnings.length);
  assert.ok(B.quoteCalc({}, null).warnings.length);
  assert.equal(B.quoteCalc({ plan: 'starter', students: 180 }, null).lines.length, 0);
  assert.ok(B.quoteCalc({ plan: 'bogus', students: 50 }, null).warnings.length);
});
t('calculator: prices follow the price list when you change it (market change)', () => {
  const cfg = B.cleanBillingConfig({ tiers: { core: { rate: 50, min: 10000, setupRate: 33, setupMin: 4400 } } }, null);
  const r = B.quoteCalc({ plan: 'core', students: 180 }, cfg);
  assert.equal(r.planYearly, 10000); assert.equal(r.planSetup, 5940);
  const addon = B.cleanBillingConfig({ addons: { scouts: { rate: 1650 } } }, null);
  assert.equal(B.quoteCalc({ plan: 'core', students: 180, addons: ['scouts'] }, addon).addonYearly, 1650);
});
t('calculator: extra discount is first year only and never goes below zero', () => {
  const r = B.quoteCalc({ plan: 'core', students: 180, extraDiscount: 500 }, null);
  assert.equal(r.firstYear, 9000 + 5400 - 500); assert.equal(r.yearlyAfter, 9000);
  assert.equal(B.quoteCalc({ plan: 'core', students: 180, extraDiscount: 99999999 }, null).firstYear, 0);
});
t('calculator: very large schools get a written-quote warning, a zero website price adds no empty line', () => {
  assert.ok(B.quoteCalc({ plan: 'core', students: 3500 }, null).warnings.some(w => /written quote/.test(w)));
  assert.ok(B.quoteCalc({ plan: 'core', students: 1e12 }, null).students <= 100000);
  const z = B.quoteCalc({ plan: 'core', students: 180, website: { on: true, amount: 0 } }, null);
  assert.equal(z.lines.length, 2); assert.ok(z.warnings.length);
});

t('domain price defaults to 1,500 and is cleaned like other prices', () => {
  assert.equal(B.cleanBillingConfig({}, null).domain.rate, 1500);
  assert.equal(B.cleanBillingConfig({ domain: { rate: '1800' } }, null).domain.rate, 1800);
  assert.equal(B.cleanBillingConfig({ domain: { rate: -5 } }, null).domain.rate, 0);
  assert.equal(B.cleanBillingConfig({ domain: { rate: 'abc' } }, B.cleanBillingConfig({ domain: { rate: 900 } })).domain.rate, 0);
});
t('calculator: domain as a separate line, included, or left to the school', () => {
  const sep = B.quoteCalc({ plan: 'core', students: 180, domainMode: 'separate', domainName: 'x.in' }, null);
  assert.equal(sep.domainYearly, 1500); assert.equal(sep.yearlyAfter, 10500); assert.ok(sep.lines.some(l => /Domain name/.test(l.description) && /x\.in/.test(l.description)));
  const typed = B.quoteCalc({ plan: 'core', students: 180, domainMode: 'separate', domainAmount: 1200 }, null);
  assert.equal(typed.domainYearly, 1200);
  const inc = B.quoteCalc({ plan: 'core', students: 180, website: { on: true, amount: 6000 }, domainMode: 'included' }, null);
  assert.equal(inc.domainYearly, 0); assert.ok(/domain name/.test(inc.lines.find(l => /website care/i.test(l.description)).description));
  const none = B.quoteCalc({ plan: 'core', students: 180, website: { on: true, amount: 6000 }, domainMode: 'none' }, null);
  assert.ok(!/domain name/.test(none.lines.find(l => /website care/i.test(l.description)).description));
  assert.equal(B.quoteCalc({ plan: 'website_only', website: { amount: 6000 }, domainMode: 'separate' }, null).yearlyAfter, 7500);
});
t('lock discount never touches the domain or website lines', () => {
  const r = B.quoteCalc({ plan: 'core', students: 180, lock3: true, website: { on: true, amount: 6000 }, domainMode: 'separate' }, null);
  assert.equal(r.lockDiscount, 900); assert.equal(r.yearlyAfter, 9000 - 900 + 6000 + 1500);
});
t('renewal follows what was agreed: add-ons, website, domain and the 3-year lock at locked rates', () => {
  const cfgNow = B.cleanBillingConfig({ tiers: { core: { rate: 60, min: 12000 } } }, null);
  const snap = B.lockSnapshot('core', ['scouts'], null);
  const ex = { lock3: true, lockUntil: '2029-12-23', lockedRates: snap, website: { on: true, amount: 6000 }, domain: { mode: 'separate', amount: 1500 } };
  const r = B.renewalLines({ plan: 'core', students: 180, addons: ['scouts'], extras: ex, cfg: cfgNow, termStart: '2027-12-24' });
  assert.deepEqual(r.lines.map(l => l.amount), [9000, 6000, 1500, 1500]); assert.equal(r.discount, 900); assert.ok(r.lockActive);
  const after = B.renewalLines({ plan: 'core', students: 180, addons: ['scouts'], extras: ex, cfg: cfgNow, termStart: '2030-01-01' });
  assert.equal(after.lines[0].amount, 12000); assert.equal(after.discount, 0); assert.ok(/ended/.test(after.notes));
  const plain = B.renewalLines({ plan: 'core', students: 180, addons: [], extras: null, cfg: null, termStart: '2027-12-24' });
  assert.deepEqual(plain.lines.map(l => l.amount), [9000]);
});
t('stored extras are cleaned: bad dates, junk modes and huge bus counts are dropped', () => {
  const e = B.cleanExtras({ lock3: true, lockUntil: 'tomorrow', domain: { mode: 'weird', amount: -3 }, buses: 99999, website: { on: 1, amount: 'x' } });
  assert.equal(e.lockUntil, null); assert.equal(e.domain.mode, 'included'); assert.equal(e.domain.amount, 0); assert.equal(e.buses, 1000); assert.equal(e.website.amount, null);
  assert.equal(B.cleanExtras(null).lock3, false);
});

t('agreement: standard text fills in names and amounts; the school can replace it; advance is kept between 0 and 100', () => {
  const x = B.agreementText(null, { company: 'SVM EdTech', school: 'Sun Rise', advance: 'Rs 7,200', balance: 'Rs 7,200' });
  assert.ok(x.includes('SVM EdTech provides') && x.includes('Sun Rise') && x.includes('Rs 7,200') && !x.includes('{company}'));
  const cfg = B.cleanBillingConfig({ agreementText: 'Custom for {school}', advancePercent: 150, agreementVersion: ' v2 ' }, null);
  assert.equal(B.agreementText(cfg, { school: 'Z' }), 'Custom for Z'); assert.equal(cfg.advancePercent, 100); assert.equal(cfg.agreementVersion, 'v2');
  assert.equal(B.cleanBillingConfig({}, null).advancePercent, 50);
});
t('quotation terms: only real plans and add-ons are kept; no plan means nothing is stored', () => {
  assert.equal(B.cleanQuoteTerms({ plan: 'bogus' }), null); assert.equal(B.cleanQuoteTerms(null), null);
  const t2 = B.cleanQuoteTerms('{"plan":"core","students":"180","addons":["scouts","nope"],"extras":{"lock3":true,"domain":{"mode":"separate"}}}');
  assert.equal(t2.students, 180); assert.deepEqual(t2.addons, ['scouts']); assert.equal(t2.extras.domain.mode, 'separate'); assert.equal(t2.extras.lock3, true);
});

console.log('billing-logic: ' + n + ' passed');
