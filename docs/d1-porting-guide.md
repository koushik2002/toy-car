# Porting the Tiny Kars API from PostgreSQL to Cloudflare D1

Written for engineers converting a server module. Read the whole page before changing code.

## What has already changed (do not redo)

| Piece             | Old                                         | New                                                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP framework    | `fastify`                                   | `server/http/framework.ts` — same API surface (routes with `schema`, `register` scopes, `addHook`, `addContentTypeParser`, cookies, `reply.code/header/send`, `inject`). Import types from `'../http/framework.js'` instead of `'fastify'`. |
| Database          | `pg` `Pool` / `PoolClient`                  | `Db` from `server/db/d1.ts`. `db.query(sql, params)` returns `{ rows, rowCount }` like node-postgres. `$1` placeholders are converted to `?1` automatically.                                                                                |
| Schema            | `server/**/0NN_*.sql` + `server/migrate.ts` | `migrations/0001_schema.sql` (tables, indexes), `0002_rules.sql` (triggers, sequences, `assert_ok`), `0003_seed.sql`. The old `.sql` files and `migrate.ts` are reference only.                                                             |
| Passwords         | `argon2`                                    | `hashPassword` / `verifyPassword` in `server/identity/passwords.ts` (scrypt).                                                                                                                                                               |
| Files             | `@aws-sdk/client-s3`, bytes in Postgres     | `FileStore` in `server/platform/files.ts` (R2). Supplier invoice files go to R2; the row keeps `object_key` + `size_bytes`.                                                                                                                 |
| Images            | `sharp`                                     | `ImageProcessor` in `server/platform/images.ts` (Cloudflare Images).                                                                                                                                                                        |
| Background timers | `setInterval` in `server/index.ts`          | `server/jobs.ts`, run by a once-a-minute Cron Trigger from `server/worker.ts`.                                                                                                                                                              |

Keep every exported function name and parameter order. Change only the database type (`Pool`/`PoolClient` → `Db`). Other modules call your exports.

## SQL: PostgreSQL → SQLite

Values are stored as: timestamps are ISO-8601 UTC text with milliseconds (`2026-12-27T16:29:22.123Z`), booleans are 0/1, JSON is text, UUIDs are text, money is integer paise.

| PostgreSQL                                          | SQLite / D1                                                                                                                                                                                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `now()`                                             | `strftime('%Y-%m-%dT%H:%M:%fZ','now')`, or pass `new Date().toISOString()` as a parameter (preferred: one clock per request).                                                                                                                               |
| `now() + interval '1 hour'`                         | `strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 hour')`, or compute in JS.                                                                                                                                                                                         |
| `x::text`, `x::int`, `$1::uuid` …                   | Remove the cast, or `CAST(x AS TEXT/INTEGER)` when needed.                                                                                                                                                                                                  |
| `ILIKE`                                             | `LIKE` (case-insensitive for ASCII in SQLite). `lower(x) LIKE lower(?)` if Unicode matters.                                                                                                                                                                 |
| `= ANY($1)` with an array                           | `IN (SELECT value FROM json_each(?1))` — pass the array (it is JSON-encoded automatically). Helper: `inJson(n)`.                                                                                                                                            |
| `RETURNING`                                         | Supported. **Values set by AFTER triggers are not visible** in RETURNING (piece SKU `code`, product `code`, `brand_id`, `series_id`, `order_number`, event `starts_on/ends_on/starts_at/ends_at`): select them again.                                       |
| `ON CONFLICT … DO UPDATE SET x = EXCLUDED.x`        | Same syntax; `excluded.x` works. Add a `WHERE` on the conflict target if the column list is ambiguous.                                                                                                                                                      |
| `GREATEST/LEAST(a,b)`                               | `max(a,b)` / `min(a,b)` (scalar forms).                                                                                                                                                                                                                     |
| `COALESCE`, `NULLIF`, `CASE`                        | Same.                                                                                                                                                                                                                                                       |
| `count(*)` returns a string in pg                   | Returns a number. `Number(x)` still works.                                                                                                                                                                                                                  |
| `json_agg`, `jsonb_build_object`, `to_jsonb`        | `json_group_array(json_object(...))`; parse with `JSON.parse` (or add the alias to `jsonColumns`).                                                                                                                                                          |
| `FILTER (WHERE …)` on aggregates                    | `sum(CASE WHEN … THEN 1 ELSE 0 END)` (SQLite 3.30+ also supports FILTER — prefer CASE for clarity).                                                                                                                                                         |
| `DISTINCT ON (a)`                                   | Window function: `row_number() OVER (PARTITION BY a ORDER BY …) = 1` in a subquery.                                                                                                                                                                         |
| `date_trunc('day', ts AT TIME ZONE 'Asia/Kolkata')` | `date(ts, '+330 minutes')` (India has no daylight saving). Month: `strftime('%Y-%m', ts, '+330 minutes')`.                                                                                                                                                  |
| `generate_series`                                   | A recursive CTE (`WITH RECURSIVE …`) outside triggers, or build the series in JS.                                                                                                                                                                           |
| `lpad(x, 6, '0')`                                   | `printf('%06d', x)`.                                                                                                                                                                                                                                        |
| `nextval('foo_seq')`                                | `nextSequence(db, 'foo')` from `d1.ts` (names in `0002_rules.sql`, without `_seq`).                                                                                                                                                                         |
| `gen_random_uuid()`                                 | `crypto.randomUUID()` in JS.                                                                                                                                                                                                                                |
| `md5(…)`                                            | Not available; generate IDs in JS.                                                                                                                                                                                                                          |
| `pg_advisory_lock`, `FOR UPDATE`, `SKIP LOCKED`     | Not available and not needed: D1 runs one write at a time. Use the patterns below.                                                                                                                                                                          |
| `~` regex                                           | Not available. Validate in JS (route schema `pattern`) or use `GLOB`.                                                                                                                                                                                       |
| Error `code === '23505'`                            | Still works: `DatabaseError` maps UNIQUE → `23505`, FOREIGN KEY → `23503`, CHECK → `23514`, NOT NULL → `23502`, rule triggers → `P0001`. It has `table`, `columns` (and `constraint` for CHECK). There is no unique-constraint _name_: decide by `columns`. |

D1 limits that matter: **100 bound parameters per statement** (chunk multi-row inserts with `chunk()`), 100 KB per SQL statement, 2 MB per value/row (files go to R2), 1,000 statements per Worker request.

## Transactions → atomic batches

D1 has no interactive transactions. **Never** emulate `BEGIN … COMMIT` with separate `db.query` calls. The only atomic unit is `db.batch([...statements])`: every statement commits, or none do.

Rewrite each transaction as:

1. **Read** what you need with `db.query` (no locks; data can change after you read it).
2. **Decide** in JavaScript (validation, totals, numbers). Generate IDs with `crypto.randomUUID()`. Take sequence numbers with `nextSequence()` before the batch (a skipped number is fine, as with PostgreSQL sequences).
3. **Write** everything in one `db.batch()`, and **re-check every assumption from step 1 inside the batch**, so a concurrent change makes the whole batch fail:
   - Conditional writes: `UPDATE inventory_units SET state='sold' … WHERE id=?1 AND state='available'` followed by `assertChanges(1, 'UNIT_UNAVAILABLE')`. **A conditional UPDATE that matches no rows does not fail a batch by itself** — the assert does.
   - Several rows: `… WHERE id IN (SELECT value FROM json_each(?1)) AND state='available'` then `assertChanges(ids.length, 'UNIT_UNAVAILABLE')`.
   - Version checks (optimistic locking): `UPDATE … SET version = version + 1 WHERE id=?1 AND version=?2` + `assertChanges(1, 'STALE_VERSION')`.
   - Any other condition: `assertThat('(SELECT status FROM commerce_orders WHERE id=?1) = ?2', [id, 'pending_payment'], 'ORDER_NOT_PENDING')`.
   - Idempotency: rely on UNIQUE constraints (e.g. `idempotency_key`) so a duplicate request's batch fails with `23505`, then read and return the first result.
4. **Catch** `BusinessRuleError` (its `.rule` is your rule name) and `DatabaseError` (`.code`) and map them to the same HTTP responses the route returned before.

Statements in a batch can use values written earlier in the same batch (subqueries see them). `RETURNING` rows come back in `batch()` results, in order.

If a workflow needs a read _between_ writes that cannot be expressed as a subquery, split it into a first batch that **claims** the work (a conditional UPDATE + assert that marks rows as owned by this request, e.g. `status='processing'`, `lease_owner=?`), then do the rest, then a final batch that completes or releases the claim. Make each step safe to retry.

External calls (Razorpay, Resend, WhatsApp, R2): never inside a batch (impossible anyway). Keep the existing ordering rules (e.g. claim → call provider → record outcome) and make every step idempotent.

Shared helpers that used to take a `PoolClient` inside a transaction should become **statement builders**: `function fooStatements(...): Statement[]` (after any reads they need), so the caller can put them in its own batch.

## Types coming back from D1

- Booleans: columns listed in `booleanColumns` (`d1.ts`) are converted back to `true/false`. For computed boolean aliases, convert in code (`Boolean(row.x)`) or call `registerColumns('boolean', ['alias'])` once at module load.
- JSON: columns in `jsonColumns` are parsed automatically. Same for aliases.
- Timestamps come back as ISO strings, not `Date` objects. If code called `.toISOString()` / `.getTime()` on a row value, wrap it: `new Date(row.created_at)`. API responses already looked like ISO strings, so JSON output is unchanged.
- Dates (`date` columns) are `'YYYY-MM-DD'` text.
- When writing timestamps that came from a client, normalise with `toIso()` so text comparisons sort correctly.

## Tests

Each area has a test file `server/<area>.d1.test.ts` running on a fresh local D1 (Miniflare) via `createTestDatabase()`. Fixtures in the tests still contain PostgreSQL SQL (`now()`, `interval`, casts, `argon2`): convert them the same way (`hashPassword` instead of `argon2.hash`). Keep every assertion's intent; do not weaken a test to make it pass.

Add tests for concurrency where your area has a race (two requests at once with `Promise.all`), and for rollback (a failure mid-workflow leaves no partial rows).

Run: `npx vitest run server/<area>.d1.test.ts` and type-check your files with `npx tsc -p tsconfig.server.json --noEmit 2>&1 | grep 'server/<folder>/'`.

## Ownership

Edit only the files of your area and its test file. Do not edit `server/http/*`, `server/db/d1.ts`, `server/app.ts`, `server/worker.ts` or `migrations/0001-0003`. If your area needs a schema change, add a new migration in your area's number range (see the task you were given) and explain why in a comment at its top.
