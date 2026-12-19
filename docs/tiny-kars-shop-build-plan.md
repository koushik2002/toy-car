# Tiny Kars final build plan for GPT-6.2 Sol Medium

**Status — staging rollout preparation.** Billing, purchase history, barcode setup, product spreadsheet editing, custom columns, physical stock counts, model transfers, event sales and reconciliation, dashboard analytics and the dynamic homepage are implemented. The original workflow remains available through the authenticated application routes.

The full local browser run passed 50 tests with six intentional skips. Backend integration passed 74 tests. TypeScript, lint and build passed. The pre-upgrade staging database backup is stored in a restricted logical schema `tinykars_preupgrade_20261219085748` with 56 tables and 420 rows verified against the originals. Existing staging stock had 34 units, seven models and seven bills, with no duplicate SKUs or serials.

Physical USB/Bluetooth scanner and thermal printer trials still require the shop hardware. The host inspection showed no attached USB peripheral or configured printer. The final staging verification and sample renumbering are tracked separately from local checks.

[Open the offline billing preview](../artifacts/Tiny-Kars-Billing-Preview.html) · [New Bill](../artifacts/billing-new-1366.png) · [Bill History](../artifacts/billing-history-1366.png) · [Sample PDF](../artifacts/Tiny-Kars-Sample-Bill.pdf)

Rebuild with `node scripts/build-billing-preview.mjs` and verify with `node scripts/check-billing-preview.mjs`. The Playwright run covers 1366, 1024, 390 and 360 px. Print-button checks simulate the dialog and Chromium generates a separate sample PDF. Physical hardware remains unverified.

## Billing comes first

Keep [Billing on staging](https://staging.tinykars.com/admin/billing) at the existing route. Sellers already land on **New Bill**. Keep that behavior. Give **Billing** and **Events** their own permanent top-level entries. The seller’s main switch is **Billing | Events**. Managers see **Dashboard | Billing | Events | Products & stock | Orders & customers | Reports | Settings**, subject to role permissions. Move the existing Super Admin billing setup to **Settings → Billing & invoices** with a link from Billing. Keep the customer storefront separate.

**Billing** has two everyday tabs, **New Bill** and **Bill History**. One shared bill screen serves the shop counter and **Events → Sell**. Keep **Shop counter** or the selected event name in view. Switching locations with items in the cart must never redirect a sale or silently discard the cart. Use separate drafts or ask before leaving. An event sale returns to the same event for the next customer. Packing and returning are separate actions.

**First working milestone** — A seller scans two physical cars, sees one row with quantity two, taps UPI for the full amount, then chooses **Generate Bill** once. The next screen shows the bill number, **Print**, **Download PDF** and **Next customer**. The cashier can reopen the same bill in history. No customer information, product typing, extra review screen or settings are required.

## How to run one step

Select GPT-6.2 Sol with medium reasoning. Give it the following prompt, substituting the step number. The next task after preview review is 7.

> Read docs/tiny-kars-shop-build-plan.md and implement only step 7 in the existing application. Reuse the reviewed layout in src/production/admin/billing-preview without shipping sample data. Inspect the current code and tests first. Respect the confirmed decisions and call out assumptions. Keep existing data and unrelated edits intact. Add the smallest end-to-end change for that step, verify its acceptance checks, then stop. Report what changed, files touched, checks run, failures or skips, and how a shop user can try it. For a UI change, include desktop and phone screenshots. Do not deploy or change shared data as part of this prompt.

Each step should produce a reviewable change. Use the same prompt for the next task in the sequence below after review. A design step uses sample data only. Run migrations against a disposable database before any staging changes.

## Delivery order

The numbered sections below these phases are task references. Complete each phase in this order.

1. **Billing preview · built locally.** Use the sample New Bill and Bill History screens to review the two templates. Test 100001 and 100002 together, repeat a scan, split the payment and print a sample bill. This phase uses temporary data. Tasks — 1.
2. **Connect billing to the shop.** Use real inventory, enforce permissions and validate prices. Save each sale, payment breakdown and stock movement together. Verify printed invoices and reprints against the same bill ID. Tasks — 7 and 8.
3. **Products, purchases and stock.** Preview the remaining sheets, then add global serials, purchase costs, editable products and inventory, loose cars and the full label designer. Tasks — 1A, 2, 3, 4, 4A, 5, 5A and 6.
4. **Events and corrections.** Finish packing, sales, returns, cash reconciliation, missing approvals, detailed history filters, Excel export and same-day bill edits. Tasks — 8A, 9 and 10.
5. **Reports and storefront.** Add profit and stock reporting, fix the cropped banner, publish real flagship cars and simplify the remaining screens. Tasks — 11, 12 and 12A.
6. **Staging trial.** Run a full shop day with actual scanner and printer hardware. Verify accounts, stock, bills and reports before a production decision. Tasks — 13.

Retest billing after serial and price changes. Keep historical invoices with unknown costs marked unknown. Apply the shared usability rules throughout.

## Decisions and boundaries

- **Confirmed scan rule.** In both counter and event billing, the first scan adds a row. A different serial for the same model increases the quantity in that row and adds its price. An identical serial leaves the quantity, total and stock unchanged. A different model starts another row. Show individual serials on expansion and allow removal of the selected piece.
- **One physical car, one code.** The product SKU identifies a model. For example, two cars under SKU `781312-P000002` can carry `100001` and `100002`. The next car of any brand or series gets `100003`. The printed Code 128 value and readable serial agree. The internal unit ID stays stable.
- **Existing labels are samples.** Renumber the sample units from 100001 and provide a replacement label list. Never silently renumber future production stock.
- **Duplicate codes are blocked.** The Super Admin sees which car owns the attempted code and must choose another. A damaged sticker only needs a reprint.
- **Event edits.** A seller can edit their own bills at an assigned event on its calendar date. Admins can edit all bills at that event that day. Keep separate Super Admin controls over stock adjustments, opening cash, inflow and outflow. Use the server clock in Asia/Kolkata.
- **Scope.** Counter and event payments are amounts staff record after receiving payment. Keep online Razorpay verification, order status, notifications and checkout credentials unchanged. Only Admin and Super Admin can read purchase prices and profit. Enforce this on APIs, reports, exports and dashboards. Never display costs on customer documents or the storefront.
- **Homepage.** Public visitors can see curated featured cars and their prices. Keep all other product access rules, including sign-in for protected details. Use a narrow public response with no cost data or unpublished stock.
- **Custom stock.** A loose car from a store pack, a vendor piece or an item of unknown origin can be custom stock. Do not infer the category from the presence or absence of a SKU.

## Recommended defaults to review

Use existing MRP for the sticker price. Let Admin and Super Admin maintain sticker prices, purchase costs and selling defaults, including audited corrections from history. Sellers edit their own eligible event bills within existing price and discount permissions. Keep closed events under Super Admin review. Require all tendered amounts to equal the total before issuing a paid bill. Let Admin and Super Admin manage featured cars. These are proposed defaults where permissions or business rules were left open.

## 1. Review the billing and history screens first

Use the two reference screenshots for the editable bill and history table. Show the seller only **New Bill** and **Bill History** inside Billing. The screen title identifies the counter or the event. The product sheet is always the preview. Keep event packing outside the bill.

Show today’s date and “Bill number assigned on save”. Default to **Walk-in customer**. Put the cursor in **Scan barcode or type number** on entry. Enter adds one piece and returns focus for the next scan. Keep a small **Find product** fallback for a damaged label. Show latest scan feedback and **Undo last scan**. Never trigger the final submit from a scanner’s Enter key or steal focus while typing a payment. Use sticky headings and right-aligned rupees. On phones keep the amount due and action visible, with SKU and serials in expandable details.

Keep **Customer details** (name and mobile), **Discount / coupon** and authorized **Add custom item** out of the main path. Keep less common existing options such as bank transfer under **More**. Show a clear message for each invalid scan, such as “100001 is already on this bill.” Preserve valid rows and focus. Show the model, price and net automatically. A tracked item always requires its physical serial.

| No. | SKU | Product | Qty | Price | Discount (₹) | Net |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 1 | 781312-P000002 | Skyline | 2 | ₹500 | ₹100 | ₹900 |
| 2 | 781312-P000003 | Mustang | 1 | ₹300 | ₹0 | ₹300 |

The example has no extra tax or shipping. **Subtotal ₹1,300 · Discount ₹100 · Total ₹1,200**. Never apply a discount twice. Put payment on the right on a laptop and below items on a phone. **Cash**, **UPI** and **Card** each fill the full amount with one tap. **Split payment** reveals editable amount fields only when needed. Enter ₹500 cash and suggest the remaining ₹700 as UPI or Card, letting staff select and adjust the method. Show **₹0 remaining**. ₹699 UPI instead leaves **₹1 still due**. Show excess just as clearly. Record only payments staff have confirmed receiving. Never claim electronic verification for a manual payment.

Keep **Generate Bill** as the single final action. A save in progress disables a second submit. On success, show the number, total, payment breakdown and **Print**, **Download PDF**, **Next customer**. Reset the scanner for the next bill on request. A print failure offers **Print again** on the saved invoice. A connection failure preserves the cart and checks the previous submission before retrying.

**Bill History** opens on today’s bills with bill number, time, customer or Walk-in, payment, amount and actions. Put search, date and stock type above the table. Place additional filters and Excel export under **More filters** and **Export**. Offer **View**, **Print** and **Edit** only where allowed. Open the latest eligible revision. Use existing history until step 9 adds all filters and step 10 adds event edits.

**Check** — Show counter and event variants on laptop and phone. Complete a walk-in UPI sale with two scans and two button presses. Demonstrate one wrong scan, undo, a damaged label lookup, ₹1 still due, successful split payment, a print retry and finding today’s bill. No writes in this preview.

## 1A. Review Events, Products and Inventory with sample data

Keep the same visual rules as New Bill. Use a left-pinned name or barcode column, clear units, fixed headers, visible totals and a single main action for the selected task. Tab and Shift+Tab move between editable cells. Enter commits one entry. Escape cancels it. Display pending changes and row errors in text. Switch to a short card per item on phones with the most important action in view. Preserve keyboard focus, typed values and scroll position after a validation error.

Show three short demonstrations before wiring data. First pack three cars, sell one and check two returns. Repeat with the last car unaccounted for. Then correct a model’s brand and price. Finally scan one physical piece in Inventory and review a count discrepancy. Include an empty event, a seller without an assignment and a Super Admin making a bulk edit. Have a first-time user explain what the next scan will do on each screen.

**Check** — Build sample-only navigation among all five previews from steps 1 and 1A. Staff can identify the current event, scan action, unsaved changes and next button without instructions. Check at 390 and 1366 px with keyboard-only navigation. Keep this step independent of database changes.

## 2. Number every car across the store

Replace only the unit allocation in `server/catalogue/series-codes.ts`. Preserve the model SKU generator. Use a database-backed global allocator from 100001, enforce normalized uniqueness and skip codes taken by manual assignments. Treat codes as strings. Accept larger values past 999999. Use the same allocator for stock adjustments, CSV, vendor receipts and all other unit creation paths.

Add a separate one-time sample migration command with dry run, staging or local guard, stable ordering by creation time and ID, old-to-new mapping, transaction and rerun protection. Handle collisions while moving codes. Update active references by unit ID, retain issued invoice snapshots and historical lookup, and provide a replacement print list. Reconcile quantities, states, reservations and event balances before and after. Rehearse restoring the mapping before any new sales.

**Check** — Two identical cars and a different brand receive 100001, 100002, 100003 on a clean run. Concurrent receipts never collide. The next new unit follows the sample range. Repeating the migration leaves assignments unchanged. Old paper labels prompt staff to replace them.

## 3. Give Super Admin a safe barcode editor

Extend `admin/Settings.tsx`, `Inventory.tsx` and `server/catalogue/admin.ts`. Search by model, SKU or serial. Show each physical piece, its state and current label with **Assign**, **Change barcode**, **Download** and **Reprint**. Support typing or scanning a replacement. Preview before saving. Check permissions server-side, record who changed what, when and why, and show **Print replacement** after saving.

Use a stable unit ID for sale, reservation, event and return links. Detect stale scans at submission. Allow a code change in any state while preserving the state and old sale snapshots. Keep retired codes searchable for audit and unavailable for accidental reuse. Reject duplicate saves even from two tabs. Example feedback — “100002 already belongs to Skyline, SKU 781312-P000002. Enter another number.”

**Check** — An admin or seller cannot change a code through the API. Renaming a reserved unit keeps it at the same event. An old scan cannot sell a different car. Reprinting the same barcode leaves stock and the sequence unchanged.

## 4. Record vendor purchases and the three prices

Extend `server/catalogue/receipts.ts`, `SupplierReceipt.tsx`, `Products.tsx` and the admin navigation. **Purchases → Add purchase** accepts a manual sheet or the existing PDF review. Store vendor, invoice reference, purchase date, SKU, quantity, per-piece cost, sticker price, selling price and totals. Make the PDF optional. Allow **Record only** for a past purchase and **Receive stock** for new goods. Make the effect on inventory explicit before saving, and ensure receipt retries cannot duplicate units. Provide searchable, dated vendor history and a detail view with linked serials. Handle old receipts without inventing line costs.

Use MRP as sticker price by default. Keep the catalogue selling price as the proposed price for a new sale. Store a default purchase price on the SKU and the actual cost for each received batch linked to its units. The **sold price** is the amount actually charged per item after discounts. Capture sticker, cost and sold values at sale time for counter, event and paid online invoice lines. Keep historical prices stable when a product changes. Allow authorized price corrections with an audit record. Correct resulting amounts through the transaction that owns them.

**Check** — Recording old paperwork changes no stock. Receiving two units adds exactly two serials. Selling two batches bought at different prices uses each unit’s own cost. A repeated supplier invoice is flagged even across manual and PDF entry. Missing cost is shown as unknown.

## 4A. Edit Products like a spreadsheet

In `src/production/admin/Products.tsx`, replace the icon-only path to common edits with **Edit products** and visible **Edit details**. The first view shows photo, model, SKU, brand, series, sticker price, selling price, available count and publication status. Keep **Add product**, **Receive purchase** and **Print labels** easy to find. Group templates and imports under **Import / Export**. Show a clear checklist when publishing is blocked, including which photos are missing. Preserve the current five-photo rule unless separately changed.

Let Super Admin correct names, SKU, brand, series, year, scale, condition, variants, descriptions, tags, offers, rarity, sticker price, purchase default, selling price, grams, dimensions in mm, alert level, image slots and display order, and publish or archive products. Offer linked purchase or bill corrections for historical values. Put **View pieces** beside each model. Keep existing Admin permissions for ordinary fields. Enforce special overrides in the API.

Brand and series are currently locked in the form and API. Provide a Super Admin **Correct product details** action with a before/after preview. Keep the existing SKU by default when correcting brand or series. Handle an explicit SKU change separately with duplicate checks, searchable old references and a warning about CSVs and printed labels. Preserve stable product IDs, physical serials, open reservations and issued documents. Update `server/catalogue/admin.ts`, import matching and catalogue search together. Never silently create another product from an old SKU.

**Customize columns** lets Super Admin show, hide, resize, pin, rename and reorder headings, choose required optional data, save views and restore defaults. Allow additional text, number, date and dropdown fields, such as paint colour or rack number. Keep field IDs stable, archive unused fields without deleting values, and start custom data as internal only. Define which fields are included in search, forms and exports. Layout changes cannot relax access rules or remove required identifiers.

Support pasting rows from Excel, filling a selection and filtering before bulk update. Specify whether an edit affects selected rows or all matching rows. Show a preview such as “12 prices changed, 2 rows need attention.” Highlight errors by column, preserve unsaved edits, offer **Discard** and **Save changes**, and warn before leaving. Validate versions and the full selection before committing. Record actor, old and new values and time. Support review and reversal of a saved change when it is still safe.

**Check** — Correct a brand, rename a SKU, reject duplicates, import using the old reference and verify the same pieces and past invoices. Paste prices into filtered rows with one invalid value. Confirm no unintended saves. Test two simultaneous editors, a custom dropdown, a saved view, a reset and protected costs in every export and public response.

## 5. Handle loose cars, opened packs and one-off vendor stock

Keep **Regular** and **Custom** as stock types. Track the source separately as **Opened pack**, **Vendor**, **Other** or **Unknown**. A vendor purchase can also be regular stock. Store the classification on the received piece and snapshot it on sale. Keep existing manual invoice lines distinguishable when the source is unknown.

Add **Inventory → Open a pack**. Scan an available pack, enter the number of pieces and review a prefilled grid of child names, optional existing SKU matches, prices and cost allocation. For example, a six-pack costing ₹600 can start at ₹100 per piece. Allow unequal allocations whose sum equals the known pack cost, distributing rounding remainders exactly. If cost is unavailable keep it unknown. Show **1 pack removed · 6 loose cars added** before committing.

Retire the original pack from sale and create linked individually barcoded pieces atomically. Preserve the pack barcode for history. Do not book a new vendor purchase for this conversion. Block repeated opening, frozen or sold packs, and packs committed to another order. For an event-reserved pack require a Super Admin transfer or adjustment before conversion. Record who opened it. Allow correction of a mistaken split only if all children are accounted for, with a recorded reversal.

Add **New custom item** to purchases and inventory. A one-off item can use a short name, quantity, selling price and optional source or cost without requiring a supplier invoice. Assign a unique serial to every physical piece. Reuse an existing SKU or create a private quick-entry SKU. Keep manual non-inventory bill lines separate and visibly marked as having no stock effect. Default to Admin or Super Admin creating or splitting stock. Sellers can scan eligible custom pieces like other stock, including at events after allocation.

**Check** — Open one pack, sell one piece and verify five remain. The pack cannot also be sold. Six costs add back to the pack cost. A loose vendor car with no invoice can be received, labelled, allocated, sold and found under Custom without counting a second purchase. Unknown cost never silently becomes zero.

## 5A. Edit Inventory by model or by physical piece

Extend `Inventory.tsx` with **Stock by model**, **Individual pieces** and **Change history**. Search by barcode, SKU or name in one field. Resolve a scan to the exact unit across all pages, including when more than 500 pieces exist. Show location and status separately. Distinguish available in shop, reserved online, at an event, frozen, missing and sold. Link to the relevant event, order or bill where permitted. Let staff switch between the model and its pieces without losing their filters.

Let Super Admin edit stock from a row, including the low-stock alert, rack, notes, condition, source and linked barcode. Offer **Receive**, **Count stock**, **Move**, **Freeze / Unfreeze**, **Reprint** and **Report missing / Found** as appropriate. A mistaken link to the wrong model needs a reviewed transfer that updates both models together and preserves unit history. Route sold or committed pieces through the original bill, event or order correction. Keep cost and stock permissions server-side.

Allow typing a physical shelf count for the selected location. Compare it with available pieces there and explain any difference. Example — “Expected 8, counted 6. Identify the 2 pieces to check.” Scan the six present pieces or select the two affected serials, enter a reason and review the impact. Do not remove arbitrary serials. A higher count checks for misplaced or previously missing pieces before issuing new codes for verified new stock. Link stock received from a vendor to one purchase receipt. Distinguish counting from receiving to avoid double additions.

Use a transaction with a retry key, reason and before/after movement log. Show a read-only history of changes by person, date, reason, model and serial. Correct errors through a linked reversal. Recheck availability at save, including concurrent event packing and online reservations.

**Check** — Starting with 8 available, 2 at an event and 1 frozen, a shelf count of 6 flags exactly 2 shop pieces. No event or frozen unit changes. A duplicate scan, repeated save or stale count cannot change stock twice. Finding a missing unit restores the same serial. Verify a model transfer and its movement history.

## 6. Make the entire label editable

Extend `Labels.tsx`, `Settings.tsx` and the label renderer in `server/catalogue/admin.ts`. Open **Design label** with an immediate example and a real-unit picker. Provide the current label as the starter template. Let Super Admin add, hide, move, resize, align, rotate and reorder the logo, text, model, SKU, brand, series, sticker or selling price, website, social handle, readable serial and barcode. Include fonts, sizes, margins, label dimensions in mm, grid snapping, numeric position controls, undo, redo, duplicate, save as, default and reset.

Store named versioned templates with validated elements. Render one shared layout for preview, individual download, thermal and A4 sheets. Keep the barcode bound to the chosen unit. Warn about clipping, low contrast, excessive density and insufficient clear space around the bars. Require a readable code for a scannable unit label. Preserve the reprint log and support printing one damaged label by serial.

**Check** — Move a field, change a font, add a logo, save two templates and reopen them. Compare print and preview at actual size. Decode the generated barcode independently. A physical Windows or Mac print-and-scan trial remains a separate verification.

## 7. Connect the billing sheet to actual stock

Wire the permanent Billing and Events shortcuts through `src/production/Layout.tsx` and `src/production/admin/AdminLayout.tsx`. Retain existing seller landing behavior, role checks, invoice URLs and a direct route back to history. Preserve existing Super Admin access to invoice settings when moving the entry. Use the current unit identity and price services, then repeat the same tests after the serial and purchase upgrades.

Reuse the same cart and preview in `src/production/admin/Billing.tsx` and the selling section of `Events.tsx`. Keep the existing rapid scan queue and keyboard input. Group identical SKU and price rows while retaining an expandable list of serials. Show which car will be removed. For tracked stock, increasing quantity asks for the next unique scan. Search can select an exact available piece. A custom line can use a typed quantity where permitted.

Use one server calculation for preview and final submission. Validate stock, event membership, prices, coupon eligibility and discount permissions again on save. Make price and discount changes visible in the row. Prevent double-counting line discounts and bill discounts. Allocate bill reductions in paise with deterministic rounding. Preserve existing online coupon policies. Keep optional customer details collapsed or compact. Never expose cost in a customer preview.

**Check** — A rapid sequence adds each valid unit once. Reject repeated, frozen, sold, missing and wrong-event units with plain-language messages. A draft changes no inventory. A competing sale or stale price requires a refresh before saving. Double-clicking Generate produces one bill and one stock movement.

## 8. Split payments between Cash, UPI and Card

Finish the post-save flow from step 1. Show the saved invoice on the same shop or event context, with Print, PDF and Next customer. Use the existing invoice ID for every reprint. Preserve the submission key on retries. Check one effective sale, payment breakdown, stock change, invoice and history entry after lost responses or repeated clicks.

Add a payment breakdown linked to a bill or revision. Keep existing single-method bills readable, including bank transfers. In the payment panel support **All cash**, **All UPI**, **All card** and directly editable amounts. Suggest the remainder while allowing changes. Show short or excess amounts immediately. Validate nonnegative integer paise and exact agreement with the payable amount on the server. Save payments, invoice and stock in one database transaction.

Update `server/billing/routes.ts`, `events.ts`, `event-report.ts`, `InvoiceDocument.tsx`, downloads, accounting exports and event close. Sum only the cash portion into the drawer. Reconcile UPI and card separately. Preserve existing cash float, expenses and adjustments. Leave online payment confirmation alone.

**Check** — ₹500 cash and ₹700 UPI settle ₹1,200. ₹500 plus ₹699 leaves ₹1 due. ₹500 plus ₹701 shows ₹1 excess. Reject both mismatches. A three-way payment and a legacy cash-only invoice agree across history, report, printed bill and closing totals.

## 8A. Run an event from one workbook-style screen

Use `Events.tsx`, `server/billing/events.ts` and `event-report.ts`. Keep the event list searchable by date, name and open or closed status. Include assigned staff, packed, sold and remaining counts and **Open event**. For an empty list use **Create event** for managers and “No event assigned. Ask your Super Admin to add you” for sellers. Keep the current event name, date, status and active action visible on every sheet. On phones keep the scan field and action visible without horizontal scrolling.

| Sheet | What the user does | What changes |
| --- | --- | --- |
| Pack cars | Scan barcode, check model and quantity, then **Confirm packed cars** | Reserve those exact pieces at this event. No sale or receipt. |
| Sell | Scan reserved pieces into the shared billing sheet, take payment and **Generate bill** | Mark those pieces sold once. Show same-day edits through Bill History. |
| Bills | Filter by seller, bill, payment, date, item and serial | Show the latest version and authorized actions. |
| Money | Review cash, UPI, card, expenses, cash in and cash out | Recalculate expected cash and show a difference against the count. |
| Returns and closing | Scan returned pieces, check unaccounted serials, then **Review and close** | Return verified pieces to shop stock on close. Require approval for unresolved losses. |

Show a permanent scan cue such as **Packing cars · no sale** or **Selling · adds to bill**. The scanner populates only the active sheet. Finish queued scans before switching, preserve drafts per event and task, and block stale changes. Allow undoing an unsaved scan. A duplicate or wrong-event scan should name the problem and the next action. Keep **Event settings** separate for the name, date, seller assignments and opening amount.

For a summary row, show SKU, model, packed, sold, expected back, scanned back and still to check. Expand to see exact serials. With 10 packed and 6 sold, expect 4 back. After scanning 3, show **1 to check** and its number. Compare serial sets, including for equal counts. Only label a piece missing after Super Admin approval. Do not infer theft. Distinguish interim reports, closed reports and subsequent recorded corrections.

Calculate expected drawer cash from opening cash plus cash payments and cash in, less cash expenses, refunds and cash out. Count each adjustment once. Separate UPI and card reconciliation. For example, ₹500 opening plus ₹700 cash sales and ₹100 cash in less ₹200 expenses and ₹50 cash out gives ₹1,050 expected. A count of ₹1,000 leaves ₹50 short. Show the difference and require an explanation. Export the same totals and serial detail to Excel and PDF with access checks.

Retain current permissions. Assigned sellers get **Sell** and **My bills** with own same-day edits. Admin and Super Admin can pack, sell, record normal expenses, check returns and close balanced events. Super Admin controls seller assignment, event settings, independent stock releases, cash corrections, missing approvals and post-close corrections. A seller must never gain stock or cash adjustment rights through a pasted row, keyboard shortcut, export or direct request.

**Check** — Try the example above, duplicate and wrong-event scans, a same-count serial mismatch, a late sale during returns and a second close. Test clean closure, missing approval, a split bill edit and opening a closed report. Verify reservations, shop availability, sales, drawer and exported totals agree.

## 9. Make Bill History a searchable spreadsheet

Replace the latest-200 query with server-side filters, sorting and pagination that preserve role restrictions. Add **Today**, **This month**, a date range, stock type (All, Regular, Custom or Mixed), custom source, shop or event or online, event name, seller, payment type, invoice, customer, SKU and serial search. Show summary totals across the full filtered result, a clear filters button, print and Excel export. Use compact rows for date, bill number, customer, source, payment breakdown, amount, received, balance and actions. Expand a bill into item rows with sticker, purchase and sold prices according to access. Provide authorized Edit actions for all three values, routed to the product, receipt cost correction or billed sale revision respectively. Show the scope of each change. Include **View**, **Print**, **Edit** when permitted and **Changes**.

For bills with more than one kind of item, show a distinct mixed indicator. Let each applicable filter find the bill and distinguish the matching line subtotal from the full bill amount. An invoice counts once even when several lines or payments match. Use the same filters for export. Prevent spreadsheet formula injection and preserve serials as text.

**Check** — Verify a match older than the first 200 rows, a mixed bill, a split payment and a corrected invoice. Compare filtered totals with exported rows. Check seller visibility via the API, screen and export.

## 10. Edit an issued event bill on the event date

Add **Bill History → Edit → Review changes → Save revised bill**. Load the existing sheet with customer, scanned items, permitted prices and discounts, payment amounts and a required reason. Show the previous and revised total and any amount to collect or refund. Require staff to record the settlement before saving. Do not imply that recording a change moves money through a payment provider.

Keep existing invoice protection triggers. Store linked revisions, original invoice number, revision number, actor, timestamp, reason and before/after values. Show the latest version by default and mark revised printouts. Only one version contributes to sales and profit. Use a version check and transaction locks on the event, bill and affected units. Return removed units to that event’s reserved stock and mark added event units sold. Reconcile payment differences and accounting exports once. Leave independent cash and stock adjustments restricted to Super Admin.

Enforce the assigned seller, bill owner, event date and bill issue date on the server. Admins may edit all that day’s event bills. Proposed close rule — once reconciled, route further changes to a Super Admin correction workflow that records any effect on the closing report. Keep past-day changes auditable. Exclude online and ordinary counter bills from this new seller permission.

**Check** — Test a seller’s own bill, another seller’s bill, an unassigned event, admin, 23:59 and 00:00 IST, closed event, simultaneous edits, a serial swap and a payment-only edit. Each failure leaves amounts and units unchanged. A revision to an already exported bill creates a reconciliation entry without posting another full sale.

## 11. Show useful figures on the main dashboard

Extend `Dashboard.tsx` and its reporting queries. Add date, event, channel, vendor and SKU filters where applicable. Show net sales, vendor purchases, units sold, discounts, stock at known cost, cash, UPI, card, top models and event performance. Drill through to the matching bills or purchases. Deduplicate paid online orders linked to invoices. Include existing corrections, returns, voids and refunds once. Reconcile to Bill History.

Calculate gross profit on merchandise after discounts and returns, excluding tax and shipping, less the cost of the actual pieces sold. Show how many sold units lack cost. Exclude those sales from the known-cost margin calculation and label incomplete results. Keep event expenses separate from gross profit. Do not subtract all vendor purchases a second time.

**Check** — For the sample ₹1,200 sale, two pieces costing ₹300 each and one costing ₹200 give ₹800 cost and ₹400 gross profit. A later default-price change leaves historical profit unchanged. A revised sale changes the report once.

## 12. Fix the homepage and showcase real cars

The staging review at 1152 px and 390 px shows the separate header logo, plus a cropped second logo and clipped top edge of the mascot in the garage banner. `Home.tsx` currently uses one 1600 × 900 image. `storefront.css` crops it to 1600 × 712 and moves it up. The illustrated cars cannot change independently. Lower product rows already use catalogue queries.

Build a responsive garage with a clean background, a fully visible mascot, one complete logo and a real **Shop Now** link. Use separate artwork without the existing baked-in cars, navigation or button. Reuse original brand artwork if available or prepare clean layers for review. Include a phone layout with swipeable featured cars and large price text. Do not overlay new cars on the old ones.

Add **Settings → Homepage → Featured cars**. Let authorized staff pick published products, upload a display photo or reuse an existing one, reorder, preview desktop and mobile, hide and publish. Use the catalogue selling price, with an explicit link to edit it and explain the store-wide effect. Each car links to its own product, preserving the destination through sign-in where required. Allow guests to see the featured selection and current selling prices without opening the rest of the catalogue. Refresh after price and stock changes. Automatically hide unpublished products and replace unavailable cars with eligible stock or show a fallback without broken links. Use a minimal featured-product response and enforce public visibility on the server.

**Check** — At 390, 768, 1152 and 1440 px, verify the full mascot, logo, readable prices, touch controls, product link, keyboard access, guest and signed-in behavior. Replace an image, update a price and unpublish a car without redeploying. Test empty selection and a failed image.

## 12A. Make the whole site easier for a first-time user

### Findings and priorities

A read-only staging walkthrough at 1366 and 390 px covered guest, signed-in shopper, seller and Super Admin routes. The existing admin menu has 14 entries for Super Admin. Products, Inventory and several reports use tables wider than a phone even where the page fits. Product brand and series are locked after creation. The label preview needs a selection. The assigned seller detail screen and populated checkout require separate scenario tests. The following changes are recommendations.

1. **Daily staff tasks first.** In `AdminLayout.tsx` and `Dashboard.tsx`, show role-specific shortcuts to **New bill**, **Today's events**, **Receive stock**, **Find a car** and **Print labels**. Keep Billing and Events visible at the top level as specified above. Group the remaining links under Dashboard, Products & stock, Orders & customers, Reports and Settings. Keep familiar URLs. Use matching menu and page names, including **Products**, **Inventory**, **Customers** and **Offers and shipping**. Explain technical words where needed, such as “SKU · model code” and “Barcode · one piece.” Provide a visible way back from a bill to its event.
2. **Make common actions obvious.** Show the next action when a list is empty or blocked. Use labelled buttons for editing and printing. Provide a barcode test box that echoes a scan without adding or selling stock. Keep a sample label in view on entry and offer an immediate real-unit preview after a scan. Keep advanced settings behind **More options**. Use **Review changes** for bulk actions and **Cancel** without data loss for drafts.
3. **Shopper journey.** Use plain labels such as **Cart** and **Wishlist** next to the branded wording. Tell guests what needs sign-in before redirecting them and return them to their chosen car after sign-in. Keep prices, stock, delivery PIN check, shipping cost, final amount and payment status easy to find. Provide clear next actions for an unavailable PIN, unconfirmed payment, empty cart or pending verification. Make order tracking, invoice download, addresses and password recovery easy to reach. Do not promise delivery until a rate is available.
4. **Orders and less frequent tasks.** Show one next action per order and highlight delayed or blocked orders. Keep shipping rules separate from discount setup. Group points, store credit and refunds with a clear description of whether an action only records a payment or actually sends money. Explain each role in Team, show the before/after access, and keep accounting sync and the activity log in advanced tools. Link errors to the relevant job or order.
5. **Phone and accessibility.** On small screens use a compact summary and an expandable row for details. Keep critical status and actions visible. Support keyboard use, clear focus, touch targets, readable labels and errors announced in text. Preserve filters when returning from a detail view. Give the user a visible save state and a way to retry safely after connectivity returns.

**Check** — In a disposable environment invite a first-time staff member to find a car, correct a price, receive and label a piece, sell it, find its bill and close a sample event without coaching. Record where help was needed. Test guest sign-in return, order tracking and unavailable checkout. Exercise each role, including delivery staff, at desktop and phone widths. Check keyboard navigation and accessible names. Treat hardware and user trials as pending until actually observed.

## 13. Rehearse the whole shop flow and release to staging

Use additive migrations registered in `server/migrate.ts`. Preserve already-applied SQL and invoice triggers. Run the following checks from the project root as relevant during each step and as a full set before staging.

```sh
npm run check
npm run check:server
npm run lint
npm run test
npm run test:integration:local
npm run test:production-ui
npm run build
```

Add regression coverage in `server/storefront.test.ts` and `tests/production/`. Exercise role checks directly through the API as well as through Playwright. Record actual passes, skips and failures. Verify both a fresh database and an upgrade from existing samples. Take a staging backup and verify the restore procedure before renumbering. Keep the previous app release available. If a rollback is needed after sales resume, reconcile new transactions before restoring any data.

Run a shop rehearsal with one vendor receipt and three pieces. Print three labels, damage and reprint one, scan two into an event, sell one with cash and UPI, correct the bill to swap the sold unit, return the remaining car, and close the event. Verify one sold, two available, zero missing, one effective invoice and the correct drawer amount. Repeat with one unreturned piece and confirm its exact serial appears in the missing list. Check a separate counter sale and an online test order.

Add a separate regression for the expanded scope. Edit a model and a custom column, scan an individual piece, count a shelf, pack an event, reconcile a short return, and compare the inventory log with the event report. Test duplicate saves and direct role denials. Confirm the storefront never receives private fields.

Use real shop hardware for the final thermal print and USB or Bluetooth keyboard-mode scanner check. Keep simulated Playwright scans and real-device results separate. Update the staging guide with screenshots. Deploy only the reviewed build to staging when requested, then repeat the smoke checks there. Production deployment is a separate decision.
