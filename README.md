# SVM EdTech Admin

Private dashboard for SVM EdTech: schools, leads, billing, accounting, support queries and the vendor support login.
Node 22, Express, MySQL (GoDaddy Hosted Database). It used Neon Postgres before; see migration/README.md.

## Settings (GoDaddy > app > Settings > Secrets, in BOTH Preview and Publish)

| Name | What it is |
|---|---|
| DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME | The GoDaddy Hosted Database details (Settings > Hosted Database). Nothing else to set: GoDaddy supplies these itself, and the connection is encrypted by default (DB_SSL=false turns that off for a local test database) |
| CRON_SECRET | Copy from the old Render service, if it has one |
| MARKETING_SITE_ORIGIN | https://svmedtech.com,https://www.svmedtech.com (lets the website send enquiries into Leads) |
| RENDER_API_KEY | Optional. Only for the old Deploys panel on Render-hosted schools |

## What connects here
- svmedtech.com "Request a demo" form -> POST /api/public/leads -> Leads tab
- Every school's ERP -> heartbeat and error reports (VENDOR_DASHBOARD_URL, VENDOR_SCHOOL_ID, VENDOR_API_KEY in that school's Secrets)
- Schools tab -> Support Login opens a school's ERP for 10 minutes, no password needed
