# Tiny Kars staging user guide

Walk through four Tiny Kars roles and show how team access, inventory, billing, events and customer
accounts fit together. The walkthrough uses the staging site and its sample records. The main site
continues to show the maintenance page.

[Staging site](https://staging.tinykars.com/) · [Sign in](https://staging.tinykars.com/account/login)

## Sign in and switch roles

The presenter has a separate staging login for each role. Use a private browser window for the
next role or sign out before switching accounts. Keep the super-admin password with the presenter
and give each team member their own account when setting up the live site.

| Role        | Starts at    | Main capabilities                                                                                                                                                                                                                                  |
| ----------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Super admin | Dashboard    | All admin operations. Assign team roles, review series code prefixes, manage vouchers and shipping, configure invoice and tax settings, and manage loyalty rules and manual point or store-credit adjustments.                                     |
| Admin       | Dashboard    | Manage products, CSV imports, photos, stock, barcode labels, collectors, orders, event sales and reports, billing, and eligible refunds. View audit history. Super-admin controls cover team roles, commercial rules, and manual points or credit. |
| Seller      | Billing desk | Search the published catalog by name or model SKU, create counter-sale invoices, record payment methods, and reopen, print or download their own offline invoices.                                                                                 |
| Collector   | Shop         | Browse the catalog after sign-in and see their own account, orders, rewards, saved addresses and store credit.                                                                                                                                     |

The seller's invoice list contains only offline invoices issued by that seller. Collectors have access
to their own account data.

## 1. Super admin sets up the team

1. Sign in as **Super admin**, then open **Team & codes**.
2. Enter a team member's verified account email, choose **Seller** or **Admin**, and click
   **Update access**. The person creates and verifies their account before you assign the role.
   They sign in again when their role changes.
3. Show where the super admin manages **Offers & shipping**, loyalty rules, and **Billing settings**.
   Staging invoice numbers use the **DEMO** prefix. Use the prepared logins to demonstrate the
   other roles without changing their access during the presentation.

[Team & codes](https://staging.tinykars.com/admin/team)

## 2. Admin manages products and events

1. Open **Products** and search for `DEMO-SKYLINE`. Show the SKU, price, five images, and stock.
   **Download template** provides the catalog CSV format. **Import CSV** previews and validates
   rows before they are committed. New imports are drafts until published.
2. Open **Barcode labels**, search for the SKU, add a label and open the print preview. A keyboard-mode
   scanner types the model SKU into the focused input. Typing the same code works for the demo.
3. Open **Events** and select **[DEMO] Weekend Collectors Booth**. It starts with a ₹100 cash float.
   In **Take stock**, search or scan a model SKU, choose the product and enter the number of units.
   Reserved units move out of shop availability while the event is open.
4. In **Record a customer sale**, scan or type each reserved model SKU or enter quantities directly.
   A repeat scan adds one more unit. A different SKU adds another line. Choose **Cash** or **UPI**
   for the bill and click **Issue event invoice**. The issued invoice is visible in both the event
   history and the Billing Desk. The payment field records how staff received payment.
5. Record expenses with their payment method. At closing, enter physical returns, counted cash,
   and actual net UPI. Review differences, close the event, and click **Download event PDF**.
   The report includes individual invoice items, payments, expenses, returned units, and closing
   totals. The open event report is marked interim.

For a quick demonstration, open the closed **Collectors Pop-Up**. Three Porsches were taken, two
were sold, and one was returned. The event lists one cash invoice, one UPI invoice, and a ₹25 table
fee. Both closing differences are ₹0.

[Products](https://staging.tinykars.com/admin/products) ·
[Barcode labels](https://staging.tinykars.com/admin/labels) ·
[Open sample event](https://staging.tinykars.com/admin/events/663231c8-f256-4d26-a880-000000000023) ·
[Closed sample event](https://staging.tinykars.com/admin/events/663231c8-f256-4d26-a880-000000000003)

## 3. Seller records a counter sale

1. Sign in as **Seller**. The browser opens the **Billing desk**.
2. Enter a walk-in customer name. Click **Catalogue model 1**, scan or type `DEMO-SKYLINE`, and
   choose the result when it appears. Show the catalog price and available stock.
3. Enter quantity and choose the received payment method. If you want to commit a staging sale,
   use a clearly labeled demo name and click **Generate bill**. The invoice is saved and the
   catalog stock decreases. Open it from **Issued bills** to print, save as PDF, or download.
4. To show an already-issued bill without creating a sale, switch back to **Admin** and open
   `DEMO-2026-000001`. This preloaded invoice was issued under another login.

[Billing desk](https://staging.tinykars.com/admin/billing) ·
[Preloaded sample invoice](https://staging.tinykars.com/admin/billing/invoices/9138bb70-ab1e-4118-8bcd-447faedfdefe)

## 4. Collector views their own account

1. Sign in as **Collector** to open the **Shop**. Search for the sample cars, open a product and
   show the photos. Add a car to the cart if you want to demonstrate selection.
2. Go to **Account** and show the customer's orders, saved addresses, and **Rewards & credit**.
   A collector is a registered customer. A walk-in name on an invoice stays part of that invoice.
3. The demo collector is **[DEMO] Aarav Collector**. Online checkout is disabled on staging while
   Razorpay is pending. Live WhatsApp confirmations and live Tally are also pending.

[Shop](https://staging.tinykars.com/shop) · [Account](https://staging.tinykars.com/account)

## 5. Finish with loyalty, refunds and audit

1. Switch to **Super admin**. Open **Collectors**, find **[DEMO] Aarav Collector**, and click
   **View collector → Adjust points or store credit**. The finance screen opens with Aarav
   selected. Enter a point amount or a credit amount, add a reason, then save. Reopen the collector
   profile to show the balance.
2. An **Admin** or **Super admin** can open **Loyalty & refunds** and record a refund against an
   eligible paid online order. Select the order, amount, reason and refund method. **Store credit**
   credits that collector's wallet. **Original payment method** requires a Razorpay payment.
   Staging has no eligible paid order, so show the refund screen as a walkthrough.
3. End at **Audit logs** and show the trace of team changes and event actions. Finish with the
   **closed event PDF**, which ties together the event invoices, inventory and reconciliation.

[Collectors](https://staging.tinykars.com/admin/customers) ·
[Loyalty & refunds](https://staging.tinykars.com/admin/finance) ·
[Audit logs](https://staging.tinykars.com/admin/audit)
