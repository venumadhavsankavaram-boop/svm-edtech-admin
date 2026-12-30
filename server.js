// SVM EdTech Admin — a separate service from any individual school's
// ERP. This is where YOU (the software vendor) log in to see every school
// you've onboarded: how many, which are still temporary/trial deployments
// vs. permanent, which are currently online, and what errors they've been
// reporting. It has its own database, its own login, and does not talk to
// any school's data beyond the heartbeat/error reports schools choose to
// send it (see the reporting client snippet in README.md).
//
// Auth follows the exact same tested pattern as the ERP's own session auth
// (httpOnly cookie, hashed session tokens, sliding expiry, bcrypt
// passwords, login rate-limiting) — copied deliberately rather than
// reinvented, since that pattern was already hardened and verified there.

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { sql, addColumnIfMissing, createIndexIfMissing, nextSeq } from './db.js';
import * as BL from './billing-logic.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// The SVM EdTech marketing site (a separate static site, its own domain) —
// where a prospective school requests a demo or asks a question — posts
// straight to /api/public/leads with zero login of any kind, the same shape
// of carve-out the school ERP template uses for its public admission-inquiry
// form. Small body-limit parser registered first so only this one path gets
// capped (a plain contact form never needs anywhere near 2mb); body-parser
// marks the body as already-parsed, so the main parser below skips it.
app.use('/api/public/leads', express.json({ limit: '20kb' }));
app.use(express.json({ limit: '2mb' }));

// Per-deployment value — set MARKETING_SITE_ORIGIN to the marketing site's
// live URL (e.g. https://svm-edtech.onrender.com). Left unset, this endpoint
// simply gets no CORS header — the marketing site's calls to it fail closed
// (safe default) until it's configured, rather than silently allowing the
// wrong (or no) origin.
// Comma-separated list is allowed, e.g. "https://svmedtech.com,https://www.svmedtech.com".
const MARKETING_SITE_ORIGINS = (process.env.MARKETING_SITE_ORIGIN || '').split(',').map(x => x.trim().replace(/\/$/, '')).filter(Boolean);
app.use((req, res, next) => {
  if (['/api/public/leads', '/api/public/schools', '/api/public/visit', '/api/public/visits'].includes(req.path) && MARKETING_SITE_ORIGINS.length) {
    const origin = req.headers.origin;
    if (origin && MARKETING_SITE_ORIGINS.includes(origin)) {
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Vary', 'Origin');
      res.header('Access-Control-Allow-Methods', (req.path === '/api/public/schools' || req.path === '/api/public/visits') ? 'GET, OPTIONS' : 'POST, OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Content-Type');
    }
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});


// ---------- Render API (deploy history & rollback) ----------
// Optional — only needed for the Deploys panel on a school's row. Create a
// key at Render → Account Settings → API Keys, and set it here as
// RENDER_API_KEY. This is called only to read/trigger deploys for a
// school's own web service; it never has any path to that school's
// database, which lives entirely in Neon and is untouched by this.
const RENDER_API_KEY = process.env.RENDER_API_KEY;
const RENDER_API_BASE = 'https://api.render.com/v1';
async function renderApi(path, opts = {}) {
  if (!RENDER_API_KEY) {
    const err = new Error('RENDER_API_KEY is not set on this dashboard yet — add it under Environment on this service, then redeploy.');
    err.code = 'RENDER_NOT_CONFIGURED';
    throw err;
  }
  const res = await fetch(RENDER_API_BASE + path, {
    ...opts,
    headers: {
      Authorization: `Bearer ${RENDER_API_KEY}`,
      Accept: 'application/json',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || `Render API error (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- Each school's own ERP (public enquiries, read-only) ----------
// A visitor's admission/contact enquiry on a school's public website is
// stored in THAT SCHOOL'S OWN database (admission_inquiries), never here —
// this dashboard has no database of its own for it. This calls that
// school's ERP directly, authenticated with that school's own api_key (the
// same shared secret already used for reporting and Support Login), so
// enquiries are read live and can never drift out of sync with the school's
// own records.
async function schoolErpApi(school, apiPath) {
  if (!school.erp_url) {
    const err = new Error('This school has no ERP URL on file yet — add one from Edit School.');
    err.code = 'ERP_NOT_CONFIGURED';
    throw err;
  }
  const base = String(school.erp_url).replace(/\/+$/, '');
  const res = await fetch(base + apiPath, {
    headers: { 'X-Vendor-Api-Key': school.api_key, Accept: 'application/json' },
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const err = new Error((data && data.error) || `That school's ERP returned an error (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const BACKUP_RETENTION_PER_SCHOOL = 14;

// Takes one snapshot of one school's data via that school's own
// /api/vendor/backup-snapshot (the same read-only counterpart to the
// hard-wipe backup), records the outcome in vendor_backups either way —
// success with the data, or failure with just the error message so a
// silently-failing school is still visible — and trims that school's rows
// back down to the most recent BACKUP_RETENTION_PER_SCHOOL. Used by both
// the daily cron route and the "Back Up Now" button, so they can never
// drift out of sync with each other.
async function runBackupForSchool(school) {
  const id = 'bkp_' + crypto.randomBytes(8).toString('hex');
  let data;
  try {
    data = await schoolErpApi(school, '/api/vendor/backup-snapshot');
  } catch (err) {
    const errMsg = err.message || "Could not reach that school's ERP.";
    await sql`INSERT INTO vendor_backups (id, school_id, ok, error) VALUES (${id}, ${school.id}, false, ${errMsg})`;
    return { ok: false, error: errMsg };
  }
  if (!data || !data.ok || !data.backup) {
    const errMsg = (data && data.error) || "That school's ERP didn't return a usable backup.";
    await sql`INSERT INTO vendor_backups (id, school_id, ok, error) VALUES (${id}, ${school.id}, false, ${errMsg})`;
    return { ok: false, error: errMsg };
  }
  const backupJson = JSON.stringify(data.backup);
  const sizeBytes = Buffer.byteLength(backupJson, 'utf8');
  await sql`
    INSERT INTO vendor_backups (id, school_id, ok, counts, size_bytes, backup_data)
    VALUES (${id}, ${school.id}, true, ${JSON.stringify(data.counts || {})}::jsonb, ${sizeBytes}, ${backupJson}::jsonb)
  `;
  await sql`
    DELETE FROM vendor_backups
    WHERE school_id = ${school.id}
      AND id NOT IN (
        SELECT id FROM (
          SELECT id FROM vendor_backups WHERE school_id = ${school.id}
          ORDER BY created_at DESC LIMIT ${BACKUP_RETENTION_PER_SCHOOL}
        ) keep_recent
      )
  `;
  return { ok: true, id, counts: data.counts, sizeBytes };
}

// ---------- Schema ----------
async function ensureSchema() {
  await sql`CREATE TABLE IF NOT EXISTS vendor_seq (name VARCHAR(40) PRIMARY KEY, n BIGINT NOT NULL DEFAULT 0)`;
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_admins (
      id VARCHAR(191) PRIMARY KEY,
      name TEXT,
      username VARCHAR(191) UNIQUE NOT NULL,
      password TEXT NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_sessions (
      id VARCHAR(191) PRIMARY KEY,
      admin_id VARCHAR(191),
      name TEXT,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      last_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      expires_at DATETIME(3) NOT NULL
    )
  `;
  await createIndexIfMissing('idx_vendor_sessions_expires_at', 'vendor_sessions', 'expires_at');
  await sql`
    CREATE TABLE IF NOT EXISTS schools (
      id VARCHAR(191) PRIMARY KEY,
      name TEXT NOT NULL,
      erp_url TEXT,
      website_url TEXT,
      status VARCHAR(40) NOT NULL DEFAULT 'temporary',
      notes TEXT,
      api_key TEXT NOT NULL,
      onboarded_date DATE,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      last_heartbeat_at DATETIME(3),
      last_heartbeat_meta JSON,
      billing_plan TEXT,
      billing_amount DECIMAL(12,2),
      billing_cycle TEXT,
      contact_name TEXT,
      contact_email TEXT,
      contact_phone TEXT
    )
  `;
  // Columns added after the original CREATE TABLE above — IF NOT EXISTS
  // keeps this a safe no-op against a database that already has them.
  await addColumnIfMissing('schools', "billing_plan TEXT");
  await addColumnIfMissing('schools', "billing_amount DECIMAL(12,2)");
  await addColumnIfMissing('schools', "billing_cycle TEXT");
  await addColumnIfMissing('schools', "contact_name TEXT");
  await addColumnIfMissing('schools', "contact_email TEXT");
  await addColumnIfMissing('schools', "contact_phone TEXT");
  // The srv-... id of that school's Render web service — lets the dashboard
  // pull deploy history and trigger a rollback via Render's own API. Never
  // used to reach that school's database; deploys and data stay separate.
  await addColumnIfMissing('schools', "render_service_id VARCHAR(191)");
  // Groups a main-branch school with its sub-branches (additional physical
  // campuses) for organizing, billing and reporting in this dashboard only —
  // each branch is still its own fully separate ERP deployment + database,
  // created and onboarded individually like any school. Exactly two levels
  // deep: a school that already has sub-branches of its own can never itself
  // be set as someone else's sub-branch (enforced in the POST/PUT handlers
  // below, not just here).
  await addColumnIfMissing('schools', "parent_school_id VARCHAR(191)");
  await createIndexIfMissing('idx_schools_parent_school_id', 'schools', 'parent_school_id');
  // What this school is actually paying for — drives the Billing Plan /
  // Billing Amount auto-fill in the Add/Edit School modal, and therefore
  // what "Generate Invoices" bills them, since that reads billing_plan /
  // billing_amount directly. plan_type is one of PLAN_TYPES below (or
  // null if never set); plan_modules is always an array of PLAN_MODULE_KEYS
  // — for the two "all modules" plan types it's implied/informational
  // (every key), for 'erp_selected_modules' it's the actual pick.
  await addColumnIfMissing('schools', "plan_type TEXT");
  // What kind of institute this is: school, junior_college or degree_college. The ERP reports it with its heartbeat; typing it in
  // (Edit, or Onboard a new school) locks it so a heartbeat never overwrites what you chose.
  await addColumnIfMissing('schools', "kind VARCHAR(64) NOT NULL DEFAULT 'school'");
  await addColumnIfMissing('schools', "kind_locked BOOLEAN NOT NULL DEFAULT false");
  await addColumnIfMissing('schools', "plan_students INTEGER");
  // Active students as last reported by the school's own ERP (every heartbeat). students_auto = bill from that count.
  await addColumnIfMissing('schools', "reported_students INTEGER");
  await addColumnIfMissing('schools', "reported_students_at DATETIME(3)");
  await addColumnIfMissing('schools', "students_auto BOOLEAN NOT NULL DEFAULT true");
  await addColumnIfMissing('schools', "plan_modules JSON NOT NULL DEFAULT ('[]')");
  // Optional add-ons (e.g. Scouts & Guides): extra facilities not part of any plan; kept apart from plan_modules and never billed through it.
  await addColumnIfMissing('schools', "plan_addons JSON NOT NULL DEFAULT ('[]')");
  // A manual, vendor-triggered access cutoff for non-payment — never
  // automatic (see suspend/restore routes below). When true, that school's
  // own ERP (via vendor-reporting.js's heartbeat, which now round-trips
  // this flag) blocks every login except Admin, showing access_suspended_reason
  // if set. Nothing here ever touches that school's actual data.
  await addColumnIfMissing('schools', "access_suspended BOOLEAN NOT NULL DEFAULT false");
  await addColumnIfMissing('schools', "access_suspended_at DATETIME(3)");
  await addColumnIfMissing('schools', "access_suspended_reason TEXT");
  // "Show on website": opt-in only (default false) — a school appears on the
  // marketing site's scrolling strip only after it has agreed and been ticked.
  await addColumnIfMissing('schools', "show_on_website BOOLEAN NOT NULL DEFAULT false");
  await addColumnIfMissing('schools', "website_place TEXT");
  await sql`
    CREATE TABLE IF NOT EXISTS school_errors (
      id VARCHAR(191) PRIMARY KEY,
      school_id VARCHAR(191) NOT NULL,
      message TEXT,
      stack TEXT,
      meta JSON,
      occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
    )
  `;
  await createIndexIfMissing('idx_school_errors_school_id', 'school_errors', 'school_id, occurred_at');
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_invoices (
      id VARCHAR(191) PRIMARY KEY,
      school_id VARCHAR(191) NOT NULL,
      description TEXT,
      amount DECIMAL(12,2) NOT NULL,
      currency VARCHAR(64) NOT NULL DEFAULT 'INR',
      status VARCHAR(40) NOT NULL DEFAULT 'pending',
      due_date DATE,
      paid_at DATETIME(3),
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      notes TEXT,
      FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
    )
  `;
  await createIndexIfMissing('idx_vendor_invoices_school_id', 'vendor_invoices', 'school_id, created_at');
  // Sequential, human-readable invoice numbers (SVM-<year>-<0001>) — always
  // increasing, never reused even if an invoice is later deleted.
  await addColumnIfMissing('vendor_invoices', "invoice_number TEXT");
  await addColumnIfMissing('vendor_invoices', "billing_period TEXT");
  // 'manual' = you added it by hand; 'generated' = created by the "Generate
  // Invoices" action, one per school per billing_period.
  await addColumnIfMissing('vendor_invoices', "source VARCHAR(64) NOT NULL DEFAULT 'manual'");
  // GST is off by default (SVM EdTech isn't registered yet) but every
  // invoice keeps its own gst_rate/gst_amount at the time it was raised, so
  // switching GST on later never rewrites older invoices' totals.
  await addColumnIfMissing('vendor_invoices', "gst_applicable BOOLEAN NOT NULL DEFAULT false");
  await addColumnIfMissing('vendor_invoices', "gstin TEXT");
  await addColumnIfMissing('vendor_invoices', "gst_rate DECIMAL(5,2)");
  await addColumnIfMissing('vendor_invoices', "gst_amount DECIMAL(12,2) NOT NULL DEFAULT 0");
  await addColumnIfMissing('vendor_invoices', "total_amount DECIMAL(12,2)");
  // Backfill total_amount for any invoice created before this column existed
  // (GST wasn't a thing yet, so their total is simply their amount).
  await sql`UPDATE vendor_invoices SET total_amount = amount WHERE total_amount IS NULL`;
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_queries (
      id VARCHAR(191) PRIMARY KEY,
      school_id VARCHAR(191) NOT NULL,
      subject TEXT NOT NULL,
      message TEXT,
      priority VARCHAR(64) NOT NULL DEFAULT 'normal',
      status VARCHAR(40) NOT NULL DEFAULT 'open',
      source VARCHAR(64) NOT NULL DEFAULT 'manual',
      replies JSON NOT NULL DEFAULT ('[]'),
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      resolved_at DATETIME(3),
      FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
    )
  `;
  await createIndexIfMissing('idx_vendor_queries_school_id', 'vendor_queries', 'school_id, created_at');
  // 'support' (a school reporting a problem) vs 'customization' (a school
  // asking for a change) — same table, same status pipeline, just tagged so
  // the Support tab can filter one from the other.
  await addColumnIfMissing('vendor_queries', "type VARCHAR(64) NOT NULL DEFAULT 'support'");
  // Demo requests / general enquiries from the public SVM EdTech marketing
  // site (see /api/public/leads below) — deliberately a separate table from
  // vendor_queries: a query always belongs to an already-onboarded school
  // (school_id is NOT NULL there), while a lead is a prospective school that
  // doesn't exist in `schools` yet, so there's nothing to foreign-key to.
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_leads (
      id VARCHAR(191) PRIMARY KEY,
      school_name TEXT,
      contact_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      message TEXT,
      status VARCHAR(40) NOT NULL DEFAULT 'new',
      source VARCHAR(64) NOT NULL DEFAULT 'website',
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    )
  `;
  await createIndexIfMissing('idx_vendor_leads_status', 'vendor_leads', 'status, created_at');
  await addColumnIfMissing('vendor_leads', "kind TEXT");   // school / junior_college / degree_college
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_support_logins (
      id VARCHAR(191) PRIMARY KEY,
      school_id VARCHAR(191) NOT NULL,
      admin_id VARCHAR(191),
      admin_name TEXT,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      expires_at DATETIME(3) NOT NULL,
      FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
    )
  `;
  await createIndexIfMissing('idx_vendor_support_logins_school_id', 'vendor_support_logins', 'school_id, created_at');
  // Every rollback triggered from here — which deploy, whose commit, who
  // pulled the trigger — kept for the same accountability reason as
  // vendor_support_logins above. This never touches the school's own
  // database; it's a record of a Render API call, nothing more.
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_deploy_actions (
      id VARCHAR(191) PRIMARY KEY,
      school_id VARCHAR(191) NOT NULL,
      action TEXT NOT NULL,
      target_commit TEXT,
      target_message TEXT,
      admin_id VARCHAR(191),
      admin_name TEXT,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
    )
  `;
  await createIndexIfMissing('idx_vendor_deploy_actions_school_id', 'vendor_deploy_actions', 'school_id, created_at');
  // Every "Reset School Data" hard wipe — see POST /api/schools/:id/wipe-data
  // below. This dashboard never stores the wiped data itself (only that
  // school's own ERP has it, and only until the moment it's deleted), so
  // this table is the one durable record that a wipe happened, when, by
  // which of your logins, and how many rows of each kind it removed —
  // deliberately no PII, just counts.
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_wipe_actions (
      id VARCHAR(191) PRIMARY KEY,
      school_id VARCHAR(191) NOT NULL,
      admin_id VARCHAR(191),
      admin_name TEXT,
      counts JSON NOT NULL DEFAULT ('{}'),
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
    )
  `;
  await createIndexIfMissing('idx_vendor_wipe_actions_school_id', 'vendor_wipe_actions', 'school_id, created_at');
  // A daily snapshot of every school's data (same content a hard-wipe backs
  // up — see WIPE_TABLES in that school's own server.js), taken by an
  // external Render Cron Job hitting POST /api/cron/run-backups below, plus
  // whatever a vendor admin triggers by hand with "Back Up Now". Rows for
  // failed attempts are kept too (ok=false, error set, backup_data null) so
  // a run that silently failed is still visible in the Backups list instead
  // of just not appearing. Trimmed to the most recent BACKUP_RETENTION_PER_SCHOOL
  // rows per school right after every successful run, so this table's size
  // stays bounded instead of growing forever.
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_backups (
      id VARCHAR(191) PRIMARY KEY,
      school_id VARCHAR(191) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      ok BOOLEAN NOT NULL DEFAULT true,
      error TEXT,
      counts JSON NOT NULL DEFAULT ('{}'),
      size_bytes INTEGER NOT NULL DEFAULT 0,
      backup_data JSON,
      FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
    )
  `;
  await createIndexIfMissing('idx_vendor_backups_school_id', 'vendor_backups', 'school_id, created_at');
  // SVM EdTech's own running costs (hosting, domains, tools, etc.) — kept
  // here so the Accounting tab can show a real net cash position, not just
  // what schools owe you.
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_expenses (
      id VARCHAR(191) PRIMARY KEY,
      description TEXT NOT NULL,
      category TEXT,
      amount DECIMAL(12,2) NOT NULL,
      currency VARCHAR(64) NOT NULL DEFAULT 'INR',
      expense_date DATE NOT NULL DEFAULT (CURRENT_DATE),
      notes TEXT,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    )
  `;
  await createIndexIfMissing('idx_vendor_expenses_date', 'vendor_expenses', 'expense_date');
  // SVM EdTech's own public-facing business contact details — a single row,
  // edited from Account → Business Contact. This is the source of truth
  // Venu updates; the public marketing site is a separate static page and
  // has to be told about changes separately, it doesn't read this live.
  // Marketing-site visitor counter: one row per day, nothing about the visitor is stored.
  await sql`
    CREATE TABLE IF NOT EXISTS site_visits (day VARCHAR(20) PRIMARY KEY, n BIGINT NOT NULL DEFAULT 0)
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_settings (
      id VARCHAR(191) PRIMARY KEY,
      contact_email TEXT,
      contact_phone TEXT,
      contact_whatsapp TEXT,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    )
  `;
  // Default Billing Amount the Add/Edit School modal fills in when a school
  // is put on one of the two "all modules" plans (see PLAN_TYPES below).
  // 'erp_selected_modules' has no default here — a custom module mix is
  // priced by hand each time, same as before this feature existed.
  await addColumnIfMissing('vendor_settings', "default_price_erp_all_modules DECIMAL(12,2)");
  await addColumnIfMissing('vendor_settings', "default_price_erp_all_modules_website DECIMAL(12,2)");
  // Printed on every invoice: who is billing, and how to pay.
  await addColumnIfMissing('vendor_settings', "company_name TEXT");
  await addColumnIfMissing('vendor_settings', "company_address TEXT");
  await addColumnIfMissing('vendor_settings', "payment_details TEXT");
  // ----- Billing suite: price list, quotations, line-item invoices, payments + receipts -----
  await addColumnIfMissing('vendor_settings', "billing_config JSON");
  await addColumnIfMissing('schools', "plan_valid_until DATE");
  await addColumnIfMissing('schools', "billing_address TEXT");
  await addColumnIfMissing('schools', "school_gstin TEXT");
  // What a school agreed beyond its plan (3-year lock and locked rates, website, domain, bus count): yearly renewal bills follow it.
  await addColumnIfMissing('schools', "billing_extras JSON");
  await addColumnIfMissing('vendor_invoices', "`lines` JSON");
  await addColumnIfMissing('vendor_invoices', "subtotal DECIMAL(12,2)");
  await addColumnIfMissing('vendor_invoices', "discount DECIMAL(12,2) NOT NULL DEFAULT 0");
  await addColumnIfMissing('vendor_invoices', "paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0");
  await addColumnIfMissing('vendor_invoices', "term_start DATE");
  await addColumnIfMissing('vendor_invoices', "term_end DATE");
  await addColumnIfMissing('vendor_invoices', "quote_id VARCHAR(191)");
  await sql`UPDATE vendor_invoices SET subtotal = amount WHERE subtotal IS NULL`;

  await sql`
    CREATE TABLE IF NOT EXISTS vendor_quotes (
      id VARCHAR(191) PRIMARY KEY,
      quote_number TEXT,
      school_id VARCHAR(191),
      party_name TEXT, party_contact TEXT, party_phone TEXT, party_email TEXT, party_address TEXT,
      plan_type TEXT, plan_modules JSON,
      \`lines\` JSON, subtotal DECIMAL(12,2) NOT NULL DEFAULT 0, discount DECIMAL(12,2) NOT NULL DEFAULT 0,
      gst_applicable BOOLEAN NOT NULL DEFAULT false, gst_rate DECIMAL(5,2), gst_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      total_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      status VARCHAR(40) NOT NULL DEFAULT 'draft', valid_until DATE, notes TEXT, converted_invoice_id VARCHAR(191),
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE SET NULL
    )
  `;
  // Quotation: the agreed terms, and how the agreement was given to the school and signed.
  await addColumnIfMissing('vendor_quotes', "terms JSON");
  await addColumnIfMissing('vendor_quotes', "agreement_method VARCHAR(20)");
  await addColumnIfMissing('vendor_quotes', "agreement_version TEXT");
  await addColumnIfMissing('vendor_quotes', "agreement_given_at DATETIME(3)");
  await addColumnIfMissing('vendor_quotes', "signed_at DATE");
  await addColumnIfMissing('vendor_quotes', "signed_by TEXT");
  await addColumnIfMissing('vendor_quotes', "signed_file_name TEXT");
  await sql`CREATE TABLE IF NOT EXISTS vendor_quote_files (quote_id VARCHAR(191) PRIMARY KEY, mime VARCHAR(60), data LONGTEXT)`;
  await sql`
    CREATE TABLE IF NOT EXISTS vendor_payments (
      id VARCHAR(191) PRIMARY KEY,
      receipt_number TEXT,
      invoice_id VARCHAR(191) NOT NULL,
      school_id VARCHAR(191),
      amount DECIMAL(12,2) NOT NULL,
      paid_on DATE NOT NULL,
      mode VARCHAR(64) NOT NULL DEFAULT 'other',
      reference TEXT, notes TEXT,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      FOREIGN KEY (invoice_id) REFERENCES vendor_invoices(id) ON DELETE CASCADE
    )
  `;
  await createIndexIfMissing('idx_vendor_payments_invoice', 'vendor_payments', 'invoice_id');
  // Invoices marked paid before receipts existed get one payment each, so every rupee has a receipt.
  // Invoices made before numbering existed get the next numbers (oldest first) so every bill has a unique number.
  const unnumbered = await sql`SELECT id, created_at FROM vendor_invoices WHERE invoice_number IS NULL ORDER BY created_at`;
  for (const r of unnumbered) {
    const n = Number(([{ n: await nextSeq('invoice') }])[0].n);
    await sql`UPDATE vendor_invoices SET invoice_number = ${'SVM-' + new Date(r.created_at).getFullYear() + '-' + String(n).padStart(4, '0')} WHERE id = ${r.id}`;
  }
  const legacyPaid = await sql`
    SELECT i.id, i.school_id, COALESCE(i.total_amount, i.amount) AS total, i.paid_at FROM vendor_invoices i
    WHERE i.status = 'paid' AND NOT EXISTS (SELECT 1 FROM vendor_payments p WHERE p.invoice_id = i.id)`;
  for (const r of legacyPaid) {
    const n = Number(([{ n: await nextSeq('receipt') }])[0].n);
    const when = r.paid_at ? new Date(r.paid_at) : new Date();
    await sql`INSERT INTO vendor_payments (id, receipt_number, invoice_id, school_id, amount, paid_on, mode, notes)
      VALUES (${'pay_' + crypto.randomBytes(8).toString('hex')}, ${'SVR-' + when.getFullYear() + '-' + String(n).padStart(4, '0')}, ${r.id}, ${r.school_id}, ${r.total}, ${when.toISOString().slice(0, 10)}, 'other', 'Recorded from the earlier "Mark Paid"')`;
    await sql`UPDATE vendor_invoices SET paid_amount = ${r.total} WHERE id = ${r.id}`;
  }
}

// A school's plan — what it's actually entitled to — as distinct from its
// billing_plan (free text) / billing_amount (the actual price charged).
// Picking one of these in the UI auto-fills billing_plan/billing_amount as
// a starting point (see PUT/POST /api/schools below have no server-side
// auto-fill — that happens client-side so the vendor sees it before saving
// and can still hand-edit it for a custom deal).
const INSTITUTE_KINDS = ['school', 'junior_college', 'degree_college'];
const cleanKind = v => (INSTITUTE_KINDS.includes(String(v || '')) ? String(v) : null);
const PLAN_TYPES = BL.PLAN_TYPES; // 3 legacy types + the 5 per-student plans (starter, basic, core, complete, complete_website)
const PLAN_MODULE_KEYS = ['fees', 'attendance', 'exams', 'accounting', 'staff_basic', 'staff_payroll', 'inventory', 'hostel', 'transport', 'library', 'timetable_homework', 'communications', 'transport_library'];
await ensureSchema();

async function seedDefaultAdminIfEmpty() {
  const rows = await sql`SELECT id FROM vendor_admins LIMIT 1`;
  if (rows.length) return;
  const rawPassword = crypto.randomBytes(9).toString('base64url');
  const hash = await bcrypt.hash(rawPassword, 10);
  await sql`
    INSERT INTO vendor_admins (id, name, username, password)
    VALUES ('va_admin', 'Vendor Admin', 'admin', ${hash})
  `;
  console.log('============================================================');
  console.log('First run: created the default vendor admin account.');
  console.log('  Username: admin');
  console.log(`  Password: ${rawPassword}`);
  console.log('Sign in with this once, then add your own account or change');
  console.log('this password. Printed only this one time — it is not stored');
  console.log('anywhere in plaintext and will not be shown again.');
  console.log('============================================================');
}
await seedDefaultAdminIfEmpty();

// ---------- Session auth (same pattern as the ERP) ----------
function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  header.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  });
  return cookies;
}
function hashSessionToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}
function isHttpsRequest(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

const SESSION_IDLE_MS = 30 * 60 * 1000;
const SESSION_ABSOLUTE_MAX_MS = 12 * 60 * 60 * 1000;

async function createSession(req, res, admin) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_IDLE_MS);
  await sql`
    INSERT INTO vendor_sessions (id, admin_id, name, expires_at)
    VALUES (${hashSessionToken(token)}, ${admin.id}, ${admin.name}, ${expiresAt.toISOString()})
  `;
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `vsid=${token}; HttpOnly${secureFlag}; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_ABSOLUTE_MAX_MS / 1000)}`);
}
async function destroySession(req, res) {
  const cookies = parseCookies(req);
  if (cookies.vsid) {
    await sql`DELETE FROM vendor_sessions WHERE id = ${hashSessionToken(cookies.vsid)}`.catch(() => {});
  }
  res.setHeader('Set-Cookie', 'vsid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}

// Routes that stay open with no vendor login at all: logging in/out, and the
// two ingestion endpoints a SCHOOL's own server calls (those authenticate
// with that school's own api_key, checked inside the handler — a
// fundamentally different, narrower credential than a vendor session, and
// one school's key can never see or touch another school's data).
const PUBLIC_API_ROUTES = [
  { path: '/api/login', methods: ['POST'] },
  { path: '/api/logout', methods: ['POST'] },
  { path: '/api/ingest/heartbeat', methods: ['POST'] },
  { path: '/api/ingest/error', methods: ['POST'] },
  { path: '/api/ingest/query', methods: ['POST'] },
  { path: '/api/ingest/demo-lead', methods: ['POST'] },
  // The marketing site's demo-request/enquiry form — CORS-scoped above to
  // MARKETING_SITE_ORIGIN, not authenticated by anything else (there's no
  // school or vendor session to check; anyone can ask about the product).
  { path: '/api/public/leads', methods: ['POST'] },
  // The marketing site's scrolling "Schools on SVM EdTech" strip: names only,
  // and only schools whose "Show on website" tick is on. CORS-scoped like leads.
  { path: '/api/public/schools', methods: ['GET'] },
  // Visitor counter for the marketing site (count once, read total). Same CORS scope as leads.
  { path: '/api/public/visit', methods: ['POST'] },
  { path: '/api/public/visits', methods: ['GET'] },
  // Hit once a day by an external Render Cron Job, not a logged-in vendor
  // admin — authenticated by its own CRON_SECRET header instead of a
  // session cookie (see the route itself, far below).
  { path: '/api/cron/run-backups', methods: ['POST'] },
];
function isPublicApiRoute(req) {
  return PUBLIC_API_ROUTES.some(r => r.path === req.path && r.methods.includes(req.method));
}

// GET /api/health  (no sign-in, reveals nothing private): 200 when the server and database answer within 8 seconds, 503 otherwise.
// Point an uptime monitor (e.g. UptimeRobot) at it so you hear about a stuck dashboard before anyone else does.
app.get('/api/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let timer;
  try {
    const t0 = Date.now();
    await Promise.race([sql`SELECT 1 AS ok`, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 8000); })]);
    return res.status(200).json({ ok: true, db: true, ms: Date.now() - t0 });
  } catch (e) { return res.status(503).json({ ok: false, db: false }); }
  finally { clearTimeout(timer); }
});

app.use(async (req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (req.method === 'OPTIONS' || isPublicApiRoute(req)) return next();
  try {
    const token = parseCookies(req).vsid;
    if (!token) return res.status(401).json({ error: 'Not logged in.' });
    const idHash = hashSessionToken(token);
    const rows = await sql`SELECT * FROM vendor_sessions WHERE id = ${idHash}`;
    if (!rows.length) return res.status(401).json({ error: 'Session expired. Please log in again.' });
    const session = rows[0];
    const now = Date.now();
    const createdAt = new Date(session.created_at).getTime();
    if (new Date(session.expires_at).getTime() < now || now - createdAt > SESSION_ABSOLUTE_MAX_MS) {
      await sql`DELETE FROM vendor_sessions WHERE id = ${idHash}`.catch(() => {});
      return res.status(401).json({ error: 'Session expired. Please log in again.' });
    }
    const newExpires = new Date(Math.min(now + SESSION_IDLE_MS, createdAt + SESSION_ABSOLUTE_MAX_MS));
    sql`UPDATE vendor_sessions SET expires_at = ${newExpires.toISOString()}, last_seen_at = NOW(3) WHERE id = ${idHash}`.catch(() => {});
    req.authAdmin = { id: session.admin_id, name: session.name };
    next();
  } catch (err) {
    console.error('auth check error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Login rate limiting (same pattern as the ERP) ----------
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginAttempts = new Map();
function loginRateKey(req, username) {
  const fwd = req.headers['x-forwarded-for'];
  const ip = (fwd ? String(fwd).split(',')[0].trim() : '') || req.socket.remoteAddress || 'unknown';
  return ip + '|' + String(username || '').toLowerCase();
}
function checkLoginRateLimit(key) {
  const rec = loginAttempts.get(key);
  if (!rec) return null;
  if (rec.blockedUntil && Date.now() < rec.blockedUntil) {
    return Math.ceil((rec.blockedUntil - Date.NOW(3)) / 1000);
  }
  if (rec.blockedUntil && Date.now() >= rec.blockedUntil) loginAttempts.delete(key);
  return null;
}
function recordLoginFailure(key) {
  const now = Date.now();
  let rec = loginAttempts.get(key);
  if (!rec || now - rec.firstAttempt > LOGIN_WINDOW_MS) rec = { count: 0, firstAttempt: now, blockedUntil: null };
  rec.count++;
  if (rec.count >= LOGIN_MAX_ATTEMPTS) rec.blockedUntil = now + LOGIN_WINDOW_MS;
  loginAttempts.set(key, rec);
}
function recordLoginSuccess(key) { loginAttempts.delete(key); }
setInterval(() => {
  const now = Date.now();
  for (const [key, rec] of loginAttempts) {
    if ((!rec.blockedUntil || now > rec.blockedUntil) && now - rec.firstAttempt > LOGIN_WINDOW_MS) loginAttempts.delete(key);
  }
}, 10 * 60 * 1000).unref();

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: 'Username and password are required.' });
    const rateKey = loginRateKey(req, username);
    const blockedForSeconds = checkLoginRateLimit(rateKey);
    if (blockedForSeconds) {
      const mins = Math.ceil(blockedForSeconds / 60);
      return res.status(429).json({ error: `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` });
    }
    const rows = await sql`SELECT * FROM vendor_admins WHERE LOWER(username) = LOWER(${String(username)})`;
    if (!rows.length) { recordLoginFailure(rateKey); return res.status(401).json({ error: 'Invalid username or password.' }); }
    const admin = rows[0];
    const ok = await bcrypt.compare(String(password), admin.password || '');
    if (!ok) { recordLoginFailure(rateKey); return res.status(401).json({ error: 'Invalid username or password.' }); }
    recordLoginSuccess(rateKey);
    await createSession(req, res, admin);
    return res.status(200).json({ id: admin.id, name: admin.name, username: admin.username });
  } catch (err) {
    console.error('login error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/logout', async (req, res) => {
  try {
    await destroySession(req, res);
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('logout error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.get('/api/me', async (req, res) => {
  if (!req.authAdmin) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const rows = await sql`SELECT id, name, username FROM vendor_admins WHERE id = ${req.authAdmin.id}`;
    if (!rows.length) return res.status(401).json({ error: 'Not logged in.' });
    return res.status(200).json(rows[0]);
  } catch (err) {
    console.error('me error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Update the signed-in admin's own display name / username.
app.put('/api/account/profile', async (req, res) => {
  if (!req.authAdmin) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const { name, username } = req.body || {};
    if (!username || !String(username).trim()) return res.status(400).json({ error: 'Username is required.' });
    const cleanUsername = String(username).trim();
    const clash = await sql`
      SELECT id FROM vendor_admins WHERE LOWER(username) = LOWER(${cleanUsername}) AND id != ${req.authAdmin.id}
    `;
    if (clash.length) return res.status(409).json({ error: 'That username is already taken.' });
    await sql`
      UPDATE vendor_admins SET name = ${name != null ? String(name).trim() : null}, username = ${cleanUsername}
      WHERE id = ${req.authAdmin.id}
    `;
    // Keep the active session's display name in sync so it shows up immediately.
    const cookies = parseCookies(req);
    if (cookies.vsid) {
      await sql`UPDATE vendor_sessions SET name = ${name != null ? String(name).trim() : null} WHERE id = ${hashSessionToken(cookies.vsid)}`.catch(() => {});
    }
    const rows = await sql`SELECT id, name, username FROM vendor_admins WHERE id = ${req.authAdmin.id}`;
    return res.status(200).json(rows[0]);
  } catch (err) {
    console.error('update profile error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Change the signed-in admin's own password. Requires the current password,
// same as any self-service "change my password" screen should (see the
// comment near the ERP's own login route for why this differs from an
// admin resetting someone else's password outright).
app.post('/api/account/change-password', async (req, res) => {
  if (!req.authAdmin) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Current and new password are required.' });
    if (String(newPassword).length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
    const rows = await sql`SELECT * FROM vendor_admins WHERE id = ${req.authAdmin.id}`;
    if (!rows.length) return res.status(401).json({ error: 'Not logged in.' });
    const admin = rows[0];
    const ok = await bcrypt.compare(String(currentPassword), admin.password || '');
    if (!ok) return res.status(401).json({ error: 'Current password is incorrect.' });
    const hash = await bcrypt.hash(String(newPassword), 10);
    await sql`UPDATE vendor_admins SET password = ${hash} WHERE id = ${req.authAdmin.id}`;
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('change password error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Business contact settings (Account → Business Contact) ----------
// A single row, id 'default'. This is what SVM EdTech shows as its own
// email/phone/WhatsApp — separate from any school's own contact details.
function shapeSettings(row) {
  return {
    contactEmail: row ? row.contact_email : null,
    contactPhone: row ? row.contact_phone : null,
    contactWhatsapp: row ? row.contact_whatsapp : null,
    defaultPriceErpAllModules: row && row.default_price_erp_all_modules != null ? Number(row.default_price_erp_all_modules) : null,
    defaultPriceErpAllModulesWebsite: row && row.default_price_erp_all_modules_website != null ? Number(row.default_price_erp_all_modules_website) : null,
    companyName: row ? row.company_name : null,
    companyAddress: row ? row.company_address : null,
    paymentDetails: row ? row.payment_details : null,
    billingConfig: BL.cleanBillingConfig({}, row && row.billing_config),
    updatedAt: row ? row.updated_at : null,
  };
}

app.get('/api/settings', async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM vendor_settings WHERE id = 'default'`;
    return res.status(200).json(shapeSettings(rows[0]));
  } catch (err) {
    console.error('get settings error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.put('/api/settings', async (req, res) => {
  try {
    const { contactEmail, contactPhone, contactWhatsapp, defaultPriceErpAllModules, defaultPriceErpAllModulesWebsite, companyName, companyAddress, paymentDetails, billingConfig } = req.body || {};
    const curRow = (await sql`SELECT billing_config FROM vendor_settings WHERE id = 'default'`)[0];
    const cleanedCfg = JSON.stringify(BL.cleanBillingConfig(billingConfig || {}, curRow && curRow.billing_config));
    const priceAll = defaultPriceErpAllModules != null && defaultPriceErpAllModules !== '' ? Number(defaultPriceErpAllModules) : null;
    const priceAllWebsite = defaultPriceErpAllModulesWebsite != null && defaultPriceErpAllModulesWebsite !== '' ? Number(defaultPriceErpAllModulesWebsite) : null;
    await sql`
      INSERT INTO vendor_settings (id, contact_email, contact_phone, contact_whatsapp, default_price_erp_all_modules, default_price_erp_all_modules_website, company_name, company_address, payment_details, billing_config, updated_at)
      VALUES ('default', ${contactEmail || null}, ${contactPhone || null}, ${contactWhatsapp || null}, ${priceAll}, ${priceAllWebsite}, ${companyName || null}, ${companyAddress || null}, ${paymentDetails || null}, ${cleanedCfg}::jsonb, NOW(3))
      ON DUPLICATE KEY UPDATE
        contact_email = ${contactEmail || null},
        contact_phone = ${contactPhone || null},
        contact_whatsapp = ${contactWhatsapp || null},
        default_price_erp_all_modules = ${priceAll},
        default_price_erp_all_modules_website = ${priceAllWebsite},
        company_name = ${companyName || null},
        company_address = ${companyAddress || null},
        payment_details = ${paymentDetails || null},
        billing_config = ${cleanedCfg},
        updated_at = NOW(3)
    `;
    const rows = await sql`SELECT * FROM vendor_settings WHERE id = 'default'`;
    return res.status(200).json(shapeSettings(rows[0]));
  } catch (err) {
    console.error('update settings error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Schools registry ----------
const ONLINE_WINDOW_MS = 10 * 60 * 1000; // heartbeat within this window = "online"
const IDLE_WINDOW_MS = 60 * 60 * 1000;   // within this window (but past online) = "idle"

function heartbeatStatus(lastHeartbeatAt) {
  if (!lastHeartbeatAt) return 'never';
  const age = Date.now() - new Date(lastHeartbeatAt).getTime();
  if (age <= ONLINE_WINDOW_MS) return 'online';
  if (age <= IDLE_WINDOW_MS) return 'idle';
  return 'offline';
}

function shapeSchool(row, errorCount24h) {
  return {
    id: row.id,
    name: row.name,
    erpUrl: row.erp_url,
    websiteUrl: row.website_url,
    status: row.status,
    notes: row.notes,
    apiKey: row.api_key,
    onboardedDate: row.onboarded_date,
    createdAt: row.created_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    lastHeartbeatMeta: row.last_heartbeat_meta,
    health: heartbeatStatus(row.last_heartbeat_at),
    errorCount24h: errorCount24h || 0,
    billingPlan: row.billing_plan,
    billingAmount: row.billing_amount != null ? Number(row.billing_amount) : null,
    billingCycle: row.billing_cycle,
    contactName: row.contact_name,
    contactEmail: row.contact_email,
    contactPhone: row.contact_phone,
    renderServiceId: row.render_service_id,
    parentSchoolId: row.parent_school_id,
    kind: row.kind || 'school',
    kindLocked: !!row.kind_locked,
    planType: row.plan_type,
    planStudents: row.plan_students != null ? Number(row.plan_students) : null,
    reportedStudents: row.reported_students != null ? Number(row.reported_students) : null,
    reportedStudentsAt: row.reported_students_at || null,
    studentsAuto: row.students_auto !== false,
    billingStudents: effectiveStudents(row),
    planModules: row.plan_modules || [],
    planAddons: cleanAddons(row.plan_addons),
    billingExtras: BL.cleanExtras(row.billing_extras),
    planValidUntil: row.plan_valid_until ? String(row.plan_valid_until instanceof Date ? row.plan_valid_until.toISOString() : row.plan_valid_until).slice(0, 10) : null,
    billingAddress: row.billing_address || null,
    schoolGstin: row.school_gstin || null,
    accessSuspended: !!row.access_suspended,
    accessSuspendedAt: row.access_suspended_at,
    accessSuspendedReason: row.access_suspended_reason,
    showOnWebsite: !!row.show_on_website,
    websitePlace: row.website_place,
  };
}

// The student count a school is billed on: the ERP's own active count when "automatic" is on and it has reported,
// otherwise the number typed in by hand.
function effectiveStudents(row) {
  if (!row) return null;
  if (row.students_auto !== false && row.reported_students != null) return Number(row.reported_students);
  return row.plan_students != null ? Number(row.plan_students) : null;
}
function cleanStudents(v) { const n = parseInt(v, 10); return v === '' || v == null || isNaN(n) || n < 1 ? null : Math.min(n, 100000); }

// Shared by POST /api/schools and PUT /api/schools/:id. Returns { planType,
// planModules } (both normalized/validated) or throws a 400-worthy message.
// Optional add-ons a school can have on top of its plan. Unknown names are dropped.
const PLAN_ADDON_KEYS = ['scouts', 'followup', 'biometric', 'bustrack', 'appraisal', 'retention', 'spoken', 'helperapp', 'learnsupport'];
function cleanAddons(v) { return Array.isArray(v) ? PLAN_ADDON_KEYS.filter(k => v.includes(k)) : []; }
// When a school takes the 3-year lock, freeze today's rates for its plan and add-ons and stamp when the lock ends.
// A lock already stored is kept as it is (it never moves forward by itself), unless the lock is switched off.
async function finalizeExtras(input, prev, planType, addons, startDay) {
  const ex = BL.cleanExtras(input);
  const old = BL.cleanExtras(prev);
  if (!ex.lock3) return ex;
  if (old.lock3 && old.lockUntil && old.lockedRates) { ex.lockUntil = old.lockUntil; ex.lockedRates = old.lockedRates; }
  // add-ons or plan added later join the frozen set at the rate then in force
  const { cfg } = await getBillingSettings();
  if (!ex.lockUntil) {
    const d = new Date((startDay && /^\d{4}-\d{2}-\d{2}/.test(String(startDay)) ? String(startDay).slice(0, 10) : istToday()) + 'T00:00:00Z');
    d.setUTCFullYear(d.getUTCFullYear() + 3); d.setUTCDate(d.getUTCDate() - 1);
    ex.lockUntil = d.toISOString().slice(0, 10);
  }
  // a locked school keeps its domain price too: fix today's list price when none was typed
  if (ex.domain.mode === 'separate' && !(ex.domain.amount > 0)) ex.domain.amount = (cfg.domain || {}).rate > 0 ? cfg.domain.rate : null;
  const snap = BL.lockSnapshot(planType, addons, cfg);
  const have = ex.lockedRates || { tiers: {}, addons: {} };
  ex.lockedRates = { tiers: Object.assign({}, snap.tiers, have.tiers), addons: Object.assign({}, snap.addons, have.addons) };
  if (planType && have.tiers && !have.tiers[planType] && snap.tiers[planType]) ex.lockedRates.tiers[planType] = snap.tiers[planType];
  return ex;
}
function normalizePlanFields(planType, planModules) {
  const finalPlanType = planType || null;
  if (finalPlanType && !PLAN_TYPES.includes(finalPlanType)) {
    throw new Error('Unrecognized plan type.');
  }
  let finalModules = Array.isArray(planModules) ? planModules.filter(m => PLAN_MODULE_KEYS.includes(m)) : [];
  // "All modules" plans always carry every module key, whatever was sent —
  // there's nothing to individually pick for those two plan types.
  if (finalPlanType === 'erp_all_modules' || finalPlanType === 'erp_all_modules_website') {
    finalModules = [...PLAN_MODULE_KEYS];
  }
  if (finalPlanType && BL.isTier(finalPlanType)) finalModules = [...BL.TIER_MODULES[finalPlanType]];
  return { planType: finalPlanType, planModules: finalModules };
}

// Shared by POST /api/schools and PUT /api/schools/:id. Returns an error
// string if parentSchoolId isn't a valid choice, otherwise null.
// - the parent must exist
// - a school can't be its own parent
// - exactly two levels deep: the parent can't itself be a sub-branch, and a
//   school that already has sub-branches of its own can't become one
async function validateParentSchoolId(parentSchoolId, selfId) {
  if (!parentSchoolId) return null;
  if (selfId && parentSchoolId === selfId) return "A school can't be its own main branch.";
  const parentRows = await sql`SELECT id, parent_school_id FROM schools WHERE id = ${parentSchoolId}`;
  if (!parentRows.length) return 'Parent school not found.';
  if (parentRows[0].parent_school_id) return "That school is itself a sub-branch — pick its main branch instead.";
  if (selfId) {
    const childRows = await sql`SELECT id FROM schools WHERE parent_school_id = ${selfId} LIMIT 1`;
    if (childRows.length) return "This school already has its own sub-branches, so it can't be made a sub-branch itself.";
  }
  return null;
}

app.get('/api/schools', async (req, res) => {
  try {
    const schools = await sql`SELECT * FROM schools ORDER BY created_at DESC`;
    const errorCounts = await sql`
      SELECT school_id, COUNT(*)::int AS cnt FROM school_errors
      WHERE occurred_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR
      GROUP BY school_id
    `;
    const countMap = Object.fromEntries(errorCounts.map(r => [r.school_id, r.cnt]));
    return res.status(200).json(schools.map(s => shapeSchool(s, countMap[s.id])));
  } catch (err) {
    console.error('list schools error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/schools', async (req, res) => {
  try {
    const {
      name, erpUrl, websiteUrl, status, notes, onboardedDate,
      billingPlan, billingAmount, billingCycle, contactName, contactEmail, contactPhone,
      renderServiceId, parentSchoolId, planType, planModules, planAddons, planStudents, showOnWebsite, websitePlace, kind, billingExtras,
    } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'School name is required.' });
    const parentErr = await validateParentSchoolId(parentSchoolId || null, null);
    if (parentErr) return res.status(400).json({ error: parentErr });
    let normalizedPlan;
    try { normalizedPlan = normalizePlanFields(planType, planModules); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    const id = 'sch_' + crypto.randomBytes(8).toString('hex');
    const apiKey = crypto.randomBytes(24).toString('base64url');
    await sql`
      INSERT INTO schools (
        id, name, erp_url, website_url, status, notes, api_key, onboarded_date,
        billing_plan, billing_amount, billing_cycle, contact_name, contact_email, contact_phone,
        render_service_id, parent_school_id, plan_type, plan_modules, plan_addons, plan_students, show_on_website, website_place, kind, kind_locked, billing_extras
      )
      VALUES (
        ${id}, ${String(name).trim()}, ${erpUrl || null}, ${websiteUrl || null}, ${status || 'temporary'}, ${notes || null}, ${apiKey}, ${onboardedDate || null},
        ${billingPlan || null}, ${billingAmount != null && billingAmount !== '' ? Number(billingAmount) : null}, ${billingCycle || null},
        ${contactName || null}, ${contactEmail || null}, ${contactPhone || null}, ${renderServiceId ? String(renderServiceId).trim() : null},
        ${parentSchoolId || null}, ${normalizedPlan.planType}, ${JSON.stringify(normalizedPlan.planModules)}, ${JSON.stringify(cleanAddons(planAddons))}, ${cleanStudents(planStudents)},
        ${showOnWebsite === true}, ${websitePlace ? String(websitePlace).trim().slice(0, 80) : null}, ${cleanKind(kind) || 'school'}, ${!!cleanKind(kind)}, ${JSON.stringify(await finalizeExtras(billingExtras, null, normalizedPlan.planType, cleanAddons(planAddons), onboardedDate))}
      )
    `;
    const rows = await sql`SELECT * FROM schools WHERE id = ${id}`;
    return res.status(201).json(shapeSchool(rows[0], 0));
  } catch (err) {
    console.error('create school error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.put('/api/schools/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await sql`SELECT * FROM schools WHERE id = ${id}`;
    if (!existing.length) return res.status(404).json({ error: 'School not found.' });
    const cur = existing[0];
    const {
      name, erpUrl, websiteUrl, status, notes, onboardedDate,
      billingPlan, billingAmount, billingCycle, contactName, contactEmail, contactPhone,
      renderServiceId, parentSchoolId, planType, planModules, planAddons, planStudents, studentsAuto, showOnWebsite, websitePlace, kind, billingExtras,
    } = req.body || {};
    // parentSchoolId: undefined means "not sent, leave as-is"; '' or null
    // means "clear it"; anything else is a candidate parent id to validate.
    let nextParentSchoolId = cur.parent_school_id;
    if (parentSchoolId !== undefined) {
      nextParentSchoolId = parentSchoolId || null;
      const parentErr = await validateParentSchoolId(nextParentSchoolId, id);
      if (parentErr) return res.status(400).json({ error: parentErr });
    }
    // planType/planModules: undefined means "not sent, leave as-is"; any
    // other value (including an explicit null/'') re-normalizes both fields
    // together, since planModules only makes sense alongside its planType.
    let nextPlanType = cur.plan_type;
    let nextPlanModules = cur.plan_modules || [];
    if (planType !== undefined || planModules !== undefined) {
      let normalizedPlan;
      try { normalizedPlan = normalizePlanFields(planType !== undefined ? planType : cur.plan_type, planModules !== undefined ? planModules : cur.plan_modules); }
      catch (e) { return res.status(400).json({ error: e.message }); }
      nextPlanType = normalizedPlan.planType;
      nextPlanModules = normalizedPlan.planModules;
    }
    await sql`
      UPDATE schools SET
        name = ${name != null ? String(name).trim() : cur.name},
        erp_url = ${erpUrl != null ? erpUrl : cur.erp_url},
        website_url = ${websiteUrl != null ? websiteUrl : cur.website_url},
        status = ${status != null ? status : cur.status},
        notes = ${notes != null ? notes : cur.notes},
        onboarded_date = ${onboardedDate != null ? onboardedDate : cur.onboarded_date},
        billing_plan = ${billingPlan != null ? billingPlan : cur.billing_plan},
        billing_amount = ${billingAmount != null && billingAmount !== '' ? Number(billingAmount) : (billingAmount === '' ? null : cur.billing_amount)},
        billing_cycle = ${billingCycle != null ? billingCycle : cur.billing_cycle},
        contact_name = ${contactName != null ? contactName : cur.contact_name},
        contact_email = ${contactEmail != null ? contactEmail : cur.contact_email},
        contact_phone = ${contactPhone != null ? contactPhone : cur.contact_phone},
        render_service_id = ${renderServiceId != null ? (String(renderServiceId).trim() || null) : cur.render_service_id},
        parent_school_id = ${nextParentSchoolId},
        plan_type = ${nextPlanType},
        plan_modules = ${JSON.stringify(nextPlanModules)},
        plan_addons = ${JSON.stringify(planAddons !== undefined ? cleanAddons(planAddons) : cleanAddons(cur.plan_addons))},
        plan_students = ${planStudents !== undefined ? cleanStudents(planStudents) : cur.plan_students},
        billing_extras = ${JSON.stringify(await finalizeExtras(billingExtras !== undefined ? billingExtras : cur.billing_extras, cur.billing_extras, nextPlanType, planAddons !== undefined ? cleanAddons(planAddons) : cleanAddons(cur.plan_addons), cur.onboarded_date))},
        students_auto = ${studentsAuto !== undefined ? studentsAuto !== false : cur.students_auto !== false},
        show_on_website = ${showOnWebsite !== undefined ? showOnWebsite === true : !!cur.show_on_website},
        website_place = ${websitePlace !== undefined ? (String(websitePlace || '').trim().slice(0, 80) || null) : cur.website_place},
        kind = ${cleanKind(kind) || cur.kind || 'school'},
        kind_locked = ${cleanKind(kind) ? true : (kind === 'auto' ? false : !!cur.kind_locked)}
      WHERE id = ${id}
    `;
    const rows = await sql`SELECT * FROM schools WHERE id = ${id}`;
    const errRows = await sql`SELECT COUNT(*)::int AS cnt FROM school_errors WHERE school_id = ${id} AND occurred_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR`;
    return res.status(200).json(shapeSchool(rows[0], errRows[0].cnt));
  } catch (err) {
    console.error('update school error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.delete('/api/schools/:id', async (req, res) => {
  try {
    const children = await sql`SELECT id FROM schools WHERE parent_school_id = ${req.params.id} LIMIT 1`;
    if (children.length) {
      return res.status(400).json({ error: 'This school has sub-branches. Delete or reassign them first.' });
    }
    await sql`DELETE FROM schools WHERE id = ${req.params.id}`;
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('delete school error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Access suspension (manual only — never automatic) ----------
// A deliberate cutoff for non-payment. This never runs on a timer and never
// fires from an invoice going overdue on its own — a vendor admin has to
// click it. That school's own ERP picks this up the next time its
// vendor-reporting.js heartbeat lands (see /api/ingest/heartbeat below) and
// blocks every login except Admin. Nothing here touches that school's data.
app.post('/api/schools/:id/suspend-access', async (req, res) => {
  try {
    const { reason } = req.body || {};
    await sql`
      UPDATE schools SET access_suspended = true, access_suspended_at = NOW(3), access_suspended_reason = ${reason ? String(reason).trim().slice(0, 500) : null}
      WHERE id = ${req.params.id}
    `;
    const rows = await sql`SELECT * FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    return res.status(200).json(shapeSchool(rows[0], 0));
  } catch (err) {
    console.error('suspend access error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/schools/:id/restore-access', async (req, res) => {
  try {
    await sql`
      UPDATE schools SET access_suspended = false, access_suspended_at = null, access_suspended_reason = null
      WHERE id = ${req.params.id}
    `;
    const rows = await sql`SELECT * FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    return res.status(200).json(shapeSchool(rows[0], 0));
  } catch (err) {
    console.error('restore access error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/schools/:id/regenerate-key', async (req, res) => {
  try {
    const apiKey = crypto.randomBytes(24).toString('base64url');
    await sql`UPDATE schools SET api_key = ${apiKey} WHERE id = ${req.params.id}`;
    const rows = await sql`SELECT id FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    return res.status(200).json({ apiKey });
  } catch (err) {
    console.error('regenerate key error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.get('/api/schools/:id/errors', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const rows = await sql`
      SELECT * FROM school_errors WHERE school_id = ${req.params.id}
      ORDER BY occurred_at DESC LIMIT ${limit}
    `;
    return res.status(200).json(rows.map(r => ({
      id: r.id, message: r.message, stack: r.stack, meta: r.meta, occurredAt: r.occurred_at,
    })));
  } catch (err) {
    console.error('list errors error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.get('/api/summary', async (req, res) => {
  try {
    const schools = await sql`SELECT status, last_heartbeat_at FROM schools`;
    const total = schools.length;
    const temporary = schools.filter(s => s.status === 'temporary').length;
    const permanent = schools.filter(s => s.status === 'permanent').length;
    const online = schools.filter(s => heartbeatStatus(s.last_heartbeat_at) === 'online').length;
    const errRows = await sql`SELECT COUNT(*)::int AS cnt FROM school_errors WHERE occurred_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR`;
    const openQueryRows = await sql`SELECT COUNT(*)::int AS cnt FROM vendor_queries WHERE status IN ('open', 'in_progress')`;
    const newLeadRows = await sql`SELECT COUNT(*)::int AS cnt FROM vendor_leads WHERE status = 'new'`;
    return res.status(200).json({
      total, temporary, permanent, online,
      offline: total - online,
      errors24h: errRows[0].cnt,
      openQueries: openQueryRows[0].cnt,
      newLeads: newLeadRows[0].cnt,
    });
  } catch (err) {
    console.error('summary error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// A single feed for the Overview tab: the most recent errors, support
// queries, and support-login events across every school, merged and sorted.
// Kept intentionally lightweight (small per-source limits) — this is a
// glanceable "what's happened lately" list, not a full audit log (each
// source's own tab has the complete history).
app.get('/api/activity', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const [errors, queries, logins] = await Promise.all([
      sql`
        SELECT se.id, se.message, se.occurred_at AS at, s.id AS school_id, s.name AS school_name
        FROM school_errors se JOIN schools s ON s.id = se.school_id
        ORDER BY se.occurred_at DESC LIMIT ${limit}
      `,
      sql`
        SELECT q.id, q.subject, q.status, q.created_at AS at, s.id AS school_id, s.name AS school_name
        FROM vendor_queries q JOIN schools s ON s.id = q.school_id
        ORDER BY q.created_at DESC LIMIT ${limit}
      `,
      sql`
        SELECT sl.id, sl.admin_name, sl.created_at AS at, s.id AS school_id, s.name AS school_name
        FROM vendor_support_logins sl JOIN schools s ON s.id = sl.school_id
        ORDER BY sl.created_at DESC LIMIT ${limit}
      `,
    ]);
    const items = [
      ...errors.map(r => ({ type: 'error', id: r.id, at: r.at, schoolId: r.school_id, schoolName: r.school_name, text: r.message })),
      ...queries.map(r => ({ type: 'query', id: r.id, at: r.at, schoolId: r.school_id, schoolName: r.school_name, text: r.subject, status: r.status })),
      ...logins.map(r => ({ type: 'support_login', id: r.id, at: r.at, schoolId: r.school_id, schoolName: r.school_name, text: r.admin_name })),
    ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()).slice(0, limit);
    return res.status(200).json(items);
  } catch (err) {
    console.error('activity error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Billing ----------
// Quotations -> invoices -> payments (each with its own numbered receipt). The rules (pricing, GST, part payments,
// renewal dates) live in billing-logic.js; this section only reads and writes the database.
const istToday = () => BL.isoDay(new Date(Date.now() + 5.5 * 3600 * 1000));
const dayStr = v => (v == null ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)));
const isDay = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T00:00:00Z').getTime());
const padSeq = n => String(n).padStart(4, '0');

async function getBillingSettings() {
  const rows = await sql`SELECT * FROM vendor_settings WHERE id = 'default'`;
  const row = rows[0] || null;
  return {
    row,
    cfg: BL.cleanBillingConfig({}, row && row.billing_config),
    bundle: {
      all: row && row.default_price_erp_all_modules != null ? Number(row.default_price_erp_all_modules) : null,
      allWebsite: row && row.default_price_erp_all_modules_website != null ? Number(row.default_price_erp_all_modules_website) : null,
    },
  };
}

function shapeInvoice(row) {
  const total = row.total_amount != null ? Number(row.total_amount) : Number(row.amount);
  const paid = Number(row.paid_amount) || 0;
  return {
    id: row.id,
    invoiceNumber: row.invoice_number,
    schoolId: row.school_id,
    description: row.description,
    amount: Number(row.amount),
    currency: row.currency,
    status: row.status,
    effectiveStatus: BL.effectiveStatus({ status: row.status, dueDate: row.due_date, today: istToday() }),
    dueDate: row.due_date,
    paidAt: row.paid_at,
    createdAt: row.created_at,
    notes: row.notes,
    billingPeriod: row.billing_period,
    source: row.source,
    gstApplicable: !!row.gst_applicable,
    gstin: row.gstin,
    gstRate: row.gst_rate != null ? Number(row.gst_rate) : null,
    gstAmount: Number(row.gst_amount) || 0,
    totalAmount: total,
    totalWords: BL.amountInWords(total),
    lines: Array.isArray(row.lines) ? row.lines : [],
    subtotal: row.subtotal != null ? Number(row.subtotal) : Number(row.amount),
    discount: Number(row.discount) || 0,
    paidAmount: paid,
    balance: row.status === 'cancelled' ? 0 : BL.r2(Math.max(0, total - paid)),
    termStart: dayStr(row.term_start),
    termEnd: dayStr(row.term_end),
    quoteId: row.quote_id || null,
  };
}

function shapePayment(row) {
  return {
    id: row.id,
    receiptNumber: row.receipt_number,
    invoiceId: row.invoice_id,
    schoolId: row.school_id,
    amount: Number(row.amount),
    amountWords: BL.amountInWords(row.amount),
    paidOn: dayStr(row.paid_on),
    mode: row.mode,
    reference: row.reference,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

function shapeQuote(row) {
  const today = istToday();
  const validUntil = dayStr(row.valid_until);
  const open = row.status === 'draft' || row.status === 'sent';
  return {
    id: row.id,
    quoteNumber: row.quote_number,
    schoolId: row.school_id,
    partyName: row.party_name,
    partyContact: row.party_contact,
    partyPhone: row.party_phone,
    partyEmail: row.party_email,
    partyAddress: row.party_address,
    planType: row.plan_type,
    planModules: row.plan_modules || [],
    lines: Array.isArray(row.lines) ? row.lines : [],
    subtotal: Number(row.subtotal) || 0,
    discount: Number(row.discount) || 0,
    gstApplicable: !!row.gst_applicable,
    gstRate: row.gst_rate != null ? Number(row.gst_rate) : null,
    gstAmount: Number(row.gst_amount) || 0,
    totalAmount: Number(row.total_amount) || 0,
    status: row.status,
    effectiveStatus: open && validUntil && validUntil < today ? 'expired' : row.status,
    validUntil,
    notes: row.notes,
    convertedInvoiceId: row.converted_invoice_id || null,
    terms: BL.cleanQuoteTerms(row.terms),
    agreementMethod: row.agreement_method || null,
    agreementVersion: row.agreement_version || null,
    agreementGivenAt: row.agreement_given_at || null,
    signedAt: dayStr(row.signed_at),
    signedBy: row.signed_by || null,
    signedFileName: row.signed_file_name || null,
    createdAt: row.created_at,
  };
}

// Next sequential numbers, e.g. SVM-2026-0001 / SVQ-2026-0001 / SVR-2026-0001. Each has its own counter.
async function nextNumber(prefix, seq) {
  const rows = [{ n: await nextSeq(seq === 'invoice' ? 'invoice' : seq === 'quote' ? 'quote' : 'receipt') }];
  return `${prefix}-${istToday().slice(0, 4)}-${padSeq(Number(rows[0].n))}`;
}
const nextInvoiceNumber = () => nextNumber('SVM', 'invoice');

// Lines + discount + GST in one step. GST follows the global switch (Pricing & GST) unless the caller says otherwise.
function figures({ lines, amount, discount, gstApplicable, gstRate, cfg }) {
  const clean = BL.cleanLines(lines);
  const applicable = gstApplicable != null ? !!gstApplicable : !!cfg.gstEnabled;
  const rate = applicable ? (gstRate != null && gstRate !== '' ? Number(gstRate) : cfg.gstRate) : null;
  const totals = BL.computeTotals({ lines: clean, amount, discount, gstApplicable: applicable, gstRate: rate });
  return { lines: clean, totals, gstApplicable: applicable, gstRate: applicable ? rate : null };
}

// Re-reads an invoice's payments and sets how much is paid, its status, and the school's plan-valid-until date.
async function refreshInvoice(invoiceId) {
  const inv = (await sql`SELECT * FROM vendor_invoices WHERE id = ${invoiceId}`)[0];
  if (!inv) return null;
  const agg = (await sql`SELECT COALESCE(SUM(amount), 0) AS paid, MAX(paid_on) AS last_on FROM vendor_payments WHERE invoice_id = ${invoiceId}`)[0];
  const paid = BL.r2(agg.paid);
  const total = inv.total_amount != null ? Number(inv.total_amount) : Number(inv.amount);
  const status = BL.paymentStatus({ total, paid, status: inv.status === 'cancelled' ? 'cancelled' : undefined });
  const paidAt = status === 'paid' ? (dayStr(agg.last_on) || istToday()) : null;
  await sql`UPDATE vendor_invoices SET paid_amount = ${paid}, status = ${status}, paid_at = ${paidAt} WHERE id = ${invoiceId}`;
  if (inv.school_id) await refreshPlanValidity(inv.school_id);
  return (await sql`SELECT * FROM vendor_invoices WHERE id = ${invoiceId}`)[0];
}

// A school's plan runs to the end of the last fully paid yearly invoice. Schools that have no dated invoices yet
// keep whatever date was set by hand.
async function refreshPlanValidity(schoolId) {
  const any = await sql`SELECT 1 AS x FROM vendor_invoices WHERE school_id = ${schoolId} AND term_end IS NOT NULL AND status <> 'cancelled' LIMIT 1`;
  if (!any.length) return;
  const r = await sql`SELECT MAX(term_end) AS v FROM vendor_invoices WHERE school_id = ${schoolId} AND status = 'paid' AND term_end IS NOT NULL`;
  await sql`UPDATE schools SET plan_valid_until = ${dayStr(r[0].v)} WHERE id = ${schoolId}`;
}

const PAY_MODES = ['upi', 'bank_transfer', 'cash', 'cheque', 'other'];
async function addPayment({ invoiceId, amount, paidOn, mode, reference, notes }) {
  const inv = (await sql`SELECT * FROM vendor_invoices WHERE id = ${invoiceId}`)[0];
  if (!inv) { const e = new Error('Invoice not found.'); e.status = 404; throw e; }
  if (inv.status === 'cancelled') { const e = new Error('This invoice is cancelled.'); e.status = 400; throw e; }
  const total = inv.total_amount != null ? Number(inv.total_amount) : Number(inv.amount);
  const balance = BL.r2(total - (Number(inv.paid_amount) || 0));
  const amt = BL.r2(amount);
  if (!(amt > 0)) { const e = new Error('Please enter the amount received.'); e.status = 400; throw e; }
  if (amt > balance + 0.005) { const e = new Error('That is more than the balance due (₹' + balance.toLocaleString('en-IN') + ').'); e.status = 400; throw e; }
  const on = paidOn || istToday();
  if (!isDay(on)) { const e = new Error('Payment date must look like YYYY-MM-DD.'); e.status = 400; throw e; }
  if (on > BL.addDays(istToday(), 1)) { const e = new Error('Payment date cannot be in the future.'); e.status = 400; throw e; }
  const id = 'pay_' + crypto.randomBytes(8).toString('hex');
  const receiptNumber = await nextNumber('SVR', 'receipt');
  await sql`
    INSERT INTO vendor_payments (id, receipt_number, invoice_id, school_id, amount, paid_on, mode, reference, notes)
    VALUES (${id}, ${receiptNumber}, ${invoiceId}, ${inv.school_id}, ${amt}, ${on}, ${mode || 'other'}, ${reference ? String(reference).slice(0, 120) : null}, ${notes ? String(notes).slice(0, 400) : null})
  `;
  await refreshInvoice(invoiceId);
  return (await sql`SELECT * FROM vendor_payments WHERE id = ${id}`)[0];
}

app.get('/api/invoices', async (req, res) => {
  try {
    const { schoolId, status } = req.query || {};
    let rows;
    if (schoolId && status) rows = await sql`SELECT * FROM vendor_invoices WHERE school_id = ${schoolId} AND status = ${status} ORDER BY created_at DESC`;
    else if (schoolId) rows = await sql`SELECT * FROM vendor_invoices WHERE school_id = ${schoolId} ORDER BY created_at DESC`;
    else if (status) rows = await sql`SELECT * FROM vendor_invoices WHERE status = ${status} ORDER BY created_at DESC`;
    else rows = await sql`SELECT * FROM vendor_invoices ORDER BY created_at DESC`;
    return res.status(200).json(rows.map(shapeInvoice));
  } catch (err) {
    console.error('list invoices error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Fills in the dates for an invoice that contains a yearly subscription line.
function termFor(lines, body, planValidUntil) {
  if (!lines.some(l => l.kind === 'subscription')) return { termStart: null, termEnd: null };
  const a = body.termStart && isDay(body.termStart) ? body.termStart : null;
  const auto = BL.nextTerm({ planValidUntil: dayStr(planValidUntil), today: istToday() });
  const termStart = a || auto.termStart;
  const termEnd = body.termEnd && isDay(body.termEnd) ? body.termEnd : BL.termEndForYear(termStart);
  return { termStart, termEnd };
}

async function insertInvoice({ school, description, fig, dueDate, notes, source, billingPeriod, termStart, termEnd, quoteId, gstin }) {
  const id = 'inv_' + crypto.randomBytes(8).toString('hex');
  const invoiceNumber = await nextInvoiceNumber();
  const t = fig.totals;
  await sql`
    INSERT INTO vendor_invoices
      (id, invoice_number, school_id, description, amount, currency, status, due_date, notes, source, billing_period,
       gst_applicable, gstin, gst_rate, gst_amount, total_amount, \`lines\`, subtotal, discount, paid_amount, term_start, term_end, quote_id)
    VALUES
      (${id}, ${invoiceNumber}, ${school.id}, ${description || null}, ${t.taxable}, 'INR', 'pending', ${dueDate || null}, ${notes || null}, ${source}, ${billingPeriod || null},
       ${fig.gstApplicable}, ${gstin || school.school_gstin || null}, ${fig.gstRate}, ${t.gstAmount}, ${t.total}, ${JSON.stringify(fig.lines)}, ${t.subtotal}, ${t.discount}, 0, ${termStart || null}, ${termEnd || null}, ${quoteId || null})
  `;
  return id;
}

app.post('/api/invoices', async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.schoolId) return res.status(400).json({ error: 'schoolId is required.' });
    const school = (await sql`SELECT * FROM schools WHERE id = ${b.schoolId}`)[0];
    if (!school) return res.status(404).json({ error: 'School not found.' });
    const { cfg } = await getBillingSettings();
    const fig = figures({ lines: b.lines, amount: b.amount, discount: b.discount, gstApplicable: b.gstApplicable, gstRate: b.gstRate, cfg });
    if (!(fig.totals.total > 0)) return res.status(400).json({ error: 'A positive amount is required.' });
    const { termStart, termEnd } = termFor(fig.lines, b, school.plan_valid_until);
    const dueDate = b.dueDate && isDay(b.dueDate) ? b.dueDate : BL.addDays(istToday(), cfg.dueDays);
    const id = await insertInvoice({ school, description: b.description, fig, dueDate, notes: b.notes, source: 'manual', termStart, termEnd, gstin: b.gstin });
    // Older screens could create an invoice that is already paid: record it as a real payment so it gets a receipt.
    if (b.status === 'paid') await addPayment({ invoiceId: id, amount: fig.totals.total, mode: 'other', notes: 'Marked paid when the invoice was created' });
    else if (b.status === 'cancelled') await sql`UPDATE vendor_invoices SET status = 'cancelled' WHERE id = ${id}`;
    const rows = await sql`SELECT * FROM vendor_invoices WHERE id = ${id}`;
    return res.status(201).json(shapeInvoice(rows[0]));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('create invoice error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.put('/api/invoices/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const cur = (await sql`SELECT * FROM vendor_invoices WHERE id = ${id}`)[0];
    if (!cur) return res.status(404).json({ error: 'Invoice not found.' });
    const b = req.body || {};
    const { cfg } = await getBillingSettings();
    const curLines = Array.isArray(cur.lines) ? cur.lines : [];
    // Lines sent: use them. Only a single amount sent and it changed: the old lines no longer add up, so it becomes a lump sum.
    let useLines = curLines, amountIn = cur.subtotal != null ? Number(cur.subtotal) : Number(cur.amount), discountIn = b.discount != null ? b.discount : cur.discount;
    if (Array.isArray(b.lines)) { useLines = b.lines; amountIn = 0; }
    else if (b.amount != null && b.amount !== '' && BL.r2(b.amount) !== BL.r2(cur.amount)) { useLines = []; amountIn = Number(b.amount); discountIn = b.discount != null ? b.discount : 0; }
    const fig = figures({
      lines: useLines, amount: amountIn, discount: discountIn,
      gstApplicable: b.gstApplicable != null ? b.gstApplicable : cur.gst_applicable,
      gstRate: b.gstRate != null ? b.gstRate : cur.gst_rate, cfg,
    });
    const paid = Number(cur.paid_amount) || 0;
    if (fig.totals.total < paid - 0.005) return res.status(400).json({ error: 'The total cannot be less than the ₹' + paid.toLocaleString('en-IN') + ' already received. Delete a payment first.' });
    if (b.status === 'cancelled' && paid > 0) return res.status(400).json({ error: 'This invoice has payments. Delete the payments first, then cancel it.' });
    const school = (await sql`SELECT plan_valid_until FROM schools WHERE id = ${cur.school_id}`)[0] || {};
    const hasTerm = fig.lines.some(l => l.kind === 'subscription');
    const termStart = b.termStart !== undefined ? (b.termStart && isDay(b.termStart) ? b.termStart : null) : dayStr(cur.term_start);
    const termEnd = b.termEnd !== undefined ? (b.termEnd && isDay(b.termEnd) ? b.termEnd : null) : dayStr(cur.term_end);
    const nextStatus = b.status === 'cancelled' ? 'cancelled' : (cur.status === 'cancelled' && b.status != null ? 'pending' : cur.status);
    await sql`
      UPDATE vendor_invoices SET
        description = ${b.description != null ? b.description : cur.description},
        amount = ${fig.totals.taxable},
        currency = ${b.currency != null ? b.currency : cur.currency},
        status = ${nextStatus},
        due_date = ${b.dueDate !== undefined ? (b.dueDate || null) : cur.due_date},
        notes = ${b.notes != null ? b.notes : cur.notes},
        gst_applicable = ${fig.gstApplicable},
        gstin = ${b.gstin != null ? b.gstin : cur.gstin},
        gst_rate = ${fig.gstRate},
        gst_amount = ${fig.totals.gstAmount},
        total_amount = ${fig.totals.total},
        \`lines\` = ${JSON.stringify(fig.lines)},
        subtotal = ${fig.totals.subtotal},
        discount = ${fig.totals.discount},
        term_start = ${hasTerm ? (termStart || termFor(fig.lines, {}, school.plan_valid_until).termStart) : null},
        term_end = ${hasTerm ? (termEnd || BL.termEndForYear(termStart || termFor(fig.lines, {}, school.plan_valid_until).termStart)) : null}
      WHERE id = ${id}
    `;
    // The legacy "Mark Paid" / status = Paid: record the remaining balance as a payment so a receipt exists.
    if (b.status === 'paid') {
      const fresh = (await sql`SELECT * FROM vendor_invoices WHERE id = ${id}`)[0];
      const bal = BL.r2((Number(fresh.total_amount) || 0) - (Number(fresh.paid_amount) || 0));
      if (bal > 0.005) await addPayment({ invoiceId: id, amount: bal, mode: b.paymentMode && PAY_MODES.includes(b.paymentMode) ? b.paymentMode : 'other', reference: b.paymentReference, notes: 'Marked paid' });
    }
    const out = await refreshInvoice(id);
    return res.status(200).json(shapeInvoice(out));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('update invoice error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ----- Payments and receipts -----
app.get('/api/payments', async (req, res) => {
  try {
    const { schoolId, invoiceId } = req.query || {};
    let rows;
    if (invoiceId) rows = await sql`SELECT * FROM vendor_payments WHERE invoice_id = ${invoiceId} ORDER BY created_at DESC`;
    else if (schoolId) rows = await sql`SELECT * FROM vendor_payments WHERE school_id = ${schoolId} ORDER BY created_at DESC`;
    else rows = await sql`SELECT * FROM vendor_payments ORDER BY created_at DESC`;
    return res.status(200).json(rows.map(shapePayment));
  } catch (err) {
    console.error('list payments error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/invoices/:id/payments', async (req, res) => {
  try {
    const b = req.body || {};
    const mode = PAY_MODES.includes(b.mode) ? b.mode : 'other';
    const p = await addPayment({ invoiceId: req.params.id, amount: b.amount, paidOn: b.paidOn, mode, reference: b.reference, notes: b.notes });
    const inv = (await sql`SELECT * FROM vendor_invoices WHERE id = ${req.params.id}`)[0];
    return res.status(201).json({ payment: shapePayment(p), invoice: shapeInvoice(inv) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('add payment error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.delete('/api/payments/:id', async (req, res) => {
  try {
    const p = (await sql`SELECT * FROM vendor_payments WHERE id = ${req.params.id}`)[0];
    if (!p) return res.status(404).json({ error: 'Payment not found.' });
    await sql`DELETE FROM vendor_payments WHERE id = ${req.params.id}`;
    const inv = await refreshInvoice(p.invoice_id);
    return res.status(200).json({ ok: true, invoice: inv ? shapeInvoice(inv) : null });
  } catch (err) {
    console.error('delete payment error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ----- Price preview: what a plan costs from the price list (used by quotes, invoices and renewals) -----
app.post('/api/billing/price-preview', async (req, res) => {
  try {
    const b = req.body || {};
    const { cfg, bundle } = await getBillingSettings();
    let planType = b.planType, planModules = b.planModules;
    if (b.schoolId) {
      const s = (await sql`SELECT plan_type, plan_modules, plan_students, reported_students, students_auto FROM schools WHERE id = ${b.schoolId}`)[0];
      if (!s) return res.status(404).json({ error: 'School not found.' });
      if (!planType) planType = s.plan_type;
      if (b.students == null || b.students === '') b.students = effectiveStudents(s);
      if (!planModules) planModules = s.plan_modules || [];
    }
    const p = BL.priceFor({ planType, planModules, cfg, bundle, includeSetup: b.includeSetup !== false, includeSubscription: b.includeSubscription !== false, students: b.students });
    const fig = figures({ lines: p.lines, discount: b.discount, cfg });
    return res.status(200).json({ planType: p.plan, lines: fig.lines, missing: p.missing, totals: fig.totals, gstApplicable: fig.gstApplicable, gstRate: fig.gstRate });
  } catch (err) {
    console.error('price preview error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ----- Quote calculator: works out a whole quotation from the student count and what is ticked (rules live in billing-logic.js) -----
app.get('/api/billing/agreement-text', async (req, res) => {
  try {
    const { cfg } = await getBillingSettings();
    return res.status(200).json({ raw: String(cfg.agreementText || '').trim() ? cfg.agreementText : BL.DEFAULT_AGREEMENT_TEXT, standard: BL.DEFAULT_AGREEMENT_TEXT, version: cfg.agreementVersion, advancePercent: cfg.advancePercent });
  } catch (err) { console.error('agreement text error:', err); return res.status(500).json({ error: 'Something went wrong on the server.' }); }
});
app.post('/api/billing/quote-calc', async (req, res) => {
  try {
    const b = req.body || {};
    const { cfg } = await getBillingSettings();
    const calc = BL.quoteCalc({ plan: b.plan, students: b.students, addons: b.addons, buses: b.buses, lock3: !!b.lock3, addonBundle: b.addonBundle !== false, website: b.website || {}, domainMode: b.domainMode, domainAmount: b.domainAmount, domainName: b.domainName, extraDiscount: b.extraDiscount }, cfg);
    const fig = figures({ lines: calc.lines, discount: calc.discount, gstApplicable: b.gst != null ? !!b.gst : null, gstRate: b.gstRate, cfg });
    // GST, when switched on, is worked out on the first-year amount after discount, and on the yearly amount after that.
    const rate = fig.gstApplicable ? Number(fig.gstRate) || 0 : 0;
    const gstFirst = BL.r2(calc.firstYear * rate / 100), gstYearly = BL.r2(calc.yearlyAfter * rate / 100);
    return res.status(200).json({ calc, gstApplicable: fig.gstApplicable, gstRate: fig.gstApplicable ? rate : null, gstFirst, gstYearly, totalFirst: BL.r2(calc.firstYear + gstFirst), totalYearly: BL.r2(calc.yearlyAfter + gstYearly), gstConfigured: !!cfg.gstEnabled, config: { tiers: cfg.tiers, addons: cfg.addons } });
  } catch (err) {
    console.error('quote calc error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ----- Renewal: one click per onboarded school -----
// Builds one renewal invoice for a school. Returns { invoice } or { error, status }. Used by the button and by the daily automatic run.
async function buildRenewal(school, opts = {}) {
  if (school.billing_cycle === 'monthly') return { status: 400, error: 'This school is billed monthly. Use Generate Invoices for monthly invoices.' };
  const { cfg, bundle } = await getBillingSettings();
  const term = BL.nextTerm({ planValidUntil: dayStr(school.plan_valid_until), today: istToday() });
  const open = await sql`SELECT invoice_number FROM vendor_invoices WHERE school_id = ${school.id} AND term_start = ${term.termStart} AND status <> 'cancelled' LIMIT 1`;
  if (open.length) return { status: 409, error: 'A renewal invoice for this term already exists (' + open[0].invoice_number + ').' };
  let lines, renewalDiscount = 0, renewalNotes = '';
  const agreed = school.billing_amount != null ? Number(school.billing_amount) : 0;
  const tier = BL.isTier(school.plan_type);
  if (agreed > 0 && !tier) {
    lines = [{ kind: 'subscription', description: 'Yearly renewal' + (school.billing_plan ? ' (' + school.billing_plan + ')' : ''), qty: 1, rate: agreed, amount: agreed }];
  } else {
    if (!school.plan_type) return { status: 400, error: "Set this school's plan (or its billing amount) first." };
    const students = opts.students != null && opts.students !== '' ? opts.students : effectiveStudents(school);
    if (tier && school.plan_type !== 'starter') {
      // Per-student plans and website-only: the plan, its add-ons, and the website, domain and 3-year lock the school agreed (kept in billing_extras).
      if (school.plan_type !== 'website_only' && !(Number(students) > 0)) return { status: 400, error: 'Set the number of students first.' };
      const rl = BL.renewalLines({ plan: school.plan_type, students, addons: cleanAddons(school.plan_addons), extras: school.billing_extras, cfg, termStart: term.termStart });
      if (!rl.lines.length) return { status: 400, error: rl.warnings[0] || 'Cannot price the renewal yet.' };
      lines = rl.lines; renewalDiscount = rl.discount; renewalNotes = rl.notes;
    } else {
    const p = BL.priceFor({ planType: school.plan_type, planModules: school.plan_modules || [], cfg, bundle, includeSetup: false, students });
    if (p.missing.length) return { status: 400, error: 'Cannot price the renewal yet, please set: ' + p.missing.join(', ') + '.' };
    lines = p.lines;
    }
  }
  const fig = figures({ lines, discount: opts.discount != null && opts.discount !== '' ? opts.discount : renewalDiscount, cfg });
  if (!(fig.totals.total > 0)) return { status: 400, error: 'The renewal amount is zero. Set prices first.' };
  const id = await insertInvoice({
    school, description: 'Yearly renewal, ' + term.termStart + ' to ' + term.termEnd, fig,
    dueDate: BL.addDays(istToday(), cfg.dueDays), notes: [opts.notes, renewalNotes].filter(Boolean).join(' '), source: opts.auto ? 'auto-renewal' : 'renewal', termStart: term.termStart, termEnd: term.termEnd,
  });
  return { invoice: (await sql`SELECT * FROM vendor_invoices WHERE id = ${id}`)[0] };
}

app.post('/api/schools/:id/renewal-invoice', async (req, res) => {
  try {
    const school = (await sql`SELECT * FROM schools WHERE id = ${req.params.id}`)[0];
    if (!school) return res.status(404).json({ error: 'School not found.' });
    const b = req.body || {};
    const r = await buildRenewal(school, { students: b.students, discount: b.discount, notes: b.notes });
    if (r.error) return res.status(r.status).json({ error: r.error });
    return res.status(201).json(shapeInvoice(r.invoice));
  } catch (err) {
    console.error('renewal invoice error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Daily automatic renewals: every yearly-billed school on a per-student plan whose term ends within 30 days
// (or has ended) and has no bill for the next term gets one, worked out from its reported student count.
// It only creates the bill (unpaid). It never sends anything to the school and never suspends anyone.
async function runAutoRenewals() {
  const out = [];
  const schools = await sql`SELECT * FROM schools WHERE plan_type IS NOT NULL AND plan_valid_until IS NOT NULL AND (billing_cycle IS NULL OR billing_cycle <> 'monthly')`;
  for (const school of schools) {
    if (!BL.isTier(school.plan_type) || school.plan_type === 'starter') continue;
    const daysLeft = Math.floor((new Date(dayStr(school.plan_valid_until) + 'T00:00:00Z') - new Date(istToday() + 'T00:00:00Z')) / 86400000);
    if (daysLeft > 30) continue;
    try {
      const r = await buildRenewal(school, { auto: true, notes: 'Created automatically from ' + (effectiveStudents(school) ?? '?') + ' active students.' });
      out.push({ school: school.name, ok: !!r.invoice, result: r.invoice ? r.invoice.invoice_number : r.error });
    } catch (e) { out.push({ school: school.name, ok: false, result: String(e.message || e) }); }
  }
  return out;
}

// ----- Quotations -----
async function quoteParty(b, cur) {
  const schoolId = b.schoolId !== undefined ? (b.schoolId || null) : (cur ? cur.school_id : null);
  let school = null;
  if (schoolId) { school = (await sql`SELECT * FROM schools WHERE id = ${schoolId}`)[0]; if (!school) { const e = new Error('School not found.'); e.status = 404; throw e; } }
  const pick = (k, curVal, schoolVal) => b[k] !== undefined ? (String(b[k] || '').trim() || null) : (curVal != null ? curVal : (schoolVal || null));
  return {
    schoolId,
    partyName: pick('partyName', cur && cur.party_name, school && school.name),
    partyContact: pick('partyContact', cur && cur.party_contact, school && school.contact_name),
    partyPhone: pick('partyPhone', cur && cur.party_phone, school && school.contact_phone),
    partyEmail: pick('partyEmail', cur && cur.party_email, school && school.contact_email),
    partyAddress: pick('partyAddress', cur && cur.party_address, school && school.billing_address),
  };
}

app.get('/api/quotes', async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM vendor_quotes ORDER BY created_at DESC`;
    return res.status(200).json(rows.map(shapeQuote));
  } catch (err) {
    console.error('list quotes error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/quotes', async (req, res) => {
  try {
    const b = req.body || {};
    const { cfg, bundle } = await getBillingSettings();
    const party = await quoteParty(b, null);
    if (!party.partyName) return res.status(400).json({ error: 'Please choose a school or type the name of the school you are quoting.' });
    let planType = b.planType, planModules = b.planModules;
    if (party.schoolId && (!planType)) { const s = (await sql`SELECT plan_type, plan_modules, plan_students, reported_students, students_auto FROM schools WHERE id = ${party.schoolId}`)[0]; planType = s.plan_type; if (b.students == null || b.students === '') b.students = effectiveStudents(s); planModules = planModules || s.plan_modules || []; }
    let lines = b.lines;
    if (!Array.isArray(lines) || !lines.length) {
      const p = BL.priceFor({ planType, planModules, cfg, bundle, students: b.students });
      if (!p.plan) return res.status(400).json({ error: 'Please choose the plan to quote.' });
      if (!p.lines.length && p.missing.length) return res.status(400).json({ error: 'Cannot price this plan yet: ' + p.missing.join(', ') + '.' });
      lines = p.lines;
    }
    const fig = figures({ lines, discount: b.discount, gstApplicable: b.gstApplicable, gstRate: b.gstRate, cfg });
    if (!fig.lines.length) return res.status(400).json({ error: 'Add at least one line to the quotation.' });
    const t = fig.totals;
    const validUntil = b.validUntil && isDay(b.validUntil) ? b.validUntil : BL.addDays(istToday(), cfg.quoteValidityDays);
    const id = 'qt_' + crypto.randomBytes(8).toString('hex');
    const quoteNumber = await nextNumber('SVQ', 'quote');
    await sql`
      INSERT INTO vendor_quotes (id, quote_number, school_id, party_name, party_contact, party_phone, party_email, party_address,
        plan_type, plan_modules, \`lines\`, subtotal, discount, gst_applicable, gst_rate, gst_amount, total_amount, status, valid_until, notes, terms)
      VALUES (${id}, ${quoteNumber}, ${party.schoolId}, ${party.partyName}, ${party.partyContact}, ${party.partyPhone}, ${party.partyEmail}, ${party.partyAddress},
        ${BL.PLAN_TYPES.includes(planType) ? planType : null}, ${JSON.stringify(Array.isArray(planModules) ? planModules : [])}, ${JSON.stringify(fig.lines)}, ${t.subtotal}, ${t.discount},
        ${fig.gstApplicable}, ${fig.gstRate}, ${t.gstAmount}, ${t.total}, 'draft', ${validUntil}, ${b.notes ? String(b.notes).slice(0, 1000) : null}, ${JSON.stringify(BL.cleanQuoteTerms(b.terms))})
    `;
    return res.status(201).json(shapeQuote((await sql`SELECT * FROM vendor_quotes WHERE id = ${id}`)[0]));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('create quote error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.put('/api/quotes/:id', async (req, res) => {
  try {
    const cur = (await sql`SELECT * FROM vendor_quotes WHERE id = ${req.params.id}`)[0];
    if (!cur) return res.status(404).json({ error: 'Quotation not found.' });
    const b = req.body || {};
    if (cur.converted_invoice_id && (b.lines !== undefined || b.discount !== undefined)) return res.status(400).json({ error: 'This quotation is already an invoice, so its lines cannot change.' });
    const { cfg } = await getBillingSettings();
    const party = await quoteParty(b, cur);
    const statuses = ['draft', 'sent', 'accepted', 'declined'];
    if (b.status !== undefined && !statuses.includes(b.status)) return res.status(400).json({ error: 'Unknown status.' });
    const fig = figures({
      lines: Array.isArray(b.lines) ? b.lines : (cur.lines || []), discount: b.discount != null ? b.discount : cur.discount,
      gstApplicable: b.gstApplicable != null ? b.gstApplicable : cur.gst_applicable, gstRate: b.gstRate != null ? b.gstRate : cur.gst_rate, cfg,
    });
    if (!fig.lines.length) return res.status(400).json({ error: 'A quotation needs at least one line.' });
    const t = fig.totals;
    await sql`
      UPDATE vendor_quotes SET
        school_id = ${party.schoolId}, party_name = ${party.partyName || cur.party_name}, party_contact = ${party.partyContact}, party_phone = ${party.partyPhone},
        party_email = ${party.partyEmail}, party_address = ${party.partyAddress},
        \`lines\` = ${JSON.stringify(fig.lines)}, subtotal = ${t.subtotal}, discount = ${t.discount},
        gst_applicable = ${fig.gstApplicable}, gst_rate = ${fig.gstRate}, gst_amount = ${t.gstAmount}, total_amount = ${t.total},
        status = ${b.status !== undefined ? b.status : cur.status},
        valid_until = ${b.validUntil !== undefined ? (b.validUntil && isDay(b.validUntil) ? b.validUntil : cur.valid_until) : cur.valid_until},
        notes = ${b.notes !== undefined ? (b.notes ? String(b.notes).slice(0, 1000) : null) : cur.notes},
        terms = ${JSON.stringify(b.terms !== undefined ? BL.cleanQuoteTerms(b.terms) : BL.cleanQuoteTerms(cur.terms))},
        updated_at = NOW(3)
      WHERE id = ${req.params.id}
    `;
    return res.status(200).json(shapeQuote((await sql`SELECT * FROM vendor_quotes WHERE id = ${req.params.id}`)[0]));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('update quote error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// How the agreement is given to the school: 'print' (printed, signed and sealed on paper) or 'esign' (sent through an e-sign service).
app.put('/api/quotes/:id/agreement', async (req, res) => {
  try {
    const cur = (await sql`SELECT id FROM vendor_quotes WHERE id = ${req.params.id}`)[0];
    if (!cur) return res.status(404).json({ error: 'Quotation not found.' });
    const method = (req.body || {}).method;
    if (!['print', 'esign'].includes(method)) return res.status(400).json({ error: 'Choose how the school will sign: print or e-sign.' });
    const { cfg } = await getBillingSettings();
    await sql`UPDATE vendor_quotes SET agreement_method = ${method}, agreement_version = ${cfg.agreementVersion}, agreement_given_at = NOW(3), updated_at = NOW(3) WHERE id = ${req.params.id}`;
    return res.status(200).json(shapeQuote((await sql`SELECT * FROM vendor_quotes WHERE id = ${req.params.id}`)[0]));
  } catch (err) { console.error('agreement method error:', err); return res.status(500).json({ error: 'Something went wrong on the server.' }); }
});
// The signed copy: a photo or PDF, up to about 1.3 MB, kept against the quotation.
app.post('/api/quotes/:id/signed', async (req, res) => {
  try {
    const cur = (await sql`SELECT * FROM vendor_quotes WHERE id = ${req.params.id}`)[0];
    if (!cur) return res.status(404).json({ error: 'Quotation not found.' });
    const b = req.body || {};
    const signedAt = b.signedAt && isDay(b.signedAt) ? b.signedAt : null;
    if (!signedAt) return res.status(400).json({ error: 'Enter the date the school signed.' });
    if (signedAt > istToday()) return res.status(400).json({ error: 'The signed date cannot be in the future.' });
    const by = String(b.signedBy || '').trim().slice(0, 120);
    if (!by) return res.status(400).json({ error: "Enter the name and role of the person who signed for the school (for example: B. Raghavan, Correspondent)." });
    let data = null, mime = null, fname = null;
    if (b.fileData) {
      const m = /^data:(application\/pdf|image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+\/=]+)$/.exec(String(b.fileData));
      if (!m) return res.status(400).json({ error: 'The signed copy must be a PDF or a photo (JPG, PNG).' });
      if (String(b.fileData).length > 1800000) return res.status(400).json({ error: 'The signed copy is too large. Keep it under 1.3 MB: take the photo at a lower size, or save the PDF smaller.' });
      data = String(b.fileData); mime = m[1]; fname = String(b.fileName || 'signed-agreement').replace(/[^\w.\- ]/g, '').slice(0, 80) || 'signed-agreement';
    } else if (!cur.signed_file_name) return res.status(400).json({ error: 'Attach the signed copy (a photo or PDF).' });
    await sql`UPDATE vendor_quotes SET signed_at = ${signedAt}, signed_by = ${by}, agreement_method = COALESCE(agreement_method, 'print'), updated_at = NOW(3) WHERE id = ${req.params.id}`;
    if (data) await sql`UPDATE vendor_quotes SET signed_file_name = ${fname} WHERE id = ${req.params.id}`;
    if (data) await sql`INSERT INTO vendor_quote_files (quote_id, mime, data) VALUES (${req.params.id}, ${mime}, ${data}) ON DUPLICATE KEY UPDATE mime = VALUES(mime), data = VALUES(data)`;
    return res.status(200).json(shapeQuote((await sql`SELECT * FROM vendor_quotes WHERE id = ${req.params.id}`)[0]));
  } catch (err) { console.error('signed copy error:', err); return res.status(500).json({ error: 'Something went wrong on the server.' }); }
});
app.get('/api/quotes/:id/signed-file', async (req, res) => {
  try {
    const f = (await sql`SELECT mime, data FROM vendor_quote_files WHERE quote_id = ${req.params.id}`)[0];
    const q = (await sql`SELECT signed_file_name FROM vendor_quotes WHERE id = ${req.params.id}`)[0];
    if (!f) return res.status(404).json({ error: 'No signed copy is stored for this quotation.' });
    return res.status(200).json({ dataUrl: f.data, mime: f.mime, name: q ? q.signed_file_name : null });
  } catch (err) { console.error('signed file error:', err); return res.status(500).json({ error: 'Something went wrong on the server.' }); }
});
app.delete('/api/quotes/:id/signed', async (req, res) => {
  try {
    await sql`DELETE FROM vendor_quote_files WHERE quote_id = ${req.params.id}`;
    await sql`UPDATE vendor_quotes SET signed_at = NULL, signed_by = NULL, signed_file_name = NULL, updated_at = NOW(3) WHERE id = ${req.params.id}`;
    return res.status(200).json({ ok: true });
  } catch (err) { console.error('signed delete error:', err); return res.status(500).json({ error: 'Something went wrong on the server.' }); }
});

app.delete('/api/quotes/:id', async (req, res) => {
  try {
    await sql`DELETE FROM vendor_quote_files WHERE quote_id = ${req.params.id}`;
    await sql`DELETE FROM vendor_quotes WHERE id = ${req.params.id}`;
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('delete quote error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// An accepted quotation becomes an invoice for an onboarded school (same lines, discount and GST).
app.post('/api/quotes/:id/convert', async (req, res) => {
  try {
    const q = (await sql`SELECT * FROM vendor_quotes WHERE id = ${req.params.id}`)[0];
    if (!q) return res.status(404).json({ error: 'Quotation not found.' });
    if (q.converted_invoice_id) return res.status(409).json({ error: 'This quotation is already an invoice.' });
    const schoolId = q.school_id || (req.body || {}).schoolId;
    if (!schoolId) return res.status(400).json({ error: 'Add the school under Schools first, then choose it on this quotation.' });
    const school = (await sql`SELECT * FROM schools WHERE id = ${schoolId}`)[0];
    if (!school) return res.status(404).json({ error: 'School not found.' });
    const { cfg } = await getBillingSettings();
    const lines = Array.isArray(q.lines) ? q.lines : [];
    const fig = figures({ lines, discount: q.discount, gstApplicable: q.gst_applicable, gstRate: q.gst_rate, cfg });
    const { termStart, termEnd } = termFor(fig.lines, {}, school.plan_valid_until);
    const id = await insertInvoice({
      school, description: 'As per quotation ' + q.quote_number, fig, dueDate: BL.addDays(istToday(), cfg.dueDays),
      notes: q.notes, source: 'quotation', termStart, termEnd, quoteId: q.id,
    });
    await sql`UPDATE vendor_quotes SET status = 'accepted', school_id = ${schoolId}, converted_invoice_id = ${id}, updated_at = NOW(3) WHERE id = ${q.id}`;
    // What was agreed on the quotation now becomes the school's terms, so every yearly renewal follows it.
    const terms = BL.cleanQuoteTerms(q.terms);
    if (terms) {
      const ex = await finalizeExtras(terms.extras, null, terms.plan, terms.addons, null);
      await sql`UPDATE schools SET plan_type = ${terms.plan}, plan_students = ${terms.students != null ? terms.students : school.plan_students}, plan_addons = ${JSON.stringify(terms.addons)}, billing_extras = ${JSON.stringify(ex)} WHERE id = ${schoolId}`;
    }
    return res.status(201).json(shapeInvoice((await sql`SELECT * FROM vendor_invoices WHERE id = ${id}`)[0]));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('convert quote error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Creates one invoice per eligible school for a billing period (defaults to the current calendar month, "YYYY-MM").
// Monthly schools get one every period. Yearly schools get one when their plan is within 45 days of ending (or, for a
// school with no dates yet, roughly 12 months after the last one). One-time or unset cycles are skipped: invoice those
// from a quotation or by hand.
app.post('/api/invoices/generate', async (req, res) => {
  try {
    const period = (req.body && req.body.period) || istToday().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(period)) return res.status(400).json({ error: 'period must look like YYYY-MM.' });
    const { cfg } = await getBillingSettings();
    const schools = await sql`SELECT * FROM schools WHERE billing_cycle IN ('monthly', 'annual') AND billing_amount IS NOT NULL AND billing_amount > 0`;
    const created = [], skipped = [];
    const periodStart = period + '-01';
    const periodEnd = BL.addDays(BL.isoDay(new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 1))), -1);
    for (const school of schools) {
      const already = await sql`SELECT id FROM vendor_invoices WHERE school_id = ${school.id} AND billing_period = ${period} AND status <> 'cancelled' LIMIT 1`;
      if (already.length) { skipped.push({ schoolId: school.id, name: school.name, reason: 'already billed for this period' }); continue; }
      let termStart = periodStart, termEnd = periodEnd;
      if (school.billing_cycle === 'annual') {
        const valid = dayStr(school.plan_valid_until);
        if (valid) {
          if (valid > BL.addDays(periodEnd, 45)) { skipped.push({ schoolId: school.id, name: school.name, reason: 'not due yet (plan runs to ' + valid + ')' }); continue; }
          ({ termStart, termEnd } = BL.nextTerm({ planValidUntil: valid, today: periodStart }));
        } else {
          const last = await sql`SELECT created_at FROM vendor_invoices WHERE school_id = ${school.id} AND source IN ('generated', 'renewal') AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 1`;
          const anchor = last.length ? new Date(last[0].created_at) : (school.onboarded_date ? new Date(school.onboarded_date) : null);
          if (anchor && (new Date(periodStart).getTime() - anchor.getTime()) / 86400000 < 330) { skipped.push({ schoolId: school.id, name: school.name, reason: 'not due yet (annual)' }); continue; }
          termEnd = BL.termEndForYear(periodStart);
        }
        const dup = await sql`SELECT invoice_number FROM vendor_invoices WHERE school_id = ${school.id} AND term_start = ${termStart} AND status <> 'cancelled' LIMIT 1`;
        if (dup.length) { skipped.push({ schoolId: school.id, name: school.name, reason: 'term already invoiced (' + dup[0].invoice_number + ')' }); continue; }
      }
      const amount = Number(school.billing_amount);
      const description = `${school.billing_plan ? school.billing_plan + ' — ' : ''}${school.billing_cycle === 'annual' ? 'Annual' : 'Monthly'} billing for ${period}`;
      const fig = figures({ lines: [{ kind: 'subscription', description, qty: 1, rate: amount }], cfg });
      const dueDate = BL.addDays(periodStart, cfg.dueDays);
      const id = await insertInvoice({ school, description, fig, dueDate, source: 'generated', billingPeriod: period, termStart, termEnd });
      const inv = (await sql`SELECT invoice_number FROM vendor_invoices WHERE id = ${id}`)[0];
      created.push({ schoolId: school.id, name: school.name, invoiceNumber: inv.invoice_number, amount: fig.totals.total });
    }
    return res.status(201).json({ period, created, skipped });
  } catch (err) {
    console.error('generate invoices error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.delete('/api/invoices/:id', async (req, res) => {
  try {
    const paid = await sql`SELECT 1 AS x FROM vendor_payments WHERE invoice_id = ${req.params.id} LIMIT 1`;
    if (paid.length) return res.status(409).json({ error: 'This invoice has payments with receipts. Delete the payments first (or cancel the invoice).' });
    const inv = (await sql`SELECT school_id FROM vendor_invoices WHERE id = ${req.params.id}`)[0];
    await sql`UPDATE vendor_quotes SET converted_invoice_id = NULL, status = 'sent' WHERE converted_invoice_id = ${req.params.id}`;
    await sql`DELETE FROM vendor_invoices WHERE id = ${req.params.id}`;
    if (inv && inv.school_id) await refreshPlanValidity(inv.school_id);
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('delete invoice error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Money still owed is what is left on each invoice (total minus payments received), not the whole invoice;
// "collected this month" is cash actually received this month.
app.get('/api/billing/summary', async (req, res) => {
  try {
    const rows = await sql`SELECT status, total_amount, amount, paid_amount, due_date FROM vendor_invoices WHERE status IN ('pending', 'partial')`;
    const today = istToday();
    let outstandingTotal = 0, overdueTotal = 0, overdueCount = 0;
    for (const r of rows) {
      const total = r.total_amount != null ? Number(r.total_amount) : Number(r.amount);
      const bal = BL.r2(Math.max(0, total - (Number(r.paid_amount) || 0)));
      outstandingTotal += bal;
      if (r.due_date && dayStr(r.due_date) < today) { overdueTotal += bal; overdueCount++; }
    }
    const month = today.slice(0, 7);
    const pay = await sql`SELECT COALESCE(SUM(amount), 0) AS s FROM vendor_payments WHERE DATE_FORMAT(paid_on, '%Y-%m') = ${month}`;
    const count = await sql`SELECT COUNT(*)::int AS n FROM vendor_invoices`;
    return res.status(200).json({
      outstandingTotal: BL.r2(outstandingTotal), overdueTotal: BL.r2(overdueTotal), overdueCount, collectedThisMonth: BL.r2(pay[0].s), invoiceCount: count[0].n,
    });
  } catch (err) {
    console.error('billing summary error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Billing details printed on a school's invoices (address, GSTIN) and its plan end date, which can be set by hand.
app.put('/api/schools/:id/billing-info', async (req, res) => {
  try {
    const b = req.body || {};
    const cur = (await sql`SELECT * FROM schools WHERE id = ${req.params.id}`)[0];
    if (!cur) return res.status(404).json({ error: 'School not found.' });
    const valid = b.planValidUntil !== undefined ? (b.planValidUntil && isDay(b.planValidUntil) ? b.planValidUntil : null) : dayStr(cur.plan_valid_until);
    const addr = b.billingAddress !== undefined ? (String(b.billingAddress || '').trim().slice(0, 500) || null) : cur.billing_address;
    const gstin = b.schoolGstin !== undefined ? (String(b.schoolGstin || '').trim().toUpperCase().slice(0, 20) || null) : cur.school_gstin;
    await sql`UPDATE schools SET plan_valid_until = ${valid}, billing_address = ${addr}, school_gstin = ${gstin} WHERE id = ${req.params.id}`;
    return res.status(200).json(shapeSchool((await sql`SELECT * FROM schools WHERE id = ${req.params.id}`)[0], 0));
  } catch (err) {
    console.error('billing-info error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Expenses (SVM EdTech's own running costs) ----------
function shapeExpense(row) {
  return {
    id: row.id,
    description: row.description,
    category: row.category,
    amount: Number(row.amount),
    currency: row.currency,
    expenseDate: row.expense_date,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

app.get('/api/expenses', async (req, res) => {
  try {
    const { from, to } = req.query || {};
    let rows;
    if (from && to) {
      rows = await sql`SELECT * FROM vendor_expenses WHERE expense_date >= ${from} AND expense_date <= ${to} ORDER BY expense_date DESC`;
    } else {
      rows = await sql`SELECT * FROM vendor_expenses ORDER BY expense_date DESC`;
    }
    return res.status(200).json(rows.map(shapeExpense));
  } catch (err) {
    console.error('list expenses error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/expenses', async (req, res) => {
  try {
    const { description, category, amount, currency, expenseDate, notes } = req.body || {};
    if (!description || !String(description).trim()) return res.status(400).json({ error: 'Description is required.' });
    if (amount == null || isNaN(Number(amount)) || Number(amount) <= 0) return res.status(400).json({ error: 'A positive amount is required.' });
    const id = 'exp_' + crypto.randomBytes(8).toString('hex');
    await sql`
      INSERT INTO vendor_expenses (id, description, category, amount, currency, expense_date, notes)
      VALUES (${id}, ${String(description).trim()}, ${category || null}, ${Number(amount)}, ${currency || 'INR'}, ${expenseDate || new Date().toISOString().slice(0,10)}, ${notes || null})
    `;
    const rows = await sql`SELECT * FROM vendor_expenses WHERE id = ${id}`;
    return res.status(201).json(shapeExpense(rows[0]));
  } catch (err) {
    console.error('create expense error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.put('/api/expenses/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await sql`SELECT * FROM vendor_expenses WHERE id = ${id}`;
    if (!existing.length) return res.status(404).json({ error: 'Expense not found.' });
    const cur = existing[0];
    const { description, category, amount, currency, expenseDate, notes } = req.body || {};
    await sql`
      UPDATE vendor_expenses SET
        description = ${description != null && description !== '' ? description : cur.description},
        category = ${category != null ? category : cur.category},
        amount = ${amount != null && amount !== '' ? Number(amount) : cur.amount},
        currency = ${currency != null ? currency : cur.currency},
        expense_date = ${expenseDate != null ? expenseDate : cur.expense_date},
        notes = ${notes != null ? notes : cur.notes}
      WHERE id = ${id}
    `;
    const rows = await sql`SELECT * FROM vendor_expenses WHERE id = ${id}`;
    return res.status(200).json(shapeExpense(rows[0]));
  } catch (err) {
    console.error('update expense error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.delete('/api/expenses/:id', async (req, res) => {
  try {
    await sql`DELETE FROM vendor_expenses WHERE id = ${req.params.id}`;
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('delete expense error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Accounting summary (income actually collected, expenses, net cash) ----------
app.get('/api/accounting/summary', async (req, res) => {
  try {
    // Income = money actually received, without the GST part (GST collected belongs to the government, not to income).
    const payRows = await sql`
      SELECT p.amount, p.paid_on, i.amount AS taxable, i.total_amount AS total FROM vendor_payments p JOIN vendor_invoices i ON i.id = p.invoice_id`;
    const expenseRows = await sql`SELECT amount, expense_date FROM vendor_expenses`;
    const incomePart = r => { const tot = Number(r.total) || 0; return tot > 0 ? Number(r.amount) * (Number(r.taxable) / tot) : Number(r.amount); };
    let incomeCollected = 0, gstCollected = 0;
    for (const r of payRows) { const inc = incomePart(r); incomeCollected += inc; gstCollected += Number(r.amount) - inc; }
    incomeCollected = BL.r2(incomeCollected); gstCollected = BL.r2(gstCollected);
    let expensesTotal = 0;
    for (const r of expenseRows) expensesTotal += Number(r.amount) || 0;
    const netCashPosition = BL.r2(incomeCollected - expensesTotal);

    const months = [];
    const now = new Date();
    for (let i = 11; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      months.push(d.toISOString().slice(0, 7));
    }
    const byMonth = Object.fromEntries(months.map(m => [m, { month: m, income: 0, expenses: 0 }]));
    for (const r of payRows) {
      const m = String(r.paid_on instanceof Date ? r.paid_on.toISOString() : r.paid_on).slice(0, 7);
      if (byMonth[m]) byMonth[m].income += incomePart(r);
    }
    for (const r of expenseRows) {
      const m = String(r.expense_date instanceof Date ? r.expense_date.toISOString() : r.expense_date).slice(0, 7);
      if (byMonth[m]) byMonth[m].expenses += Number(r.amount) || 0;
    }
    const monthly = months.map(m => ({ month: m, income: BL.r2(byMonth[m].income), expenses: BL.r2(byMonth[m].expenses), net: BL.r2(byMonth[m].income - byMonth[m].expenses) }));

    return res.status(200).json({ incomeCollected, gstCollected, expensesTotal, netCashPosition, monthly });
  } catch (err) {
    console.error('accounting summary error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Support Queries (inquiries FROM schools, or logged by the vendor) ----------
function shapeQuery(row) {
  return {
    id: row.id,
    schoolId: row.school_id,
    subject: row.subject,
    message: row.message,
    priority: row.priority,
    status: row.status,
    type: row.type || 'support',
    source: row.source,
    replies: row.replies || [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
  };
}

app.get('/api/queries', async (req, res) => {
  try {
    const { schoolId, status, type } = req.query || {};
    let rows;
    if (schoolId && status) {
      rows = await sql`SELECT * FROM vendor_queries WHERE school_id = ${schoolId} AND status = ${status} ORDER BY created_at DESC`;
    } else if (schoolId) {
      rows = await sql`SELECT * FROM vendor_queries WHERE school_id = ${schoolId} ORDER BY created_at DESC`;
    } else if (status) {
      rows = await sql`SELECT * FROM vendor_queries WHERE status = ${status} ORDER BY created_at DESC`;
    } else {
      rows = await sql`SELECT * FROM vendor_queries ORDER BY created_at DESC`;
    }
    // Filtered in JS rather than added as another SQL branch above — the
    // query volume a single vendor deals with never justifies the extra
    // combinatorial WHERE clauses.
    if (type) rows = rows.filter(r => (r.type || 'support') === type);
    return res.status(200).json(rows.map(shapeQuery));
  } catch (err) {
    console.error('list queries error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/queries', async (req, res) => {
  try {
    const { schoolId, subject, message, priority, type } = req.body || {};
    if (!schoolId) return res.status(400).json({ error: 'schoolId is required.' });
    if (!subject || !String(subject).trim()) return res.status(400).json({ error: 'Subject is required.' });
    const school = await sql`SELECT id FROM schools WHERE id = ${schoolId}`;
    if (!school.length) return res.status(404).json({ error: 'School not found.' });
    const id = 'qry_' + crypto.randomBytes(8).toString('hex');
    await sql`
      INSERT INTO vendor_queries (id, school_id, subject, message, priority, source, type)
      VALUES (${id}, ${schoolId}, ${String(subject).trim()}, ${message || null}, ${priority || 'normal'}, 'manual', ${type === 'customization' ? 'customization' : 'support'})
    `;
    const rows = await sql`SELECT * FROM vendor_queries WHERE id = ${id}`;
    return res.status(201).json(shapeQuery(rows[0]));
  } catch (err) {
    console.error('create query error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.put('/api/queries/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await sql`SELECT * FROM vendor_queries WHERE id = ${id}`;
    if (!existing.length) return res.status(404).json({ error: 'Query not found.' });
    const cur = existing[0];
    const { status, priority, replyMessage, type } = req.body || {};
    let replies = Array.isArray(cur.replies) ? cur.replies.slice() : [];
    if (replyMessage && String(replyMessage).trim()) {
      replies.push({
        by: (req.authAdmin && req.authAdmin.name) || 'Vendor',
        message: String(replyMessage).trim(),
        at: new Date().toISOString(),
      });
    }
    const finalStatus = status != null ? status : cur.status;
    const resolvedAt = (finalStatus === 'resolved' || finalStatus === 'closed')
      ? (cur.resolved_at || new Date().toISOString())
      : null;
    await sql`
      UPDATE vendor_queries SET
        status = ${finalStatus},
        priority = ${priority != null ? priority : cur.priority},
        type = ${type === 'support' || type === 'customization' ? type : cur.type},
        replies = ${JSON.stringify(replies)},
        updated_at = NOW(3),
        resolved_at = ${resolvedAt}
      WHERE id = ${id}
    `;
    const rows = await sql`SELECT * FROM vendor_queries WHERE id = ${id}`;
    return res.status(200).json(shapeQuery(rows[0]));
  } catch (err) {
    console.error('update query error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Clear every support query already Resolved or Closed in one go.
app.post('/api/queries/delete-done', async (req, res) => {
  try {
    const rows = await sql`SELECT id FROM vendor_queries WHERE status IN ('resolved', 'closed')`;
    await sql`DELETE FROM vendor_queries WHERE status IN ('resolved', 'closed')`;
    return res.status(200).json({ ok: true, deleted: rows.length });
  } catch (err) {
    console.error('clear done queries error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.delete('/api/queries/:id', async (req, res) => {
  try {
    await sql`DELETE FROM vendor_queries WHERE id = ${req.params.id}`;
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('delete query error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// A school's own ERP can optionally submit an inquiry the same opt-in way it
// sends heartbeats/errors — see reporting-client/vendor-reporting.js's
// reportVendorQuery(). Authenticates with that school's schoolId+apiKey, the
// same narrow credential the other ingest routes use.
app.post('/api/ingest/query', async (req, res) => {
  try {
    const school = await authenticateSchool(req, res);
    if (!school) return;
    const { subject, message, priority, type } = req.body || {};
    if (!subject || !String(subject).trim()) return res.status(400).json({ error: 'subject is required.' });
    const id = 'qry_' + crypto.randomBytes(8).toString('hex');
    const safeType = ['support', 'customization'].includes(type) ? type : 'support';
    await sql`
      INSERT INTO vendor_queries (id, school_id, subject, message, priority, source, type)
      VALUES (${id}, ${school.id}, ${String(subject).trim().slice(0, 300)}, ${String(message || '').slice(0, 4000)}, ${priority || 'normal'}, 'api', ${safeType})
    `;
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('query ingest error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Leads (demo requests / enquiries from the marketing site) ----------
function shapeLead(row) {
  return {
    id: row.id,
    schoolName: row.school_name,
    contactName: row.contact_name,
    email: row.email,
    phone: row.phone,
    message: row.message,
    status: row.status,
    source: row.source,
    kind: row.kind || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Submitted straight from the public marketing site, no login of any kind —
// see the CORS/body-limit setup near the top of this file. Deliberately
// asks for very little (just enough to call someone back) so the form stays
// low-friction for someone who's only curious.
const leadHits = new Map();   // ip -> [timestamps]; at most 5 enquiries per hour from one address
// Public, read-only: the schools the vendor has ticked "Show on website" for.
// Returns only a display name, an optional place line and the school's public
// website — never ids, contacts, ERP addresses, keys or anything billing-related.
app.get('/api/public/schools', async (req, res) => {
  try {
    const rows = await sql`
      SELECT name, website_place, website_url FROM schools
      WHERE show_on_website = true AND access_suspended = false
      ORDER BY onboarded_date IS NULL, onboarded_date ASC, created_at ASC
    `;
    res.set('Cache-Control', 'public, max-age=300');
    return res.status(200).json(rows.map(r => {
      const out = { name: r.name };
      if (r.website_place) out.place = r.website_place;
      if (r.website_url && /^https?:\/\//i.test(r.website_url)) out.url = r.website_url;
      return out;
    }));
  } catch (err) {
    console.error('public schools error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Marketing-site visitor counter ----------
// svmedtech.com calls POST once per browser per day and GET to show the total. Only a per-day number is kept
// (no IP, no cookie). Obvious bots are ignored and one address adds at most 3 visits an hour. The total is
// sent to the site from the first visit; set VISIT_COUNT_MIN on the server to hold it back until a larger number.
const VISIT_COUNT_MIN = (process.env.VISIT_COUNT_MIN !== undefined && process.env.VISIT_COUNT_MIN !== '' && Number.isFinite(Number(process.env.VISIT_COUNT_MIN))) ? Math.max(0, Number(process.env.VISIT_COUNT_MIN)) : 0;
const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|preview|monitor|curl|wget|python|axios|java\//i;
const visitHits = new Map();   // ip -> [timestamps]
async function siteVisitTotal() {
  const rows = await sql`SELECT COALESCE(SUM(n), 0) AS t FROM site_visits`;
  return Number(rows && rows[0] && rows[0].t) || 0;
}
function visitReply(total) { return (total >= VISIT_COUNT_MIN && total > 0) ? { show: true, total } : { show: false }; }
app.get('/api/public/visits', async (req, res) => {
  try { res.set('Cache-Control', 'public, max-age=60'); return res.json(visitReply(await siteVisitTotal())); }
  catch (err) { return res.json({ show: false }); }
});
app.post('/api/public/visit', async (req, res) => {
  try {
    const ua = String(req.headers['user-agent'] || '');
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = fwd || req.socket.remoteAddress || 'unknown';
    const now = Date.now(), hits = (visitHits.get(ip) || []).filter(t => now - t < 3600000);
    if (!ua || BOT_UA.test(ua) || hits.length >= 3) return res.json(visitReply(await siteVisitTotal()));
    hits.push(now); visitHits.set(ip, hits);
    if (visitHits.size > 5000) visitHits.clear();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);   // India date
    await sql`INSERT INTO site_visits (day, n) VALUES (${day}, 1) ON DUPLICATE KEY UPDATE n = n + 1`;
    return res.json(visitReply(await siteVisitTotal()));
  } catch (err) { return res.json({ show: false }); }
});

app.post('/api/public/leads', async (req, res) => {
  try {
    const { schoolName, contactName, email, phone, message, website, kind } = req.body || {};
    // Hidden "website" field: people never see it, bots fill it. Pretend success and store nothing.
    if (website) return res.status(201).json({ ok: true });
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = fwd || req.socket.remoteAddress || 'unknown';
    const nowMs = Date.now(), hits = (leadHits.get(ip) || []).filter(t => nowMs - t < 3600000);
    if (hits.length >= 5) return res.status(429).json({ error: 'Too many requests. Please call or WhatsApp us on 7780204177.' });
    hits.push(nowMs); leadHits.set(ip, hits);
    if (leadHits.size > 5000) leadHits.clear();
    if (!contactName || !String(contactName).trim()) {
      return res.status(400).json({ error: 'Your name is required.' });
    }
    if ((!email || !String(email).trim()) && (!phone || !String(phone).trim())) {
      return res.status(400).json({ error: 'An email or phone number is required so we can get back to you.' });
    }
    const id = 'lead_' + crypto.randomBytes(8).toString('hex');
    await sql`
      INSERT INTO vendor_leads (id, school_name, contact_name, email, phone, message, source, kind)
      VALUES (
        ${id}, ${schoolName ? String(schoolName).trim().slice(0, 200) : null},
        ${String(contactName).trim().slice(0, 200)},
        ${email ? String(email).trim().slice(0, 200) : null},
        ${phone ? String(phone).trim().slice(0, 40) : null},
        ${message ? String(message).trim().slice(0, 4000) : null},
        'website', ${cleanKind(kind)}
      )
    `;
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('create lead error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.get('/api/leads', async (req, res) => {
  try {
    const { status } = req.query || {};
    const rows = status
      ? await sql`SELECT * FROM vendor_leads WHERE status = ${status} ORDER BY created_at DESC`
      : await sql`SELECT * FROM vendor_leads ORDER BY created_at DESC`;
    return res.status(200).json(rows.map(shapeLead));
  } catch (err) {
    console.error('list leads error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.put('/api/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await sql`SELECT * FROM vendor_leads WHERE id = ${id}`;
    if (!existing.length) return res.status(404).json({ error: 'Lead not found.' });
    const { status, kind } = req.body || {};
    const validStatuses = ['new', 'contacted', 'closed'];
    const finalStatus = validStatuses.includes(status) ? status : existing[0].status;
    const finalKind = kind !== undefined ? cleanKind(kind) : existing[0].kind;   // retag a lead: school / junior college / degree college
    await sql`UPDATE vendor_leads SET status = ${finalStatus}, kind = ${finalKind}, updated_at = NOW(3) WHERE id = ${id}`;
    const rows = await sql`SELECT * FROM vendor_leads WHERE id = ${id}`;
    return res.status(200).json(shapeLead(rows[0]));
  } catch (err) {
    console.error('update lead error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Clear every lead already marked Closed (attended) in one go, so the list doesn't pile up.
app.post('/api/leads/delete-closed', async (req, res) => {
  try {
    const rows = await sql`SELECT id FROM vendor_leads WHERE status = 'closed'`;
    await sql`DELETE FROM vendor_leads WHERE status = 'closed'`;
    return res.status(200).json({ ok: true, deleted: rows.length });
  } catch (err) {
    console.error('clear closed leads error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.delete('/api/leads/:id', async (req, res) => {
  try {
    await sql`DELETE FROM vendor_leads WHERE id = ${req.params.id}`;
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('delete lead error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Support Login (troubleshooting access into a school's ERP) ----------
// Issues a short-lived, signed token the vendor can use to open a school's
// ERP with a temporary support session — for troubleshooting, without ever
// needing that school's own admin password. The token is verified on the
// ERP side by the companion reporting-client/vendor-support-login.js
// snippet (opt-in per school, same as the reporting client). Every issuance
// is written to vendor_support_logins as an audit trail, since this is a
// meaningfully sensitive capability.
const SUPPORT_LOGIN_TTL_MS = 10 * 60 * 1000; // 10 minutes

function signSupportLoginToken(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

app.post('/api/schools/:id/support-login', async (req, res) => {
  if (!req.authAdmin) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const rows = await sql`SELECT * FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    const school = rows[0];
    if (!school.erp_url) return res.status(400).json({ error: 'This school has no ERP URL on file yet — add one from Edit School first.' });
    const now = Date.now();
    const payload = {
      schoolId: school.id,
      adminId: req.authAdmin.id,
      adminName: req.authAdmin.name,
      iat: now,
      exp: now + SUPPORT_LOGIN_TTL_MS,
    };
    const token = signSupportLoginToken(payload, school.api_key);
    const auditId = 'spl_' + crypto.randomBytes(8).toString('hex');
    await sql`
      INSERT INTO vendor_support_logins (id, school_id, admin_id, admin_name, expires_at)
      VALUES (${auditId}, ${school.id}, ${req.authAdmin.id}, ${req.authAdmin.name}, ${new Date(payload.exp).toISOString()})
    `;
    const base = String(school.erp_url).replace(/\/$/, '');
    const url = `${base}/api/vendor-support-login?token=${encodeURIComponent(token)}`;
    return res.status(200).json({ url, expiresAt: new Date(payload.exp).toISOString() });
  } catch (err) {
    console.error('support login error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Reset School Data (hard wipe) ----------
// The most destructive button in this whole dashboard — for a school that
// filled in demo/test data during onboarding and wants a clean slate, not
// for anything else. It deletes every student, staff member, attendance
// record, payment, exam result, certificate, message, and similar row in
// that school's own database, permanently — see the long comment on
// POST /api/vendor/wipe-data in that school's own server.js for exactly
// what is and isn't touched (short version: logins and branding survive).
//
// Two things stand between a click and an actual wipe, on top of the
// browser-side confirmation modal: re-entering YOUR OWN password (proves
// it's really you at the keyboard, not a stray click or someone who found
// your unlocked laptop) and typing the school's name back exactly (proves
// you have the right school selected — there is no "undo school" once
// this runs). The school's ERP independently re-checks its own name too,
// so a mismatch here can never be the only thing standing in the way.
//
// The wiped school's own server takes a full backup of every row right
// before deleting it and hands that back in the response — this route
// relays it straight through unmodified so the browser can offer it as an
// immediate download; this dashboard does not keep a copy of it anywhere.
app.post('/api/schools/:id/wipe-data', async (req, res) => {
  if (!req.authAdmin) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const { vendorPassword, confirmSchoolName } = req.body || {};
    if (!vendorPassword) return res.status(400).json({ error: 'Re-enter your password to confirm.' });
    if (!confirmSchoolName || !String(confirmSchoolName).trim()) return res.status(400).json({ error: "Type the school's exact name to confirm." });
    const adminRows = await sql`SELECT * FROM vendor_admins WHERE id = ${req.authAdmin.id}`;
    if (!adminRows.length) return res.status(401).json({ error: 'Not logged in.' });
    const admin = adminRows[0];
    const passwordOk = await bcrypt.compare(String(vendorPassword), admin.password || '');
    if (!passwordOk) return res.status(401).json({ error: 'Incorrect password — nothing was wiped.' });
    const rows = await sql`SELECT * FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    const school = rows[0];
    if (String(confirmSchoolName).trim() !== String(school.name).trim()) {
      return res.status(400).json({ error: "That doesn't match this school's name exactly — nothing was wiped." });
    }
    if (!school.erp_url) return res.status(400).json({ error: 'This school has no ERP URL on file yet — add one from Edit School first.' });
    const base = String(school.erp_url).replace(/\/+$/, '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    let upstream, text;
    try {
      upstream = await fetch(base + '/api/vendor/wipe-data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vendor-Api-Key': school.api_key },
        body: JSON.stringify({ confirmSchoolName: school.name, vendorAdminName: req.authAdmin.name }),
        signal: controller.signal,
      });
      text = await upstream.text();
    } finally {
      clearTimeout(timeout);
    }
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!upstream.ok || !data || !data.ok) {
      return res.status(502).json({ error: (data && data.error) || "That school's ERP rejected the wipe request." });
    }
    const auditId = 'wipe_' + crypto.randomBytes(8).toString('hex');
    await sql`
      INSERT INTO vendor_wipe_actions (id, school_id, admin_id, admin_name, counts)
      VALUES (${auditId}, ${school.id}, ${req.authAdmin.id}, ${req.authAdmin.name}, ${JSON.stringify(data.counts || {})}::jsonb)
    `;
    return res.status(200).json({ ok: true, wipedAt: data.wipedAt, counts: data.counts, backup: data.backup });
  } catch (err) {
    console.error('wipe data error:', err);
    if (err.name === 'AbortError') return res.status(504).json({ error: "That school's ERP took too long to respond — check there directly before trying again." });
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Fired once a day by an external Render Cron Job (see README-DEPLOY for
// the schedule) — deliberately not a logged-in vendor admin, since nobody's
// meant to be sitting at a keyboard for this. Authenticated by its own
// CRON_SECRET env var instead of a session cookie, exempted above in
// PUBLIC_API_ROUTES. Runs every school that has an ERP URL on file, one at
// a time — one school's failure (ERP asleep, wrong key, etc.) is recorded
// and skipped, never allowed to stop the rest of the fleet from backing up.
app.post('/api/cron/run-backups', async (req, res) => {
  const secret = req.headers['x-cron-secret'];
  if (!process.env.CRON_SECRET || !secret || secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Invalid or missing cron secret.' });
  }
  try {
    const schools = await sql`SELECT * FROM schools WHERE erp_url IS NOT NULL AND erp_url != ''`;
    const results = [];
    const isSunday = new Date(Date.now() + 5.5 * 3600 * 1000).getUTCDay() === 0;
    for (const school of schools) {
      // Starter and Basic get a weekly backup (Sundays); Core and above get one every night.
      if (BL.isTier(school.plan_type) && BL.TIER_FEATURES[school.plan_type].backups === 'weekly' && !isSunday) { results.push({ schoolId: school.id, schoolName: school.name, ok: true, skipped: 'weekly plan' }); continue; }
      const result = await runBackupForSchool(school);
      results.push({ schoolId: school.id, schoolName: school.name, ok: result.ok, error: result.error });
    }
    let renewals = [];
    try { renewals = await runAutoRenewals(); } catch (e) { console.error('auto renewals error:', e); }
    return res.status(200).json({ ok: true, ranAt: new Date().toISOString(), schoolCount: schools.length, results, renewals });
  } catch (err) {
    console.error('run-backups cron error:', err);
    return res.status(500).json({ error: 'Something went wrong running scheduled backups.' });
  }
});

// A vendor admin clicking "Back Up Now" for one school, outside the daily
// schedule — same runBackupForSchool as the cron route above, so the two
// can never behave differently.
app.post('/api/schools/:id/backups/run-now', async (req, res) => {
  if (!req.authAdmin) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const rows = await sql`SELECT * FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    const result = await runBackupForSchool(rows[0]);
    if (!result.ok) return res.status(502).json({ error: result.error || 'Backup failed.' });
    return res.status(200).json({ ok: true, id: result.id, counts: result.counts, sizeBytes: result.sizeBytes });
  } catch (err) {
    console.error('run-now backup error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// List (metadata only — no backup_data, so this stays fast and light even
// with 14 backups on file) for the Backups modal.
app.get('/api/schools/:id/backups', async (req, res) => {
  if (!req.authAdmin) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const rows = await sql`
      SELECT id, created_at, ok, error, counts, size_bytes FROM vendor_backups
      WHERE school_id = ${req.params.id} ORDER BY created_at DESC LIMIT 50
    `;
    return res.status(200).json(rows.map(r => ({
      id: r.id, createdAt: r.created_at, ok: r.ok, error: r.error, counts: r.counts, sizeBytes: r.size_bytes,
    })));
  } catch (err) {
    console.error('list backups error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// Streams one stored backup back down as a downloadable JSON file.
app.get('/api/schools/:id/backups/:backupId/download', async (req, res) => {
  if (!req.authAdmin) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const rows = await sql`
      SELECT * FROM vendor_backups WHERE id = ${req.params.backupId} AND school_id = ${req.params.id}
    `;
    if (!rows.length || !rows[0].backup_data) return res.status(404).json({ error: 'Backup not found.' });
    const schoolRows = await sql`SELECT name FROM schools WHERE id = ${req.params.id}`;
    const schoolName = (schoolRows[0] && schoolRows[0].name) || 'school';
    const dateStr = new Date(rows[0].created_at).toISOString().slice(0, 10);
    const filename = `${schoolName.replace(/[^a-z0-9]+/gi, '-')}-backup-${dateStr}.json`;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(JSON.stringify(rows[0].backup_data));
  } catch (err) {
    console.error('download backup error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.get('/api/schools/:id/wipe-actions', async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM vendor_wipe_actions WHERE school_id = ${req.params.id} ORDER BY created_at DESC LIMIT 50`;
    return res.status(200).json(rows.map(r => ({
      id: r.id, adminName: r.admin_name, counts: r.counts, createdAt: r.created_at,
    })));
  } catch (err) {
    console.error('list wipe actions error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Deploy history & one-click rollback ----------
// The safety net for a customization: see what's actually running on a
// school's ERP or website, and undo the last deploy in one click if it
// breaks something — entirely through Render's own API, so it can never
// touch that school's database.
app.get('/api/schools/:id/deploys', async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    const school = rows[0];
    if (!school.render_service_id) {
      return res.status(400).json({ error: "This school has no Render Service ID on file yet — add one from Edit School (it's the srv-... id in that service's own Render dashboard URL)." });
    }
    const list = await renderApi(`/services/${encodeURIComponent(school.render_service_id)}/deploys?limit=15`);
    const deploys = (Array.isArray(list) ? list : []).map(d => {
      const deploy = (d && d.deploy) || d || {};
      return {
        id: deploy.id,
        status: deploy.status,
        trigger: deploy.trigger,
        commitId: deploy.commit && deploy.commit.id,
        commitMessage: deploy.commit && deploy.commit.message,
        createdAt: deploy.createdAt,
        finishedAt: deploy.finishedAt,
      };
    });
    return res.status(200).json(deploys);
  } catch (err) {
    console.error('list deploys error:', err);
    if (err.code === 'RENDER_NOT_CONFIGURED') return res.status(400).json({ error: err.message });
    return res.status(502).json({ error: 'Could not reach Render — ' + err.message });
  }
});

app.post('/api/schools/:id/deploys/:deployId/rollback', async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    const school = rows[0];
    if (!school.render_service_id) {
      return res.status(400).json({ error: 'This school has no Render Service ID on file yet — add one from Edit School first.' });
    }
    const targetRaw = await renderApi(`/services/${encodeURIComponent(school.render_service_id)}/deploys/${encodeURIComponent(req.params.deployId)}`);
    const target = (targetRaw && targetRaw.deploy) || targetRaw || {};
    const commitId = target.commit && target.commit.id;
    if (!commitId) return res.status(400).json({ error: 'Could not find a commit on that deploy to roll back to.' });
    const createdRaw = await renderApi(`/services/${encodeURIComponent(school.render_service_id)}/deploys`, {
      method: 'POST',
      body: JSON.stringify({ commitId }),
    });
    const created = (createdRaw && createdRaw.deploy) || createdRaw || {};
    const auditId = 'dpa_' + crypto.randomBytes(8).toString('hex');
    await sql`
      INSERT INTO vendor_deploy_actions (id, school_id, action, target_commit, target_message, admin_id, admin_name)
      VALUES (${auditId}, ${school.id}, 'rollback', ${commitId}, ${(target.commit && target.commit.message) || null}, ${req.authAdmin.id}, ${req.authAdmin.name})
    `;
    return res.status(200).json({ ok: true, newDeploy: created });
  } catch (err) {
    console.error('rollback error:', err);
    if (err.code === 'RENDER_NOT_CONFIGURED') return res.status(400).json({ error: err.message });
    return res.status(502).json({ error: "Render couldn't start that rollback (" + err.message + ") — you can always redeploy that same commit from that service's own page on Render instead." });
  }
});

// ---------- Public enquiries (from a school's own website) ----------
// Read-only, live view of a school's admission_inquiries — nothing is
// copied or cached here, so a school's own ERP is always the single source
// of truth. ?date=YYYY-MM-DD filters to enquiries submitted on that date;
// omit it to see everything (most recent first).
app.get('/api/schools/:id/inquiries', async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM schools WHERE id = ${req.params.id}`;
    if (!rows.length) return res.status(404).json({ error: 'School not found.' });
    const school = rows[0];
    const list = await schoolErpApi(school, '/api/vendor/admission-inquiries');
    let inquiries = Array.isArray(list) ? list : [];
    const date = req.query.date;
    if (date) inquiries = inquiries.filter(q => q.submittedDate === date);
    return res.status(200).json(inquiries);
  } catch (err) {
    console.error('list inquiries error:', err);
    if (err.code === 'ERP_NOT_CONFIGURED') return res.status(400).json({ error: err.message });
    if (err.status === 401) return res.status(400).json({ error: "This school's ERP rejected the vendor key — its VENDOR_API_KEY env var may not match this school's API key yet." });
    if (err.status === 404) return res.status(400).json({ error: "This school's ERP doesn't support enquiry sharing yet — it needs the small update that adds the /api/vendor/admission-inquiries route, then a redeploy." });
    return res.status(502).json({ error: "Could not reach this school's ERP — " + err.message });
  }
});

// ---------- Pre-deploy safety guardrail ----------
// Paste a diff or migration snippet before you push it — a plain text scan
// for SQL patterns that could destroy a school's existing data. Reads only
// the text you paste; it never opens a connection to any school's database.
const GUARDRAIL_PATTERNS = [
  { severity: 'critical', re: /\bDROP\s+(TABLE|COLUMN|DATABASE|SCHEMA)\b/i, note: 'DROP permanently deletes a table, column, database or schema — and everything in it.' },
  { severity: 'critical', re: /\bTRUNCATE\b/i, note: 'TRUNCATE wipes every row in a table.' },
  { severity: 'critical', re: /\bDELETE\s+FROM\s+\w+\s*(;|$)/im, note: 'DELETE FROM with no WHERE clause removes every row in the table.' },
  { severity: 'warning', re: /\bALTER\s+TABLE\b[^;]*\bALTER\s+COLUMN\b[^;]*\bTYPE\b/i, note: "Changing a column's type can silently truncate or reject existing values." },
  { severity: 'warning', re: /\bRENAME\s+(COLUMN|TABLE)\b/i, note: 'Renaming breaks any code that still refers to the old name — check every reference first.' },
  { severity: 'warning', re: /\bDROP\s+NOT\s+NULL\b|\bSET\s+NOT\s+NULL\b/i, note: 'Changing a NOT NULL constraint can reject existing rows or silently allow gaps.' },
];
app.post('/api/deploy-guardrail/scan', async (req, res) => {
  try {
    const text = String((req.body && req.body.text) || '');
    const lines = text.split('\n');
    const findings = [];
    lines.forEach((line, i) => {
      GUARDRAIL_PATTERNS.forEach(p => {
        if (p.re.test(line)) findings.push({ severity: p.severity, line: i + 1, snippet: line.trim().slice(0, 200), note: p.note });
      });
    });
    const safe = !findings.some(f => f.severity === 'critical');
    return res.status(200).json({ safe, findings });
  } catch (err) {
    console.error('guardrail scan error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.get('/api/support-logins', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 30, 200);
    const rows = await sql`
      SELECT sl.*, s.name AS school_name FROM vendor_support_logins sl
      JOIN schools s ON s.id = sl.school_id
      ORDER BY sl.created_at DESC LIMIT ${limit}
    `;
    return res.status(200).json(rows.map(r => ({
      id: r.id, schoolId: r.school_id, schoolName: r.school_name,
      adminName: r.admin_name, createdAt: r.created_at, expiresAt: r.expires_at,
    })));
  } catch (err) {
    console.error('list support logins error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Ingestion (called by each school's own server, not the vendor) ----------
// Each school's reporting client sends its OWN schoolId + apiKey (issued when
// that school was added to the registry above) — this is a completely
// separate credential from the vendor's login, scoped to exactly one row.
async function authenticateSchool(req, res) {
  const { schoolId, apiKey } = req.body || {};
  if (!schoolId || !apiKey) { res.status(400).json({ error: 'schoolId and apiKey are required.' }); return null; }
  const rows = await sql`SELECT * FROM schools WHERE id = ${schoolId}`;
  if (!rows.length || rows[0].api_key !== apiKey) { res.status(401).json({ error: 'Invalid schoolId or apiKey.' }); return null; }
  return rows[0];
}

app.post('/api/ingest/heartbeat', async (req, res) => {
  try {
    const school = await authenticateSchool(req, res);
    if (!school) return;
    const { meta } = req.body || {};
    await sql`
      UPDATE schools SET last_heartbeat_at = NOW(3), last_heartbeat_meta = ${meta ? JSON.stringify(meta) : null}
      WHERE id = ${school.id}
    `;
    // The ERP also says what kind of institute it is. A kind you chose yourself (kind_locked) is never overwritten.
    const reportedKind = cleanKind(meta && meta.kind);
    if (reportedKind && !school.kind_locked && reportedKind !== school.kind) await sql`UPDATE schools SET kind = ${reportedKind} WHERE id = ${school.id}`;
    // The school's ERP reports how many students are active right now; billing reads it from here.
    const reported = meta && meta.activeStudents != null ? parseInt(meta.activeStudents, 10) : NaN;
    if (!isNaN(reported) && reported >= 0 && reported <= 100000) {
      await sql`UPDATE schools SET reported_students = ${reported}, reported_students_at = NOW(3) WHERE id = ${school.id}`;
    }
    // Piggybacks the access-suspension flag — and, likewise, this school's
    // current Plan/Modules selection — on the heartbeat that's already on a
    // timer in every reporting-enabled school's vendor-reporting.js, rather
    // than adding new endpoints/timers just for this. `school` here is the
    // row as of the START of this request — neither suspension nor the plan
    // is changed by this route, only read, so neither is ever stale.
    return res.status(200).json({
      ok: true,
      accessSuspended: !!school.access_suspended,
      accessSuspendedReason: school.access_suspended_reason || null,
      planType: school.plan_type || null,
      planModules: school.plan_modules || [],
      planAddons: cleanAddons(school.plan_addons),
      planFeatures: BL.isTier(school.plan_type) ? BL.TIER_FEATURES[school.plan_type] : null,
      planValidUntil: school.plan_valid_until ? String(school.plan_valid_until instanceof Date ? school.plan_valid_until.toISOString() : school.plan_valid_until).slice(0, 10) : null,
    });
  } catch (err) {
    console.error('heartbeat ingest error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// The demo ERP (demo.svmedtech.com) reports each visitor who starts the live demo, so they land in the Leads tab.
// Same school-key check as the heartbeat. One lead per phone number: a repeat visit refreshes the note, never adds a duplicate.
app.post('/api/ingest/demo-lead', async (req, res) => {
  try {
    const school = await authenticateSchool(req, res);
    if (!school) return;
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 200), sch = String(b.school || '').trim().slice(0, 200);
    const phone = String(b.phone || '').replace(/[^0-9+]/g, '').slice(0, 20), message = String(b.message || '').trim().slice(0, 1000);
    if (!name || !phone) return res.status(400).json({ error: 'Name and phone are required.' });
    const tail = phone.slice(-10);
    // Which demo the visitor tried tells us what they are: the school demo, the junior college demo or the degree college demo.
    const leadKind = cleanKind(b.kind) || cleanKind(school.kind) || 'school';
    const found = await sql`SELECT id FROM vendor_leads WHERE source = 'demo' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ${tail} LIMIT 1`;
    if (found.length) {
      await sql`UPDATE vendor_leads SET message = ${message}, kind = ${leadKind}, updated_at = NOW(3) WHERE id = ${found[0].id}`;
      return res.status(200).json({ ok: true, repeat: true });
    }
    const id = 'lead_' + crypto.randomBytes(8).toString('hex');
    await sql`INSERT INTO vendor_leads (id, school_name, contact_name, phone, message, source, kind) VALUES (${id}, ${sch || null}, ${name}, ${phone}, ${message || null}, 'demo', ${leadKind})`;
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('demo lead ingest error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

app.post('/api/ingest/error', async (req, res) => {
  try {
    const school = await authenticateSchool(req, res);
    if (!school) return;
    const { message, stack, meta } = req.body || {};
    const id = 'err_' + crypto.randomBytes(8).toString('hex');
    await sql`
      INSERT INTO school_errors (id, school_id, message, stack, meta)
      VALUES (${id}, ${school.id}, ${String(message || '').slice(0, 2000)}, ${String(stack || '').slice(0, 8000)}, ${meta ? JSON.stringify(meta) : null})
    `;
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('error ingest error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Serve the dashboard itself ----------
app.use(express.static(path.join(__dirname, 'public')));
app.get(/.*/, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Vendor dashboard running on port ${PORT}`);
});
