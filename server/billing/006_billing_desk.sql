-- Billing desk (client decision, 27 Dec 2026): one row per scanned SKU at its own sticker price,
-- a discount in rupees on any row, single cars sold out of a boxed set, and shop coupons.

-- A discount on one row of the bill. The invoice's discount is the rows' discounts plus any
-- discount on the whole bill (a coupon or an admin's discount).
ALTER TABLE billing_invoice_items
  ADD COLUMN discount_paise integer NOT NULL DEFAULT 0
    CHECK (discount_paise >= 0 AND discount_paise <= line_total_paise),
  -- Rows print in the order they were scanned.
  ADD COLUMN position smallint NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 1000);

-- What each piece on a row really sold for after every discount, and for a set, how many of its
-- cars this row sold.
ALTER TABLE billing_invoice_item_units
  ADD COLUMN pieces smallint CHECK (pieces BETWEEN 1 AND 100),
  ADD COLUMN net_paise integer CHECK (net_paise >= 0);

-- Money taken so far for single cars sold out of a set; it becomes the set's sold price when its
-- last car goes. Unlike the sold price it is kept while the set is still in stock.
ALTER TABLE inventory_units
  ADD COLUMN pieces_sold_paise integer NOT NULL DEFAULT 0 CHECK (pieces_sold_paise >= 0);

ALTER TABLE billing_invoices
  ADD COLUMN coupon_code text NOT NULL DEFAULT '' CHECK (char_length(coupon_code) <= 32),
  ADD COLUMN coupon_discount_paise integer NOT NULL DEFAULT 0 CHECK (coupon_discount_paise >= 0);

-- A shop coupon used on a bill at an event. Removed if that bill is cancelled, so the coupon can
-- be used again; the website's own redemptions stay in commerce_voucher_redemptions.
CREATE TABLE billing_coupon_uses (
  invoice_id uuid PRIMARY KEY REFERENCES billing_invoices(id),
  voucher_id uuid NOT NULL REFERENCES commerce_vouchers(id),
  customer_phone text NOT NULL DEFAULT '',
  discount_paise integer NOT NULL CHECK (discount_paise > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_coupon_uses_voucher_idx ON billing_coupon_uses(voucher_id, customer_phone);
