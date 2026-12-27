# Tiny Kars on Cloudflare Workers + D1: runbook

For whoever operates staging (and later production). Commands run from the repository root in
Terminal. Database migrations and provisioning are run deliberately. Cloudflare Workers Builds deploys pushes to the staging branch using `deploy/wrangler.jsonc`.

## What runs where

| Piece                                                          | Where                                                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| API (all `/api/*` routes)                                      | Worker `tiny-kars-staging` (`server/worker.ts`), configured in `wrangler.jsonc`                   |
| React app                                                      | Workers Static Assets from `dist/` (same Worker, same domain)                                     |
| Database                                                       | D1 `tiny-kars-staging-d1` (id `578535a3-bd7e-4f52-8eb9-70e27bd2839d`, APAC), binding `DB`         |
| Product photos, supplier invoice files                         | R2 (existing bucket; reached through the `R2_*` secrets, or an R2 binding named `FILES` if added) |
| Photo checks and WebP conversion                               | Cloudflare Images binding `IMAGES`                                                                |
| Emails, order confirmations, checkout expiry, event open/close | Cron Trigger every minute (`server/jobs.ts`)                                                      |

The API runs directly on Workers. The old container entry point is retained in Git history; the current `deploy/` configuration builds and deploys the D1 Worker. The legacy Durable Object class export remains registered for deployment compatibility.

## Costs (Workers Paid, $5/month)

Included each month: 10 million Worker requests, 30 million CPU-milliseconds, D1 25 billion rows
read, 50 million rows written and 5 GB storage, Images 5,000 unique transformations. The cron runs
43,200 times a month; when there is no work each run reads a handful of index rows (see
"Scheduled jobs"), well inside the allowance. Containers are no longer billed after the switch.

## 1. Database migrations

Schema changes are SQL files in `migrations/`, applied in order, each exactly once (Wrangler
records them in the `d1_migrations` table). Never edit an applied file; add a new one.

```
npx wrangler d1 migrations list tiny-kars-staging-d1 --remote      # what is pending
npx wrangler d1 migrations apply tiny-kars-staging-d1 --remote     # apply pending files
```

Success looks like a table of applied files ending in "✅". Locally the same files are applied by
the dev launcher and the tests (`server/db/migrations.ts`).

## 2. Secrets and settings

Set with `npx wrangler secret put <NAME>` (you are prompted for the value; it is never stored in
the repository):

| Name                                                                                            | What                                                                        |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `OUTBOX_ENCRYPTION_KEY`                                                                         | 64 hex characters; encrypts queued emails. Keep the existing staging value. |
| `RESEND_API_KEY`, `EMAIL_FROM`                                                                  | Email provider and sender                                                   |
| `MEDIA_PUBLIC_BASE_URL`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | Product photo and invoice storage (all five together)                       |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`                             | Sandbox credentials on staging (all three together)                         |
| `META_WHATSAPP_*`, `TALLY_CONNECTOR_SECRET`                                                     | Optional                                                                    |

`PUBLIC_WEB_URL`, `ALLOWED_ORIGINS` and `TRUST_PROXY_HOPS` are plain variables in `wrangler.jsonc`.
`DATABASE_URL` is no longer used.

## 3. Super admin

Run from a private Terminal (the password is typed, never shown, never stored in a file that
remains):

```
PROVISION_ADMIN=1 npm run admin:provision:remote -- owner@example.com
```

Use the shop owner's real email. Running it again resets that person's password and signs out
their old sessions.

## 4. Sample data for testing (staging only)

After the super admin exists and the Worker is deployed:

```
npm run seed:staging -- https://staging.tinykars.com
```

You are asked for the super admin's email and password. The script signs in like the website does
and enters the shop's two real supplier invoices (Manoghna 7536 and HW Zone HWZ-2412-01) through
Stock in, sets their categories, and opens a demo event with three pieces at the stall. It refuses
to run against a site that already has stock. Never run it against production.

## 5. Backups and restore

**Time Travel (built in, no setup):** D1 keeps every change for 30 days on Workers Paid. To see
the restore point for a moment in time and restore to it:

```
npx wrangler d1 time-travel info tiny-kars-staging-d1 --timestamp=2026-12-28T10:00:00+05:30
npx wrangler d1 time-travel restore tiny-kars-staging-d1 --timestamp=2026-12-28T10:00:00+05:30
```

A restore replaces the whole database with its state at that moment (changes after it are lost,
but the restore itself can be undone with the bookmark it prints). Pause staff work first.

**Exports (off-site copy):** `npx wrangler d1 export tiny-kars-staging-d1 --remote --output backup.sql`
writes the full database as SQL. Keep these somewhere access-controlled; they contain customer data.
To restore an export into an **empty** database, first put it in a safe order (tables, then rows,
then rules), because Wrangler writes rows before the tables they refer to:

```
npx tsx scripts/d1-order-backup.ts backup.sql restore.sql
npx wrangler d1 execute <empty-database> --remote --file restore.sql
```

**Drill:** `npm run db:restore-drill -- --remote` exports staging, restores the export into an
empty local database, and checks every table's row count and that the app starts on the copy.
Run it after schema changes and at least once a quarter.

## 6. Scheduled jobs

One Cron Trigger (`* * * * *`) runs `server/jobs.ts`:

| Job                 | Work when idle                                                   |
| ------------------- | ---------------------------------------------------------------- |
| Email outbox        | One indexed read of due rows                                     |
| Order confirmations | One indexed read of due rows                                     |
| Checkout expiry     | One indexed read of pending orders past their expiry             |
| Event clock         | One indexed read of events to open or close (`events_clock_idx`) |
| Identity clean-up   | Once an hour: delete expired sessions, tokens and throttle rows  |

Jobs claim their rows with a conditional update before doing external work, so two overlapping
runs never send the same email twice. Events open and close within a minute of their times (the
container version checked every 5 seconds).

## 7. Switching staging to D1

Only after the test results in the pull request are green and approved.

1. `npm run build` (builds `dist/`).
2. Apply migrations to the empty D1 (step 1) and set secrets (step 2).
3. `npx wrangler deploy` (replaces the container Worker of the same name; the domain stays).
4. Provision the super admin (step 3), then seed sample data (step 4).
5. Check `https://staging.tinykars.com/api/health/ready` returns `{"status":"ready"}`, sign in,
   and walk through stock in, labels, billing, an event and checkout in Razorpay test mode.
6. For future releases, apply new D1 migrations before deploying a compatible Worker. Roll back to a verified D1 Worker version if needed. The old PostgreSQL release cannot serve the new D1 data.
7. Both Wrangler configurations target the same D1 Worker; keep their bindings synchronized.

## Local review

`npm run demo:client` runs the same Worker in Cloudflare's local runtime with a local D1 and R2
(data kept in `.local/client-demo-d1`). `npm run dev:local` does the same with the 60 sample cars
and temporary data.
