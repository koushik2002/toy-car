# Tiny Kars project progress

## Admin Events and Cloudflare staging preparation

- Admins and super admins can open Events, transfer catalogue stock to an event, issue individual
  Cash or UPI invoices, record expenses and close the event with counted stock and actual payment
  totals. The shop and event use the same inventory. Reserved event units are unavailable to
  regular checkout. Closing returns the counted unsold units and records payment discrepancies.
- Events require a connection to the shop API. Physical stock counts must match the remaining
  reserved stock before closure. The event summary shows sales less event expenses and excludes
  cost of goods and other accounting adjustments.
- Event admins can scan model SKUs to add units to a bill, combining repeated scans and different
  models on the same invoice. The event history shows each invoice's items and payment method.
- Event PDF downloads include invoice line items, Cash and UPI totals, expenses, stock returns and
  closing differences. PDFs from open events are marked as interim reports.
- Product photo upload was already present under Products → Edit for admins and super admins.
  It accepts five photos per product and requires the R2 settings on the server.
- The Docker image and Cloudflare Containers staging instructions are in
  [deploy/CLOUDFLARE.md](deploy/CLOUDFLARE.md). The Docker build and Cloudflare deployment,
  managed database, R2, Resend and payment integration remain to be validated on staging.
- Local verification passed lint, both TypeScript checks, the Vite production build, 66 Vitest
  cases with the database enabled, and 44 browser cases with six intentional skips. The
  restart check applied 22 migrations. Worker routing, request forwarding and the scheduled
  readiness call passed against a local runtime stub.

Last verified: 22 November 2026

## Foundation status

The repository has a real production application; it is not only the original browser demo.
The active entry point (`src/main.tsx`) loads the production React application in
`src/production/`. That frontend talks to a Fastify API in `server/`, and the API persists
business data in PostgreSQL through `pg`.

Production persistence is real: API startup requires `DATABASE_URL`, runs checksum-protected SQL
migrations, and fails when the database or required secrets are unavailable. Local review and the
integration suite intentionally use a temporary PGlite database, so data created by
`npm run dev:local` is erased when that command stops. The legacy browser/localStorage prototype
still exists under `src/pages`, `src/components`, `src/services`, and `src/data` as the visual and
behavioural reference, but it is not imported by the production entry point or production bundle.

The original demo appearance was reviewed from the legacy React source, shared stylesheet, and
the stored desktop/mobile reference captures. The production storefront retains its dark garage
theme, yellow/red accents, condensed display typography, hero composition, catalogue cards,
control-room layout, and responsive behaviour. No visual redesign was made during this foundation
pass.

## Current architecture

| Layer                     | Current implementation                                                                                                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customer and team web app | React 19, TypeScript, Vite, React Router; production routes live in `src/production/App.tsx`                                                                                             |
| Legacy visual reference   | Original HashRouter/localStorage prototype retained in `src/App.tsx` and the non-production `src/pages`, `src/components`, and `src/services` trees                                      |
| API                       | Fastify modular monolith with runtime request schemas, generated OpenAPI, CORS, rate limiting, redacted structured logging, and health endpoints                                         |
| Authentication            | Argon2id passwords, email verification/reset tokens, encrypted email outbox, HTTP-only sessions, origin and CSRF checks, role-bound session invalidation, and server-side RBAC           |
| Database                  | PostgreSQL with normalized roles, brands, series, variants, durable carts/payments, serial snapshots and ordered checksum migrations; PGlite is limited to disposable local review/tests |
| Media                     | Five ordered image slots and an S3-compatible R2 adapter; provider configuration is optional and validated as a complete group                                                           |
| Commerce                  | Server-priced named shipping zones, immutable order snapshots, gateway abstraction, trusted local payments, vouchers, ledgers, fulfilment, refunds and durable notification outboxes     |
| Billing/accounting        | Immutable online/offline invoices, seller-owned counter billing, append-only corrections, barcode labels, downloads, and durable versioned Tally export jobs                             |
| Deferred providers        | Razorpay, Resend, Meta WhatsApp, R2, and Tally are disabled/fail-closed without complete credentials; transport boundaries are covered by local tests where implemented                  |

### Active route groups

- Customer: home, catalogue, product, cart, checkout, wishlist, registration/login/recovery,
  profile, addresses, security, order history, order detail, and invoice.
- Team: dashboard, products, inventory, orders, customers, offers/shipping, finance, billing,
  Tally jobs, labels, and team/series codes.
- API: health/config/OpenAPI, identity, catalogue/media/imports, inventory, shipping/vouchers,
  checkout/webhooks, orders/fulfilment, finance/refunds, billing/invoices, storefront account data,
  and Tally connector jobs.

No broken imports or active route/API mismatches were found by TypeScript, production build, API
integration tests, or browser journeys. Seller, staff, admin, super-admin, and customer boundaries
are enforced by the API in addition to frontend navigation.

## Requirements-versus-code checklist

| Requirement                               | Status                                              | Evidence or remaining work                                                                                                                                                                                                              |
| ----------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customer signup/login/password reset      | Foundation complete                                 | Verification, reset, login/logout, session revocation, CSRF, throttling, and browser flows are implemented. Live email delivery is deferred.                                                                                            |
| Customer product catalogue and filtering  | Foundation complete                                 | Search, brand, series, scale, condition, year, price, stock, rarity, offer, and sorting are server-backed and URL-shareable.                                                                                                            |
| Product images up to five views           | Foundation complete                                 | Five ordered slots, upload validation, publish guard, gallery, zoom, and sample images exist. Live R2 acceptance and real photography remain.                                                                                           |
| Product name, brand, price, year, series  | Complete                                            | Separate database/API/admin/CSV fields exist.                                                                                                                                                                                           |
| Product variants                          | Customer stage complete                             | Explicit variation groups return separate sellable SKUs with their own price, stock, imagery and labels; the product page switches between them without hardcoded frontend data.                                                        |
| Shopping cart and configurable shipping   | Commerce stage complete                             | Durable customer carts, flat/named PIN-prefix zones, optional free thresholds, pre-order quotes, server recalculation, and immutable order shipping snapshots exist.                                                                    |
| Checkout and order history                | Commerce stage complete, live provider deferred     | Reservations, immutable totals, discounts, wallet/loyalty, history, tracking, explicit local payment states and webhook reconciliation exist. Live Razorpay remains credential-gated.                                                   |
| Admin dashboard                           | Foundation complete                                 | Real database KPIs, charts, latest orders, navigation, and role restrictions are browser-tested.                                                                                                                                        |
| Product CRUD and CSV bulk upload          | Backend/admin stage complete                        | Draft/edit/publish/archive, staged create/update preview, row validation, repeat-safe commit, review-required identifiers, variations, summaries and export exist.                                                                      |
| Unique SKU, barcode, optional unit serial | Foundation complete                                 | Unique database constraints, series prefixes, product codes, serial-tracked units, and Code 128 labels exist.                                                                                                                           |
| Printable barcode labels                  | Foundation complete                                 | Product and unit SVG label routes and responsive A4 label sheet UI exist; physical printer/scanner acceptance remains.                                                                                                                  |
| Seller login with restricted billing      | Seller billing stage complete                       | Seller has a one-screen billing desk and minimal SKU/barcode catalogue lookup, sees only self-issued counter invoices, and is denied online billing, settings, corrections, stock, voucher, refund and role powers.                     |
| Online/offline order separation           | Seller billing stage complete                       | Persisted channels, separate admin reporting and payment records distinguish online gateway orders from offline cash/UPI/card/bank sales while sharing one row-locked inventory.                                                        |
| Invoice generation                        | Seller billing complete; accounting rules pending   | Immutable sequential A4 invoices include business/customer/items/HSN/tax/payment snapshots, printable/downloadable HTML, physical serials and append-only correction records. Accountant rules remain.                                  |
| Discounts and single-use vouchers         | Foundation complete                                 | Fixed/percentage vouchers, limits, atomic redemption, manual admin discount, and seller restrictions exist.                                                                                                                             |
| Loyalty points                            | Commerce stage complete                             | Configurable earn/redeem rules, non-negative balance checks, append-only history, idempotent awards and full-refund restoration/reversal exist.                                                                                         |
| Refunds and store-credit wallet           | Commerce stage complete, provider deferred          | Customer consent preference, admin approval/rejection, idempotent store-credit issuance, ledger restoration and future source-refund boundary exist. Live Razorpay refunds remain deferred.                                             |
| Staff delivery confirmation               | Commerce stage complete                             | Shipped, out-for-delivery and delivered transitions record staff identity/timestamps, courier/tracking, recipient evidence, history and notifications.                                                                                  |
| Admin activity/audit logs                 | Backend/admin stage complete                        | Append-only rows, indexed manager-only search API, responsive control-room UI and before/change metadata for product and stock updates exist.                                                                                           |
| Tally-ready accounting exports            | Export architecture complete; live mapping deferred | Every invoice receives one durable job and versioned sale/customer/item/tax/payment payload with a unique export reference, leases, retries and duplicate external-reference protection. Accountant mappings and Windows bridge remain. |
| Future payment adapter                    | Test adapter complete; live deferred                | A gateway interface isolates Razorpay. The non-production provider persists pending/success/failure/cancel states and queues local outbox records only after trusted confirmation; production rejects test mode.                        |
| Future email adapter                      | Partial/fail-closed                                 | Durable encrypted outboxes, retry/lease logic, and Resend HTTP boundary exist. Provider credentials and live inbox tests are deferred.                                                                                                  |
| Future WhatsApp adapter                   | Partial/fail-closed                                 | Consent, template payload, durable retries, and provider-ID storage exist. Meta credentials/template approval and status webhook are deferred.                                                                                          |

## Completed modules

- Production React entry point and role-aware routing.
- Fastify startup, configuration validation, health checks, OpenAPI, and error contract.
- PostgreSQL migration runner and all current identity/catalogue/commerce/billing migrations.
- Customer identity and account management.
- Catalogue, five-view product media, admin CRUD, CSV import/export, inventory, serials, and labels.
- Server-priced shipping, vouchers, cart quote, checkout reservation, and idempotent payment
  reconciliation.
- Customer order history, invoices, cancel/return requests, staff fulfilment, and delivery.
- Loyalty, wallet, refunds, online/offline invoices, seller billing, notification outboxes, and
  Tally job server/UI foundations.
- Disposable local startup with seeded products, orders, accounts, shipping, voucher, and billing
  settings.

## Customer frontend stage completed

- Preserved the original demo's home, navigation, colour, typography, catalogue-card, product,
  cart, checkout and account layouts; no redesign or stack change was introduced.
- Confirmed home search, brand/series/scale/budget/rare/offer collection navigation, backend
  featured collections and responsive menus.
- Confirmed all catalogue filters from the demo plus manufacture year, availability, URL-backed
  sorting and incremental pagination against the database API.
- Added explicit database-backed product variations. Each option is a separate sellable SKU and
  shows its current server price and stock on the product page.
- Added cart voucher preview and configured shipping estimates. Voucher eligibility and final
  totals remain server-authoritative and are recalculated at checkout.
- Added a safe non-production payment mode and complete customer confirmation journey. The server
  creates, prices, reserves and confirms the order transaction; the browser never fabricates a
  success response. Production startup rejects test payment mode.
- Expanded browser coverage for successful signup submission, signed-in cart reload persistence,
  cart voucher preview, product variation switching, test checkout and order confirmation.

## Backend, database and admin inventory stage completed

- Added a forward checksum migration for normalized role, brand, series and variation references,
  durable customer carts, captured payment records, order/invoice unit-serial snapshots, review
  flags, constraints and audit search indexes. Existing product text remains an immutable display
  snapshot, so the storefront contract was preserved.
- Added customer-owned cart APIs. They persist only product IDs and quantities; every response and
  checkout obtains current price, publication and stock state from the catalogue.
- Completed CSV create/update staging with duplicate-in-file detection, repeat-safe jobs, row-level
  errors, variation columns, import summaries and stock/serial reconciliation inside one database
  transaction. Blank product names receive an internal `IMPORT-ROW-*` identifier, are visibly
  marked for review and cannot be published until an admin supplies the real name.
- Added captured payment persistence and immutable physical-unit serial snapshots. Online payment
  confirmation records the selected units on order lines; online/offline invoices copy the exact
  serials into their immutable invoice snapshots.
- Added a permission-gated, searchable audit-log API and responsive control-room page. Product
  edits and stock adjustments now include structured before/change metadata.
- Confirmed existing product CRUD/archive, five-image media, variation editing, inventory search,
  row-locked/idempotent stock operations, unit serial generation, barcode lookup/labels, orders,
  shipping, vouchers, loyalty, refunds, customers, sellers and role restrictions remain working.

## End-to-end commerce stage completed

- Added named PIN-prefix shipping zones alongside flat/default rates and optional free-shipping
  thresholds. Quotes and checkout share the same server pricing function, and every order retains
  its applied policy, zone and charge as historical snapshots.
- Added a payment-gateway interface with Razorpay as the credential-gated future adapter and an
  explicitly local test provider. Local payments begin pending and support trusted success,
  failure and cancellation transitions with idempotent retries; production refuses test mode.
- Persisted payment attempts and made trusted confirmation the only path that captures payment,
  awards loyalty and enqueues the email and WhatsApp confirmation outboxes. Provider credentials
  are not stored in business records, and local mode performs no external delivery.
- Completed the fulfilment sequence through processing, shipped, out for delivery and delivered.
  Actor identity and timestamps are retained for each status event, including staff delivery
  updates.
- Added customer refund preferences and transactional admin resolution. Approved store-credit
  refunds are idempotent, append to the wallet ledger, reverse earned loyalty, restore redeemed
  value, release voucher use where applicable and safely restock cancelled orders.
- Added one persistent commerce lifecycle integration covering authenticated catalogue/cart,
  named-zone quote, voucher, checkout, local payment confirmation, invoice, loyalty, order history,
  notification outboxes and delivery. Existing identity tests separately verify signup and login.
- Added failure coverage for repeated payments, failed/cancelled payments, insufficient stock,
  concurrent voucher redemption, duplicate refunds and loyalty/refund reversals.

## Seller billing and offline sales stage completed

- Added a role-protected billing catalogue endpoint that exposes only the fields needed at the
  counter. Product barcodes use the unique SKU value, so a browser-connected scanner can select
  the exact product and retrieve its current server price and stock without admin inventory access.
- Restricted sellers to offline invoices they created. Sellers cannot list or download another
  issuer's invoice, issue an online-order invoice, adjust stock, add discounts/free-text items,
  configure tax or prices, record corrections, manage vouchers/refunds/roles, or access Tally.
- Kept offline issuance transactional: catalogue rows are locked, availability and serial units
  are validated, current database prices and active tax rules are applied, inventory movements are
  written, the immutable invoice is issued and one Tally job is queued before commit.
- Confirmed repeated submissions return the original invoice without reducing stock twice. Cash,
  UPI, card and bank-transfer methods remain invoice snapshots and never become online gateway
  payment records.
- Added authenticated printable invoice downloads alongside the existing responsive A4 print/save
  view. Customer/business details, products, quantities, HSN, discounts, shipping, tax, payment,
  totals and sold-unit serials remain immutable snapshots.
- Added manager-only append-only invoice correction, credit-note record and void-notice history.
  Corrections are idempotent and audited; they never overwrite the issued invoice.
- Added a versioned `tiny-kars-tally-v1` connector payload for sale, customer, invoice, items, tax
  and payment data. Each invoice has one export job/reference, successful Tally references are
  unique, and the connector stays disabled without its secret.
- Verified the browser seller journey on desktop and phone: seller session, exact barcode scan,
  current price/stock, UPI counter sale, invoice, download and responsive layout. Integration tests
  verify the inventory movement, admin offline KPIs, correction immutability and seller denials.

## Final QA and security review completed

- Added a real ESLint gate with TypeScript and React Hooks rules. It found and fixed stale imports,
  incomplete effect dependencies, dead media state and a barcode-label callback that was named like
  a hook. Lint now passes with zero warnings.
- Added browser-wide failure on console errors and uncaught page exceptions. This exposed and fixed
  protected catalogue-overview calls made by signed-out pages and an invalid checkout phone pattern
  under Chromium's current Unicode regular-expression rules.
- Expanded the clean-database catalogue regression across every supported demo filter, sorting and
  pagination.
- Added `verify:persistence`, which migrates an on-disk database, writes inventory and wallet-ledger
  records, fully closes/reopens the API/database and verifies the records plus all 20 migration
  checksums survived.
- Explicitly started and probed the local frontend/API/database: frontend, live, ready and config
  endpoints returned 200; configuration identified local payments as test mode.
- Generated and visually reviewed fresh desktop/mobile seller billing and invoice screenshots.
  The complete release evidence and endpoint/model inventory are in `docs/final-qa-report.md`.

## Persistent local client demo completed

- Added `npm run demo:client`, which reuses `.local/client-demo-db`, applies migrations on every
  start and seeds accounts/catalogue only when the database is new.
- Verified a persistent customer test checkout with voucher, shipping, wallet debit, loyalty
  redemption/award and order history. Added an owner-authorized customer invoice download endpoint
  and integration coverage.
- Verified seller barcode lookup, offline UPI invoice `TK-2026-000001`, shared-stock deduction and
  persistence across a complete application/database restart.
- Verified a persistent store-credit cancellation/refund and inventory restock. Added unused local
  `DEMO10` so the client can repeat the voucher walkthrough after QA consumed `TINY10`.
- Recorded startup, role walkthroughs, sample barcodes, test payments, limitations and remaining
  approvals in `CLIENT_DEMO_GUIDE.md`.

## Foundation changes in this pass

- Declared the documented Node.js 22.14+ and npm 10+ runtime requirements in `package.json` and
  the lockfile so unsupported runtimes fail visibly instead of producing ambiguous build errors.
- Completed the environment template with explicit `NODE_ENV` and frontend `VITE_API_BASE_URL`
  settings while retaining fail-closed provider groups.
- Formatted the three documentation files that failed the repository's formatting check.
- Added this progress record from actual repository inspection and freshly run checks; stale test
  counts in older historical documents are not used as current evidence.

## Remaining modules and launch work

1. Confirm authoritative variation group/label values and real product names in the client
   catalogue before loading and publishing it; the runtime, CSV and admin models are complete.
2. Extend structured before/after metadata to every sensitive settings/finance mutation; the
   searchable audit surface and key product/inventory snapshots are complete.
3. Finalise GST, HSN, place-of-supply, cancellation, legally effective credit-note, and invoice
   numbering rules with the accountant before changing financial documents or posting correction
   records to Tally.
4. Finalise Tally mappings and build/test the client-owned Windows connector/export against the
   actual TallyPrime company.
5. Validate Razorpay sandbox webhooks/refunds, Resend inbox delivery, Meta template delivery, R2,
   managed PostgreSQL, backups/restore, and cloud routing only after client-owned credentials and
   infrastructure are available.
6. Load authoritative product CSV and five-view photographs, then perform printer/scanner and
   client UAT.

## Known bugs and risks

- No active production route, import, build, database, or authentication defect was reproduced in
  this local pass.
- Several older documents contain historical test counts and superseded architecture statements
  (for example, references to an explicit demo build or MFA). Treat this file and fresh command
  output as current until those documents receive a dedicated documentation cleanup.
- `playwright.config.ts` and `tests/e2e` target the legacy prototype. The active `test:e2e` script
  deliberately points to `playwright.production.config.ts`; the legacy suite is not current
  production evidence.
- The host shell used for this audit had no Node.js runtime on `PATH`. Verification therefore used
  an official Node.js 22.14.0 archive extracted under `/tmp`; developers still need Node 22.14+
  installed for normal startup.
- Local integration uses PGlite, not a native PostgreSQL 16 daemon. CI defines a PostgreSQL 16
  service, but that external CI run was not observed during this pass.
- Reverse-proxy IP handling and rate-limit identity must be revalidated against the chosen cloud
  topology before launch.

## Test results

Fresh local results from 22 November 2026:

| Check                                                      | Result                  | Notes                                                                                                                                                      |
| ---------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dependency resolution (`npm ls --depth=0`)                 | Passed                  | Existing install resolves all declared direct dependencies.                                                                                                |
| Lint (`npm run lint`)                                      | Passed                  | ESLint TypeScript and React Hooks rules pass with zero warnings.                                                                                           |
| Frontend TypeScript (`npm run check`)                      | Passed                  | Strict TypeScript check.                                                                                                                                   |
| Server TypeScript (`npm run check:server`)                 | Passed                  | Strict server TypeScript check.                                                                                                                            |
| Unit/default Vitest (`npm test`)                           | Passed: 30; skipped: 36 | Database suites skip without `TEST_DATABASE_URL`, by design. Includes production rejection of payment test mode.                                           |
| Isolated DB integration (`npm run test:integration:local`) | Passed: 66/66           | Includes seller barcode billing, duplicate submission, invoice scoping/download/corrections, Tally payload, commerce lifecycle, RBAC, inventory and audit. |
| Restart persistence (`npm run verify:persistence`)         | Passed                  | Full close/reopen retained stock, inventory movement, wallet ledger and all 20 migrations.                                                                 |
| Production build (`npm run build`)                         | Passed                  | 2,251 modules transformed; production app only.                                                                                                            |
| Production browser suite (`npm run test:production-ui`)    | Pass: 42; skipped: 6    | Desktop/mobile customer, account, admin, staff and seller journeys passed; skips are deliberate project variants.                                          |
| Production dependency audit (`npm audit --omit=dev`)       | Passed                  | Zero known production dependency vulnerabilities reported by the registry at run time.                                                                     |
| Formatting (`npm run format:check`)                        | Passed                  | Initial run found three documentation files; after formatting, all matched files pass.                                                                     |
| Live providers/cloud/native PostgreSQL                     | Not run                 | Explicitly deferred and no client credentials/infrastructure were supplied.                                                                                |

## Next implementation stage

Stop after the final QA/security review. The next stage requires accountant confirmation of tax,
Tally mapping and legally effective credit-note rules plus client-owned provider credentials,
managed PostgreSQL and acceptance environments. Do not activate live payments, email, WhatsApp,
Tally, or deployment without them. Use `docs/final-qa-report.md` as the release handoff.


## 29 December 2026 — Public storefront and responsive layout

- Staging uses Cloudflare Workers and D1. Enabled public browsing on staging and by default for local development. Guests can browse, filter, open product details and keep a browser cart. Checkout and private account operations still require authentication.
- Staging had nine unpublished catalogue records, zero published products and zero primary photos at inspection. The client chose to publish real items when their photos are ready. No sample products were added to the hosted catalogue.
- Widened shared customer and staff layouts, expanded the desktop catalogue to four or five columns, and added existing brand artwork to desktop authentication screens. Verified the catalogue uses 1,843 of 1,920 pixels, with 38-pixel side gutters, and checked home, catalogue, cart and authentication at 1,920, 1,440 and 360 pixels without horizontal overflow.
- Lint, frontend production build/typecheck, server typecheck, 130 unit/API tests and four guest-flow browser regressions passed. The first complete browser run passed 59 tests, skipped 16 and exposed a rapid-search race. The search fix passed all ten repeated desktop/mobile search checks; one repeated guest sign-in exceeded the intentional ten-attempt account rate limit. A complete rerun initially timed out while initializing the disposable D1 database. The next complete run passed 59 tests, skipped 16 and had one transient label-loading timeout. Updated the test to wait for the authorized super-admin design tab; all eight targeted desktop/mobile storefront and label checks then passed.

- Staging commit `3941a6d` deployed successfully. Verified guest home, shop and cart on desktop and mobile, checkout redirects to sign-in, admin catalogue returns 401 to guests, public configuration and products return 200, and readiness reports ready. Staging gateway remains Razorpay; no real payment was attempted.

## 30 December 2026 — Stock In and barcode labels

- Kept the Stock in navigation entry. Admins and super admins can choose Export PDF or Add stock side by side on Stock In and Stock sheet → Every piece. Excel downloads are still available. The Stock In report uses the displayed search results (up to the latest 1,000 receipts). The stock sheet export includes all matching pages.
- Add stock → Preview sample PDF → Download sample PDF shows the supplier invoice format. Use selectable PDF text. Scans require manual entry. Uploading only fills the form. Save and give SKUs creates stock and assigns a seven-digit code to each new piece with an empty SKU.
- Compact staff navigation on phones and tablets, keep the active tab in view and contain the enlarged barcode preview. Checked 29 route/role combinations at widths of 360, 768, 1024 and 1920 pixels for document overflow. Checkout with a populated cart was tested separately in the browser suite.
- Lint, server typecheck, production build and Worker dry run passed. The initial dry run could not write its log and was repeated with a writable path. All 130 unit/API tests passed. The first PDF browser checks exposed a development dependency reload and a race waiting for the receipt. Fixed both. The full browser run passed 62 with 16 project-specific skips. After adding exact barcode preview assertions, the focused rerun passed 4 with 2 skips.
- The test database received two Roadsters and one Rally Car from the downloaded sample. Purchase costs of ₹165, ₹165 and ₹330 matched the ₹660 total. Three distinct SKUs appeared in print preview on desktop and mobile. No physical printer was tested.

## Stock upload templates — 30 December 2026

- Stock In → Add stock → Preview sample formats now opens an Excel grid with eight headers and example rows. Download Excel template uses the same headers and rows. PDF invoices remain available in a separate view. JPG, PNG and scanned invoices require manual entry.
- Excel import reports invalid quantities and sheets exceeding the 500-unit limit. An invalid replacement file leaves the previous file and rows intact.
- Fixed an initial template download failure caused by formatting blank SKU cells. Production build with typecheck and lint passed. The Stock In browser rerun passed five tests and skipped the mobile duplicate of the desktop Excel save test. Both viewport sizes downloaded and reimported the workbook, rejected invalid quantities and verified the PDF and label flow.

## Stock In scrolling and Tiny Kars stickers — 30 December 2026

- Brand remains required. The Stock In grid has left and right controls and a slider above the rows. Validation brings a missing brand or invalid price into view.
- Migration 0005 adds the 50 × 25 mm Tiny Kars design. It preserves saved designs and replaces the original default only when still unedited. The website and Instagram lines are editable. The barcode and number below it use the piece SKU. The right edge shows the sticker price, falling back to the selling price, padded to six digits without a currency sign. Fractional prices keep both decimal places.
- Double-click text to edit or select a logo and choose Replace image or logo. PNG, JPEG and WebP uploads resize to fit the design. Words embedded in a photo remain part of that photo. Printing waits for the images to load.
- Passed lint, both typechecks, production build, Worker dry run, 132 unit/API tests and 70 browser tests with 16 viewport-specific skips. The first mobile run exposed an obstructed replacement control. Moved it above the position settings and verified desktop and mobile editing, saving and reopening. The build warned about large JS bundles.
- A local roll PDF for SKU 101692 showed 000179. macOS Vision decoded the rendered Code 128 as 101692. A physical test print and scan remain outstanding.

## Bill settings and label editing — 31 December 2026

- Super admins can open Billing desk → Bill settings, preview the current bill, save a draft and activate it for future bills. Earlier versions can be reactivated. The API checks the role and snapshots the active settings on each issued bill. D1 migration 0006 adds print options to settings and was applied on staging.
- Customise the address, contact line, returns terms, thank-you message, SKU, row numbers, customer contact, sale channel, total item count, free shipping and unused discount column. Tax disappears at zero in the preview, print view and downloads. Charged tax, shipping and discounts remain visible.
- In Design labels, click fixed text once to type on the sticker. Stock fields keep their data binding and focus the prefix field. Unlock locked layers before editing. Decimal sizes and sheet inputs tolerate empty fields while typing. The toolbar wraps on narrow phones.
- Local checks passed lint, frontend and server type checks, production build and Worker dry run. The build warns about chunk size. 132 unit/API tests passed. Browser tests passed 74 with 16 viewport-specific skips. After tightening lock and sheet controls, 9 focused tests passed with 3 viewport-specific skips. The tests use a local database to issue a bill, read back the PDF and HTML, restore the original settings and verify the issued bill retains its options.
- Mobile testing reproduced missed taps from the overflowing toolbar. The fixed editor was checked against the 360-pixel viewport. Physical printer and scanner checks remain outstanding.

## Cross-role Playwright verification — 31 December 2026

- Run `npm run test:production-ui -- --headed workflow.spec.ts` for the complete journey in desktop Chrome and a 360 px mobile browser emulation. Both passed against a temporary local D1 database and R2 bucket. The browser uses the sign-in screens and the app's normal forms. Screenshots and the offline PDF are under `artifacts/final-qa/journey-*`.
- Received three pieces across two models, previewed three individual barcode labels, edited a draft, uploaded five local test pictures and published it. Checked the shop through the dashboard and as a guest. Sold one of each model on one bill for ₹400 cash plus ₹600 UPI, reopened the bill, checked the PDF contents and verified duplicate scan and resale protection. The stock sheet and movement log showed one remaining piece.
- A separate customer browser added that last piece as a guest and signed in at checkout. Local test payment covered ₹399 plus ₹79 shipping. The order appeared in My orders and Admin → Collectors. Online invoices require the team to open the paid order and click Issue invoice. The customer then refreshed the order and downloaded the HTML invoice. The model was sold out and the customer could not access admin controls.
- Fixed missing photo processing and delivery in local development using the local Images binding and a development-only route restricted to product WebP files. Corrected the overflowing product photo editor, labelled each file picker and sized the stock sheet checkboxes independently of text fields.
- Staging checks on desktop and mobile covered stock entry without saving, SKU lookup, the product editor, bill preview, saved bills and the shop via the dashboard and a guest session. The admin grid reported 56 draft models and zero published. No staging stock, sales or catalogue data changed. No live payment, physical scanner, printer or deployment was involved.
- Final verification passed 76 Playwright cases with 16 deliberate viewport skips and no failures, 132 Vitest cases, lint, both type checks, formatting for the changed code, the production build and a Wrangler dry run. Vite still warns about chunk size.

- Published all 56 named models on staging for client review at the owner's request, via an audited D1 maintenance operation. 54 had positive stock and none had five photographs at the time. The existing missing-photo placeholders appear until genuine product images are uploaded. The API still enforces its normal publish requirements.
- Deployed the tested fixes to staging Worker version 982df2fd-f6e6-4e28-a5ff-020564b59afa. Playwright validated the homepage, 56-product catalogue, search and product details at 1440 px and 360 px with no console errors.

- Added 280 illustrative sample photo slots to the 56 staging models using existing static sample assets. Preserved any occupied slots. The storefront identifies samples on cards and in the photo gallery. Replace illustrative images with actual model photos before the public launch.
- Staging Worker version 9eba9e1c-dacb-4026-842f-c5fc69b404a1 deployed successfully. Visible Chrome Playwright verified customer sign-in, five image views, adding two different products, quantity increase/decrease, cart persistence after reload, removal, checkout preview and empty cart at 1440 px and 360 px. No live order or payment was submitted. Lint and production build passed.
