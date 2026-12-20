# Moving the admin dashboard's data from Neon (Postgres) to GoDaddy MySQL

1. **Wake Neon once** (Neon > project vendor-school-erp-system must be running). In Neon's SQL Editor run, one query at a time, and save each result:
   `SELECT COALESCE(json_agg(t), '[]') FROM <table> t;` for every table in `TABLES_IN_ORDER` (migration/neon_json_to_mysql.mjs), and
   `SELECT last_value FROM vendor_invoice_seq; SELECT last_value FROM vendor_quote_seq; SELECT last_value FROM vendor_receipt_seq;`
2. Put them in one file shaped `{ "tables": { "schools": [...], ... }, "seq": { "invoice": N, "quote": N, "receipt": N } }`.
3. `node migration/neon_json_to_mysql.mjs neon-export.json import.sql`
4. Start the app once on GoDaddy (it creates the tables), then GoDaddy > Hosted Database > **Import SQL** > `import.sql`.
Nightly school backups (`vendor_backups`) are re-created by the daily backup job; copy them only if you need the old ones.
