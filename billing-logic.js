// SVM EdTech Admin: the billing rules in one place, with no database in it, so they can be tested on their own.
// server.js calls these for quotations, invoices, payments and renewals.

export const MODULE_LABELS = {
  fees: 'Fees management',
  attendance: 'Attendance',
  exams: 'Exams & results',
  accounting: 'Accounting',
  staff_basic: 'Staff directory & attendance',
  staff_payroll: 'Staff payroll',
  inventory: 'Inventory',
  hostel: 'Hostel',
  transport: 'Transport',
  library: 'Library',
  timetable_homework: 'Timetable & homework',
  communications: 'Notices & messages',
};
export const MODULE_KEYS = Object.keys(MODULE_LABELS);
export const PLAN_LABELS = {
  erp_selected_modules: 'School ERP, selected modules',
  erp_all_modules: 'School ERP, all modules',
  erp_all_modules_website: 'School ERP, all modules + school website',
};
// The five per-student plans on svmedtech.com (2026 price list). Older schools keep the three legacy plan types above.
export const TIER_LABELS = {
  starter: 'Starter (up to 100 students, flat yearly fee)',
  basic: 'Basic',
  core: 'Core',
  complete: 'Complete',
  complete_website: 'Complete + Website',
  college: 'College (junior or degree college)',
  website_only: 'Website only (flat yearly fee)',
};
export const TIER_KEYS = Object.keys(TIER_LABELS);
export const TIER_DEFAULTS = {
  starter: { rate: 0, min: 3000, setupRate: 0, setupMin: 0 },
  basic: { rate: 30, min: 6000, setupRate: 30, setupMin: 4000 },
  core: { rate: 45, min: 9000, setupRate: 30, setupMin: 4000 },
  complete: { rate: 70, min: 18000, setupRate: 40, setupMin: 6000 },
  complete_website: { rate: 85, min: 25000, setupRate: 50, setupMin: 10000 },
  // Junior and degree colleges: one list, every module, no website. The final price is agreed in the written quote.
  college: { rate: 100, min: 30000, setupRate: 50, setupMin: 15000 },
  // A school that has only the website (hosting, SSL, backup, small updates): one flat yearly fee, no per-student part, no setup fee.
  website_only: { rate: 0, min: 6000, setupRate: 0, setupMin: 0 },
};
// Which ERP modules each plan switches on (the school's ERP reads plan_modules).
const CORE_SET = ['fees', 'attendance', 'exams', 'communications'];

export const TIER_MODULES = {
  starter: ['fees', 'attendance', 'communications'],
  basic: CORE_SET,
  core: [...CORE_SET, 'timetable_homework', 'staff_basic'],
  complete: Object.keys(MODULE_LABELS),
  complete_website: Object.keys(MODULE_LABELS),
  college: Object.keys(MODULE_LABELS),
  website_only: [],
};
// Logins and apps each plan includes (the standard). A role not in the plan gets no login; connected screens disappear.
export const TIER_FEATURES = {
  starter:          { parentLogin: false, teacherLogin: false, parentApp: false, backups: 'weekly' },
  basic:            { parentLogin: true,  teacherLogin: false, parentApp: false, backups: 'weekly' },
  core:             { parentLogin: true,  teacherLogin: true,  parentApp: false, backups: 'nightly' },
  complete:         { parentLogin: true,  teacherLogin: true,  parentApp: true,  backups: 'nightly' },
  complete_website: { parentLogin: true,  teacherLogin: true,  parentApp: true,  backups: 'nightly' },
  college:          { parentLogin: true,  teacherLogin: true,  parentApp: true,  backups: 'nightly' },
  website_only:     { parentLogin: false, teacherLogin: false, parentApp: false, backups: 'weekly' },
};
// Yearly add-ons, priced per school unless noted. unit: 'school' = flat, 'student' = rate x students (minimum applies), 'bus' = rate per bus.
// setup is a one-time fee (only Biometric needs one: installing the bridge on the school's office PC).
export const ADDON_LABELS = {
  scouts: 'Scouts & Guides', followup: 'Follow-up Hub', biometric: 'Biometric Attendance', bustrack: 'Bus Live Tracking',
  appraisal: 'Teacher Appraisal', retention: 'Admissions & Retention', spoken: 'Spoken English', helperapp: 'Helper (Aya) App',
};
export const ADDON_KEYS = Object.keys(ADDON_LABELS);
export const ADDON_DEFAULTS = {
  retention: { unit: 'school',  rate: 4000, min: 0,    setup: 0 },
  appraisal: { unit: 'school',  rate: 3000, min: 0,    setup: 0 },
  followup:  { unit: 'school',  rate: 3000, min: 0,    setup: 0 },
  biometric: { unit: 'school',  rate: 3000, min: 0,    setup: 2000 },
  scouts:    { unit: 'school',  rate: 1500, min: 0,    setup: 0 },
  helperapp: { unit: 'school',  rate: 1000, min: 0,    setup: 0 },
  bustrack:  { unit: 'bus',     rate: 1200, min: 3000, setup: 0 },
  spoken:    { unit: 'student', rate: 30,   min: 5000, setup: 0 },
};
export const ADDON_UNIT_NOTE = { school: 'per school', student: 'per student', bus: 'per bus' };
export const STARTER_FREE_LIMIT = 100;
export const LEGACY_PLAN_TYPES = Object.keys(PLAN_LABELS);
Object.assign(PLAN_LABELS, TIER_LABELS);
export const PLAN_TYPES = Object.keys(PLAN_LABELS);
export const isTier = p => TIER_KEYS.includes(p);

export const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const num = v => (v === '' || v == null || isNaN(Number(v)) ? null : Math.max(0, r2(v)));

// What admin stores in vendor_settings.billing_config. Every price is optional (null = not set yet).
export function defaultBillingConfig() {
  return {
    moduleYearly: Object.fromEntries(MODULE_KEYS.map(k => [k, null])),
    setupFees: { erp_selected_modules: null, erp_all_modules: null, erp_all_modules_website: null },
    tiers: JSON.parse(JSON.stringify(TIER_DEFAULTS)),
    addons: JSON.parse(JSON.stringify(ADDON_DEFAULTS)),
    domain: { rate: 1500 },
    agreementVersion: 'v1, December 2026',
    advancePercent: 50,
    agreementText: '',
    gstEnabled: false,
    gstRate: 18,
    gstin: '',
    pan: '',
    quoteValidityDays: 15,
    dueDays: 15,
    terms: '',
    udyam: 'UDYAM-AP-24-0075393',
    signatoryName: 'Venu Madhav Sankavaram',
    signatoryTitle: 'Founder',
    signatureImage: '',
    sealImage: '',
    qrImage: '',
  };
}

// Clean whatever the browser sent, so a bad value can never be stored.
export function cleanBillingConfig(input, current) {
  const base = Object.assign(defaultBillingConfig(), current || {});
  const i = input || {};
  const out = defaultBillingConfig();
  for (const k of MODULE_KEYS) out.moduleYearly[k] = i.moduleYearly && k in i.moduleYearly ? num(i.moduleYearly[k]) : (base.moduleYearly || {})[k] ?? null;
  for (const t of TIER_KEYS) {
    const bt = (base.tiers || {})[t] || TIER_DEFAULTS[t], it = (i.tiers || {})[t] || {};
    const pick = f => (f in it ? num(it[f]) : num(bt[f]));
    out.tiers[t] = { rate: pick('rate') ?? 0, min: pick('min') ?? 0, setupRate: pick('setupRate') ?? 0, setupMin: pick('setupMin') ?? 0 };
  }
  out.addons = {};
  for (const k of ADDON_KEYS) {
    const bd = (base.addons || {})[k] || ADDON_DEFAULTS[k], id = (i.addons || {})[k] || {};
    const pick = f => (f in id ? num(id[f]) : num(bd[f]));
    out.addons[k] = { unit: ADDON_DEFAULTS[k].unit, rate: pick('rate') ?? 0, min: pick('min') ?? 0, setup: pick('setup') ?? 0 };
  }
  const bdm = Object.assign({ rate: 1500 }, base.domain || {}), idm = i.domain || {};
  out.domain = { rate: ('rate' in idm ? num(idm.rate) : num(bdm.rate)) ?? 0 };
  for (const p of LEGACY_PLAN_TYPES) out.setupFees[p] = i.setupFees && p in i.setupFees ? num(i.setupFees[p]) : (base.setupFees || {})[p] ?? null;
  out.agreementVersion = String(i.agreementVersion != null ? i.agreementVersion : base.agreementVersion || '').trim().slice(0, 40) || 'v1, December 2026';
  const ap = i.advancePercent != null && i.advancePercent !== '' ? Number(i.advancePercent) : Number(base.advancePercent);
  out.advancePercent = isNaN(ap) ? 50 : Math.min(100, Math.max(0, Math.round(ap)));
  out.agreementText = String(i.agreementText != null ? i.agreementText : base.agreementText || '').slice(0, 12000);
  out.gstEnabled = i.gstEnabled != null ? !!i.gstEnabled : !!base.gstEnabled;
  const rate = i.gstRate != null && i.gstRate !== '' ? Number(i.gstRate) : base.gstRate;
  out.gstRate = isNaN(rate) ? 18 : Math.min(28, Math.max(0, r2(rate)));
  out.gstin = String(i.gstin != null ? i.gstin : base.gstin || '').trim().toUpperCase().slice(0, 20);
  out.pan = String(i.pan != null ? i.pan : base.pan || '').trim().toUpperCase().slice(0, 12);
  const qv = i.quoteValidityDays != null && i.quoteValidityDays !== '' ? parseInt(i.quoteValidityDays, 10) : base.quoteValidityDays;
  out.quoteValidityDays = Math.min(180, Math.max(1, isNaN(qv) ? 15 : qv));
  const dd = i.dueDays != null && i.dueDays !== '' ? parseInt(i.dueDays, 10) : base.dueDays;
  out.dueDays = Math.min(180, Math.max(0, isNaN(dd) ? 15 : dd));
  const img = (k, max) => { const v = i[k] != null ? String(i[k]) : String(base[k] || ''); return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/.test(v) && v.length <= max ? v : ''; };
  out.signatureImage = img('signatureImage', 250000);
  out.sealImage = img('sealImage', 250000);
  out.qrImage = img('qrImage', 250000);
  out.signatoryName = String(i.signatoryName != null ? i.signatoryName : base.signatoryName || '').trim().slice(0, 80);
  out.signatoryTitle = String(i.signatoryTitle != null ? i.signatoryTitle : base.signatoryTitle || '').trim().slice(0, 80);
  out.udyam = String(i.udyam != null ? i.udyam : base.udyam || '').trim().toUpperCase().slice(0, 30);
  out.terms = String(i.terms != null ? i.terms : base.terms || '').slice(0, 2000);
  return out;
}

// The legacy "transport_library" module means both; price it as both.
export function expandModules(mods) {
  const out = [];
  for (const m of Array.isArray(mods) ? mods : []) {
    if (m === 'transport_library') { out.push('transport', 'library'); continue; }
    if (MODULE_LABELS[m]) out.push(m);
  }
  return out.filter((m, i) => out.indexOf(m) === i);
}

// Lines for a school's plan: a one-time setup line and the yearly subscription.
// bundle = { all, allWebsite } are the two package prices (vendor_settings default_price_* columns).
// Anything with no price set is returned as a line with amount 0 and listed in `missing`, never guessed.
// Per-student plans: yearly = max(minimum, rate x students); setup likewise. Needs the student count.
export function tierAmounts(tier, students, cfg) {
  const t = Object.assign({}, TIER_DEFAULTS[tier], ((cfg || {}).tiers || {})[tier]);
  const n = Math.max(0, Math.floor(Number(students) || 0));
  return { students: n, yearly: r2(Math.max(t.min, t.rate * n)), setup: r2(Math.max(t.setupMin, t.setupRate * n)), t };
}
const inr = n => 'Rs ' + Math.round(n).toLocaleString('en-IN');

export function priceFor({ planType, planModules, cfg, bundle, includeSetup = true, includeSubscription = true, students }) {
  const c = Object.assign(defaultBillingConfig(), cfg || {});
  const lines = [], missing = [];
  const plan = PLAN_TYPES.includes(planType) ? planType : null;
  if (!plan) return { lines, missing: ['plan'], plan: null };
  if (isTier(plan)) {
    let n = Math.floor(Number(students) || 0);
    if (plan === 'website_only') n = Math.max(1, n); // a flat fee: the student count does not matter
    if (n < 1) return { lines, missing: ['number of students'], plan };
    if (plan === 'starter') {
      if (n > STARTER_FREE_LIMIT) return { lines, missing: ['Starter is free only up to ' + STARTER_FREE_LIMIT + ' students; choose a paid plan'], plan };
      const st = tierAmounts('starter', n, c);
      if (includeSubscription && st.yearly > 0) lines.push({ kind: 'subscription', description: 'Yearly subscription, Starter (up to ' + STARTER_FREE_LIMIT + ' students, no setup charge)', qty: 1, rate: st.yearly, amount: st.yearly });
      return { lines, missing, plan };
    }
    const a = tierAmounts(plan, n, c), L = TIER_LABELS[plan];
    if (plan === 'website_only') {
      if (includeSubscription) lines.push({ kind: 'subscription', description: 'Yearly website hosting and care: hosting, SSL padlock, backup and small updates', qty: 1, rate: a.yearly, amount: a.yearly });
      return { lines, missing, plan };
    }
    if (includeSetup) lines.push({ kind: 'setup', description: 'One-time setup and onboarding, ' + L + ' (' + n + ' students x ' + inr(a.t.setupRate) + ', minimum ' + inr(a.t.setupMin) + ')', qty: 1, rate: a.setup, amount: a.setup });
    if (includeSubscription) lines.push({ kind: 'subscription', description: 'Yearly subscription, ' + L + ' (' + n + ' students x ' + inr(a.t.rate) + ', minimum ' + inr(a.t.min) + ')', qty: 1, rate: a.yearly, amount: a.yearly });
    return { lines, missing, plan };
  }
  if (includeSetup) {
    const fee = (c.setupFees || {})[plan];
    if (fee == null) missing.push('setup fee');
    lines.push({ kind: 'setup', description: 'One-time setup and onboarding (' + PLAN_LABELS[plan] + ')', qty: 1, rate: fee == null ? 0 : fee, amount: fee == null ? 0 : fee });
  }
  if (includeSubscription) {
    if (plan === 'erp_selected_modules') {
      const mods = expandModules(planModules);
      if (!mods.length) missing.push('modules');
      for (const m of mods) {
        const p = (c.moduleYearly || {})[m];
        if (p == null) missing.push(MODULE_LABELS[m]);
        lines.push({ kind: 'subscription', module: m, description: MODULE_LABELS[m] + ', yearly subscription', qty: 1, rate: p == null ? 0 : p, amount: p == null ? 0 : p });
      }
    } else {
      const p = plan === 'erp_all_modules' ? (bundle || {}).all : (bundle || {}).allWebsite;
      const pn = p == null ? null : num(p);
      if (pn == null) missing.push('yearly package price');
      lines.push({ kind: 'subscription', description: 'Yearly subscription (' + PLAN_LABELS[plan] + ')', qty: 1, rate: pn == null ? 0 : pn, amount: pn == null ? 0 : pn });
    }
  }
  return { lines, missing, plan };
}

// Priced lines for ticked add-ons. qty is shown as the number of students or buses when the unit needs one.
// counts: { students, buses }. A bus add-on with no bus count is priced for its minimum number of buses.
export function addonLines(keys, cfg, counts = {}) {
  const c = Object.assign(defaultBillingConfig(), cfg || {});
  const out = [];
  for (const k of Array.isArray(keys) ? keys : []) {
    if (!ADDON_LABELS[k]) continue;
    const a = Object.assign({}, ADDON_DEFAULTS[k], (c.addons || {})[k]), L = ADDON_LABELS[k];
    if (a.unit === 'student') {
      const n = Math.max(0, Math.floor(Number(counts.students) || 0));
      const amt = Math.max(a.min, a.rate * n);
      out.push({ kind: 'subscription', addon: k, description: 'Add-on, yearly: ' + L + ' (' + n + ' students x ' + inr(a.rate) + ', minimum ' + inr(a.min) + ')', qty: 1, rate: r2(amt), amount: r2(amt) });
    } else if (a.unit === 'bus') {
      const minBuses = a.rate > 0 ? Math.ceil(a.min / a.rate) : 1;
      const n = Math.max(minBuses, Math.floor(Number(counts.buses) || 0));
      out.push({ kind: 'subscription', addon: k, description: 'Add-on, yearly: ' + L + ' (per bus, minimum ' + inr(a.min) + ')', qty: n, rate: a.rate, amount: r2(n * a.rate) });
    } else {
      out.push({ kind: 'subscription', addon: k, description: 'Add-on, yearly: ' + L, qty: 1, rate: a.rate, amount: a.rate });
    }
    if (a.setup > 0) out.push({ kind: 'setup', addon: k, description: 'One-time setup: ' + L, qty: 1, rate: a.setup, amount: a.setup });
  }
  return out;
}

// The Quote Calculator: one place that works out a whole quotation from the student count and what is ticked.
// input: { plan, students, addons[], buses, lock3, addonBundle, website: { on, amount, domain }, extraDiscount }
// Returns the quotation lines (setup and yearly), every discount as its own row, a "how it was worked out" note per row,
// warnings, and the figures a school asks about: first-year total, yearly after that, and the 3-year total when locked.
// Nothing here guesses: a missing price is a warning, never a made-up number.
export const LOCK_PERCENT = 10;
export const ADDON_BUNDLE_MIN = 3;
export const ADDON_BUNDLE_PERCENT = 10;
export function quoteCalc(input, cfg) {
  const c = Object.assign(defaultBillingConfig(), cfg || {});
  const i = input || {};
  const plan = isTier(i.plan) ? i.plan : null;
  const students = Math.min(100000, Math.max(0, Math.floor(Number(i.students) || 0)));
  const lines = [], rows = [], warnings = [];
  const inrf = n => 'Rs ' + Math.round(n).toLocaleString('en-IN');
  const out = { plan, students, lines, rows, warnings, planYearly: 0, planSetup: 0, addonYearly: 0, addonSetup: 0, websiteYearly: 0, domainYearly: 0, lockDiscount: 0, bundleDiscount: 0, extraDiscount: 0, discount: 0, subtotal: 0, firstYear: 0, yearlyAfter: 0, threeYear: null, discountNote: '' };
  if (!plan) { warnings.push('Choose a plan first.'); return out; }
  if (plan !== 'website_only' && students < 1) { warnings.push('Enter the number of students.'); return out; }
  if (students > 3000) warnings.push('More than 3,000 students: the price list says to give a written quote for schools this big. Check the figures before sending.');
  const websiteIncluded = plan === 'complete_website';
  const W = i.website || {};
  // The domain name can be inside the website fee ('included'), billed as its own yearly line ('separate'), or left to the school ('none').
  const dmode = ['included', 'separate', 'none'].includes(i.domainMode) ? i.domainMode : (W.domain !== false ? 'included' : 'none');
  const webDesc = 'Yearly website care: hosting' + (dmode === 'included' ? ', domain name' : '') + ', SSL padlock, backup and small updates';
  const webAmount = W.amount != null && W.amount !== '' && !isNaN(Number(W.amount)) ? Math.max(0, r2(W.amount)) : null;
  // 1. the plan
  if (plan === 'website_only') {
    const t = Object.assign({}, TIER_DEFAULTS.website_only, (c.tiers || {}).website_only);
    const y = webAmount != null ? webAmount : t.min;
    lines.push({ kind: 'subscription', description: webDesc, qty: 1, rate: y, amount: y });
    out.planYearly = y; rows.push({ label: 'Website, hosting and domain, yearly', amount: y, note: webAmount != null ? 'Price you entered' : 'Price list, website only' });
  } else if (plan === 'starter') {
    if (students > STARTER_FREE_LIMIT) { warnings.push('Starter is only for up to ' + STARTER_FREE_LIMIT + ' students. Choose a paid plan.'); return out; }
    const t = Object.assign({}, TIER_DEFAULTS.starter, (c.tiers || {}).starter);
    lines.push({ kind: 'subscription', description: 'Yearly subscription, Starter (up to ' + STARTER_FREE_LIMIT + ' students)', qty: 1, rate: t.min, amount: t.min });
    out.planYearly = t.min; rows.push({ label: 'Starter, yearly', amount: t.min, note: 'Up to ' + STARTER_FREE_LIMIT + ' students, no setup charge' });
  } else {
    const a = tierAmounts(plan, students, c), L = TIER_LABELS[plan];
    const yRaw = a.t.rate * students, sRaw = a.t.setupRate * students;
    out.planYearly = a.yearly; out.planSetup = a.setup;
    lines.push({ kind: 'setup', description: 'One-time setup and onboarding, ' + L + ' (' + students + ' students x ' + inrf(a.t.setupRate) + ', minimum ' + inrf(a.t.setupMin) + ')', qty: 1, rate: a.setup, amount: a.setup });
    lines.push({ kind: 'subscription', description: 'Yearly subscription, ' + L + ' (' + students + ' students x ' + inrf(a.t.rate) + ', minimum ' + inrf(a.t.min) + ')', qty: 1, rate: a.yearly, amount: a.yearly });
    rows.push({ label: L + ', yearly', amount: a.yearly, note: students + ' x ' + inrf(a.t.rate) + ' = ' + inrf(yRaw) + (yRaw < a.t.min ? ', below the minimum ' + inrf(a.t.min) + ', so the minimum applies' : '') });
    rows.push({ label: L + ', setup (one time)', amount: a.setup, note: students + ' x ' + inrf(a.t.setupRate) + ' = ' + inrf(sRaw) + (sRaw < a.t.setupMin ? ', below the minimum ' + inrf(a.t.setupMin) + ', so the minimum applies' : '') });
  }
  // 2. website, hosting and domain as a separate line (not for plans that already include a website, or when the plan is the website itself)
  if (plan !== 'website_only') {
    if (W.on && websiteIncluded) warnings.push('Complete + Website already includes the school website, so no separate website line is added. Write in the quote who pays the yearly domain renewal.');
    else if (W.on) {
      const t = Object.assign({}, TIER_DEFAULTS.website_only, (c.tiers || {}).website_only);
      const y = webAmount != null ? webAmount : t.min;
      if (!(y > 0)) { warnings.push('The website price is 0, so no website line was added. Type the yearly price.'); }
      else {
      out.websiteYearly = y;
      lines.push({ kind: 'subscription', description: webDesc, qty: 1, rate: y, amount: y });
      rows.push({ label: 'Website, hosting and domain, yearly', amount: y, note: webAmount != null ? 'Price you entered' : 'Price list, website only' });
      }
    }
  }
  // 2b. the domain name as its own yearly line (any plan)
  if (dmode === 'separate') {
    const dRate = i.domainAmount != null && i.domainAmount !== '' && !isNaN(Number(i.domainAmount)) ? Math.max(0, r2(i.domainAmount)) : Math.max(0, num((c.domain || {}).rate) ?? 0);
    if (!(dRate > 0)) warnings.push('The domain price is 0, so no domain line was added. Set the domain price in Billing setup, or type it.');
    else {
      const nm = String(i.domainName || '').trim().slice(0, 80);
      out.domainYearly = dRate;
      lines.push({ kind: 'subscription', description: 'Domain name, yearly renewal' + (nm ? ' (' + nm + ')' : ''), qty: 1, rate: dRate, amount: dRate });
      rows.push({ label: 'Domain name, yearly', amount: dRate, note: 'Charged separately' + (i.domainAmount != null && i.domainAmount !== '' ? ', price you entered' : ', price list') });
    }
  }
  // 3. add-ons
  const keys = (Array.isArray(i.addons) ? i.addons : []).filter(k => ADDON_LABELS[k]);
  const al = addonLines(keys, c, { students, buses: i.buses });
  for (const l of al) {
    lines.push(l);
    if (l.kind === 'setup') out.addonSetup += l.amount; else out.addonYearly += l.amount;
    rows.push({ label: l.description.replace(/^Add-on, yearly: /, 'Add-on: ').replace(/^One-time setup: /, 'Add-on setup (one time): '), amount: l.amount, note: l.qty > 1 ? l.qty + ' x ' + inrf(l.rate) : '' });
  }
  out.addonYearly = r2(out.addonYearly); out.addonSetup = r2(out.addonSetup);
  // 4. discounts. The 3-year lock is 10% of the plan's yearly fee only; setup is never discounted. The add-on discount is 10% of the add-ons' yearly fees when 3 or more are taken.
  const lockOn = !!i.lock3 && plan !== 'website_only' && plan !== 'starter';
  if (lockOn) { out.lockDiscount = r2(out.planYearly * LOCK_PERCENT / 100); }
  if (i.lock3 && !lockOn) warnings.push('The 3-year lock applies to the per-student ERP plans, so it was left out.');
  const bundleOn = i.addonBundle !== false && keys.length >= ADDON_BUNDLE_MIN;
  if (bundleOn) out.bundleDiscount = r2(out.addonYearly * ADDON_BUNDLE_PERCENT / 100);
  out.extraDiscount = Math.max(0, r2(i.extraDiscount));
  const subtotal = r2(lines.reduce((s, l) => s + l.amount, 0));
  out.subtotal = subtotal;
  const disc = r2(Math.min(subtotal, out.lockDiscount + out.bundleDiscount + out.extraDiscount));
  out.discount = disc;
  const bits = [];
  if (out.lockDiscount) bits.push('3-year lock: ' + LOCK_PERCENT + '% off the yearly plan fee (' + inrf(out.planYearly) + ') = ' + inrf(out.lockDiscount));
  if (out.bundleDiscount) bits.push(ADDON_BUNDLE_PERCENT + '% off ' + keys.length + ' add-ons (' + inrf(out.addonYearly) + ') = ' + inrf(out.bundleDiscount));
  if (out.extraDiscount) bits.push('Extra discount ' + inrf(out.extraDiscount));
  out.discountNote = bits.join('; ');
  if (out.lockDiscount) rows.push({ label: '3-year lock discount', amount: -out.lockDiscount, note: LOCK_PERCENT + '% of the yearly plan fee ' + inrf(out.planYearly) + '. Setup is not discounted' });
  if (out.bundleDiscount) rows.push({ label: 'Add-on discount', amount: -out.bundleDiscount, note: ADDON_BUNDLE_PERCENT + '% of the add-ons ' + inrf(out.addonYearly) + ' (' + keys.length + ' add-ons taken)' });
  if (out.extraDiscount) rows.push({ label: 'Extra discount', amount: -out.extraDiscount, note: 'Entered by you' });
  // 5. the figures a school asks about
  out.firstYear = r2(subtotal - disc);
  const setupTotal = r2(out.planSetup + out.addonSetup);
  const yearlyGross = r2(out.planYearly + out.addonYearly + out.websiteYearly + out.domainYearly);
  out.yearlyAfter = r2(yearlyGross - out.lockDiscount - out.bundleDiscount);
  if (lockOn) out.threeYear = r2(setupTotal + out.yearlyAfter * 3);
  out.setupTotal = setupTotal;
  if (disc >= subtotal && subtotal > 0) warnings.push('Discounts are as large as the total.');
  return out;
}

// What a school agreed beyond its plan, kept on the school so every yearly renewal bill follows it.
// extras = { lock3, lockUntil, lockedRates:{tiers:{plan:{rate,min,setupRate,setupMin}},addons:{key:{...}}}, website:{on,amount}, domain:{mode,amount,name}, buses }
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export function cleanExtras(v) {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  const e = v && typeof v === 'object' ? v : {};
  const out = { lock3: !!e.lock3, lockUntil: typeof e.lockUntil === 'string' && DAY.test(e.lockUntil) ? e.lockUntil : null, lockedRates: null, website: { on: !!(e.website && e.website.on), amount: num(e.website && e.website.amount) }, domain: { mode: 'included', amount: null, name: '' }, buses: null };
  const d = e.domain || {};
  out.domain = { mode: ['included', 'separate', 'none'].includes(d.mode) ? d.mode : 'included', amount: num(d.amount), name: String(d.name || '').trim().slice(0, 80) };
  const b = parseInt(e.buses, 10); out.buses = !isNaN(b) && b > 0 ? Math.min(b, 1000) : null;
  if (out.lock3 && e.lockedRates && typeof e.lockedRates === 'object') {
    const lr = { tiers: {}, addons: {} };
    for (const t of TIER_KEYS) { const x = (e.lockedRates.tiers || {})[t]; if (x) lr.tiers[t] = { rate: num(x.rate) ?? 0, min: num(x.min) ?? 0, setupRate: num(x.setupRate) ?? 0, setupMin: num(x.setupMin) ?? 0 }; }
    for (const k of ADDON_KEYS) { const x = (e.lockedRates.addons || {})[k]; if (x) lr.addons[k] = { unit: ADDON_DEFAULTS[k].unit, rate: num(x.rate) ?? 0, min: num(x.min) ?? 0, setup: num(x.setup) ?? 0 }; }
    out.lockedRates = lr;
  }
  if (!out.lock3) out.lockUntil = null;
  return out;
}
// The rates to freeze for a school that takes the 3-year lock: its plan's rates and its add-ons' rates as they are today.
export function lockSnapshot(plan, addons, cfg) {
  const c = Object.assign(defaultBillingConfig(), cfg || {});
  const lr = { tiers: {}, addons: {} };
  if (TIER_KEYS.includes(plan)) lr.tiers[plan] = Object.assign({}, TIER_DEFAULTS[plan], (c.tiers || {})[plan]);
  for (const k of (addons || [])) if (ADDON_DEFAULTS[k]) lr.addons[k] = Object.assign({}, ADDON_DEFAULTS[k], (c.addons || {})[k]);
  return lr;
}
// The yearly renewal bill for a per-student school: the plan, its add-ons, the website and domain it agreed, and the 3-year lock
// (the locked rates and the 10% off) while the lock is running. After the lock ends, today's price list applies.
export function renewalLines({ plan, students, addons, extras, cfg, termStart }) {
  const ex = cleanExtras(extras), c = Object.assign(defaultBillingConfig(), cfg || {});
  const lockActive = !!(ex.lock3 && ex.lockUntil && termStart && termStart <= ex.lockUntil);
  let use = c;
  if (lockActive && ex.lockedRates) use = Object.assign({}, c, { tiers: Object.assign({}, c.tiers, ex.lockedRates.tiers), addons: Object.assign({}, c.addons, ex.lockedRates.addons) });
  const calc = quoteCalc({ plan, students, addons, buses: ex.buses, lock3: lockActive, addonBundle: true, domainMode: ex.domain.mode, domainAmount: ex.domain.amount, domainName: ex.domain.name,
    website: { on: ex.website.on, amount: ex.website.amount } }, use);
  const lines = calc.lines.filter(l => l.kind === 'subscription');
  const discount = r2(calc.lockDiscount + calc.bundleDiscount);
  const notes = [];
  if (calc.lockDiscount) notes.push('3-year price lock until ' + ex.lockUntil + ': 10% off the yearly plan fee at the locked rates.');
  if (calc.bundleDiscount) notes.push('10% off for 3 or more add-ons.');
  if (ex.lock3 && !lockActive) notes.push('The 3-year price lock has ended, so today\'s price list applies.');
  return { lines, discount, notes: notes.join(' '), calc, lockActive, warnings: calc.warnings };
}

// The service agreement a school signs. This is plain-English starter text for a lawyer to review; the real wording can be replaced in Billing setup.
// {company}, {school}, {advance} and {balance} are filled in when it is printed.
export const DEFAULT_AGREEMENT_TEXT = [
  '1. What we provide',
  '{company} provides the school ERP and related services listed in Schedule 1 to {school}, for the term shown there. Anything not listed is not included. Extra work is quoted and agreed separately, in writing, before it starts.',
  '2. Fees and payment',
  'The one-time setup fee and the first-year fee are payable as shown in Schedule 1: {advance} before work starts and {balance} before the system is switched on for the school. Every later year is billed in full at least 15 days before the term ends, and is due within the number of days printed on the bill. If a payment is late, {company} may pause access after giving the school written notice, and will restore it as soon as the payment is received.',
  '3. Price lock and price changes',
  'If Schedule 1 shows a 3-year price lock, the plan and add-on rates stay as shown for those 3 years. Otherwise, rates may change at renewal, and the school will be told at least 30 days before the renewal bill.',
  '4. Website and domain name',
  'Where the website or domain name is part of Schedule 1, the school is the owner and registrant of its domain name. {company} manages hosting, security certificate and renewals for the school and will hand over all details if the agreement ends. Domain renewal is charged as shown in Schedule 1.',
  '5. School data and privacy',
  'All student, parent, staff and fee data belongs to the school. {company} uses it only to run the service for the school and does not sell or share it, except where the law requires. The school is responsible for the accuracy of what it enters and for who it gives logins to. Both sides will follow the Digital Personal Data Protection Act, 2023 and any other law that applies to them.',
  '6. Backups and availability',
  '{company} keeps regular backups as listed in Schedule 1 and works to keep the service running. It may be unavailable for short periods for maintenance or because of things outside its control, such as internet or power failures, or problems at the hosting company.',
  '7. Support and changes',
  'Support is given during working hours by phone, WhatsApp or email. Small fixes are free. Custom changes are charged at the rates in the quotation: half a day or a full day of work.',
  '8. Ending the agreement',
  'Either side may end the agreement at the end of a term by giving 30 days written notice. On ending, {company} will give the school a copy of its data in a standard format. Fees already paid for a term that has started are not refunded.',
  '9. Responsibility',
  '{company} is responsible only for the service described here. Its total liability for any claim is limited to the fees the school paid for the current term. Neither side is liable for indirect losses.',
  '10. Law and disputes',
  'This agreement is governed by the laws of India. The sides will first try to settle any dispute by talking. If that fails, the courts at the place where {company} is located will decide.',
  '11. Whole agreement',
  'This agreement, Schedule 1 and the signed quotation are the whole agreement. Any change must be in writing and signed by both sides.',
].join('\n');
export function agreementText(cfg, vars) {
  const c = Object.assign(defaultBillingConfig(), cfg || {});
  const raw = String(c.agreementText || '').trim() ? c.agreementText : DEFAULT_AGREEMENT_TEXT;
  const v = vars || {};
  return raw.replace(/\{(company|school|advance|balance)\}/g, (m, k) => (v[k] != null && v[k] !== '' ? String(v[k]) : m));
}
// The agreed terms kept with a quotation, so they can be copied to the school when the quote is accepted.
export function cleanQuoteTerms(v) {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  const t = v && typeof v === 'object' ? v : {};
  if (!TIER_KEYS.includes(t.plan)) return null;
  const n = parseInt(t.students, 10);
  return {
    plan: t.plan,
    students: !isNaN(n) && n > 0 ? Math.min(n, 100000) : null,
    addons: (Array.isArray(t.addons) ? t.addons : []).filter((k, i, a) => ADDON_KEYS.includes(k) && a.indexOf(k) === i),
    extras: cleanExtras(t.extras),
  };
}

// Clean the lines a user typed or edited: only what is needed, amounts worked out here, never trusted from the browser.
export function cleanLines(lines) {
  const out = [];
  for (const l of Array.isArray(lines) ? lines : []) {
    const description = String((l && l.description) || '').trim().slice(0, 300);
    const qty = l && l.qty != null && l.qty !== '' ? Number(l.qty) : 1;
    const rate = l && l.rate != null && l.rate !== '' ? Number(l.rate) : 0;
    if (!description || isNaN(qty) || isNaN(rate) || qty <= 0 || rate < 0) continue;
    const kind = ['setup', 'subscription', 'other'].includes(l.kind) ? l.kind : 'other';
    out.push({ kind, module: l.module && MODULE_LABELS[l.module] ? l.module : undefined, description, qty: r2(qty), rate: r2(rate), amount: r2(qty * rate) });
  }
  return out;
}

// Totals for lines (or a single amount), a discount and GST. GST is worked out on what is left after the discount.
export function computeTotals({ lines, amount, discount, gstApplicable, gstRate }) {
  const hasLines = Array.isArray(lines) && lines.length > 0;
  const subtotal = hasLines ? r2(lines.reduce((s, l) => s + (Number(l.amount) || 0), 0)) : r2(amount);
  const disc = Math.min(subtotal, Math.max(0, r2(discount)));
  const taxable = r2(subtotal - disc);
  const rate = gstApplicable && gstRate != null && !isNaN(Number(gstRate)) ? Number(gstRate) : 0;
  const gstAmount = gstApplicable ? r2(taxable * rate / 100) : 0;
  return { subtotal, discount: disc, taxable, gstAmount, total: r2(taxable + gstAmount) };
}

// Where an invoice stands, from what was paid. Cancelled invoices stay cancelled.
export function paymentStatus({ total, paid, status }) {
  if (status === 'cancelled') return 'cancelled';
  const t = r2(total), p = r2(paid);
  if (t > 0 && p >= t - 0.005) return 'paid';
  if (p > 0) return 'partial';
  return 'pending';
}
export function effectiveStatus({ status, dueDate, today }) {
  if ((status === 'pending' || status === 'partial') && dueDate && String(dueDate).slice(0, 10) < today) return 'overdue';
  return status;
}

const pad = n => String(n).padStart(2, '0');
export const isoDay = d => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
export function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return isoDay(d); }
// One year of service: 1 Apr 2026 to 31 Mar 2027.
export function termEndForYear(startIso) {
  const d = new Date(startIso + 'T00:00:00Z');
  const day = d.getUTCDate(), month = d.getUTCMonth();
  const next = new Date(Date.UTC(d.getUTCFullYear() + 1, month, 1));
  const last = new Date(Date.UTC(next.getUTCFullYear(), month + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(day, last));
  next.setUTCDate(next.getUTCDate() - 1);
  return isoDay(next);
}
// A renewal starts the day after the current term ends, or today if the plan already lapsed (or never started).
export function nextTerm({ planValidUntil, today }) {
  const v = planValidUntil ? String(planValidUntil).slice(0, 10) : null;
  const start = v && v >= today ? addDays(v, 1) : today;
  return { termStart: start, termEnd: termEndForYear(start) };
}

// Indian-style amount in words for receipts, e.g. 12500 -> "Twelve Thousand Five Hundred Rupees Only".
export function amountInWords(n) {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = x => x < 20 ? ones[x] : tens[Math.floor(x / 10)] + (x % 10 ? ' ' + ones[x % 10] : '');
  const three = x => (x >= 100 ? ones[Math.floor(x / 100)] + ' Hundred' + (x % 100 ? ' ' : '') : '') + (x % 100 ? two(x % 100) : '');
  const v = r2(n); let rupees = Math.floor(v); const paise = Math.round((v - rupees) * 100);
  if (rupees === 0 && paise === 0) return 'Zero Rupees Only';
  const parts = [];
  const crore = Math.floor(rupees / 10000000); rupees %= 10000000;
  const lakh = Math.floor(rupees / 100000); rupees %= 100000;
  const thou = Math.floor(rupees / 1000); rupees %= 1000;
  if (crore) parts.push(three(crore) + ' Crore');
  if (lakh) parts.push(two(lakh) + ' Lakh');
  if (thou) parts.push(two(thou) + ' Thousand');
  if (rupees) parts.push(three(rupees));
  let words = parts.join(' ') + (parts.length ? ' Rupees' : '');
  if (paise) words += (parts.length ? ' and ' : '') + two(paise) + ' Paise';
  return words + ' Only';
}
