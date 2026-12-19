ALTER TABLE catalogue_products ADD COLUMN purchase_price_paise integer CHECK (purchase_price_paise >= 0);
ALTER TABLE catalogue_supplier_receipts
  ADD COLUMN supplier_name text,
  ADD COLUMN invoice_reference text,
  ADD COLUMN purchase_date date,
  ADD COLUMN record_only boolean NOT NULL DEFAULT false;

CREATE TABLE catalogue_supplier_receipt_items (
  id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL REFERENCES catalogue_supplier_receipts(id),
  product_id uuid NOT NULL REFERENCES catalogue_products(id),
  sku text NOT NULL,
  name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  purchase_price_paise integer CHECK (purchase_price_paise >= 0),
  sticker_price_paise integer NOT NULL CHECK (sticker_price_paise >= 0),
  selling_price_paise integer NOT NULL CHECK (selling_price_paise >= 0)
);
CREATE INDEX supplier_receipt_items_receipt_idx ON catalogue_supplier_receipt_items(receipt_id);
ALTER TABLE inventory_units
  ADD COLUMN receipt_item_id uuid REFERENCES catalogue_supplier_receipt_items(id),
  ADD COLUMN purchase_price_paise integer CHECK (purchase_price_paise >= 0);
ALTER TABLE billing_invoice_item_units
  ADD COLUMN purchase_price_paise integer CHECK (purchase_price_paise >= 0),
  ADD COLUMN sticker_price_paise integer CHECK (sticker_price_paise >= 0);
