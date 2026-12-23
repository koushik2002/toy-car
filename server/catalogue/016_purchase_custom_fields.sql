ALTER TABLE catalogue_supplier_receipt_items
  ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE catalogue_purchase_sheet_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  settings jsonb NOT NULL DEFAULT '{"columns":[]}'::jsonb
);
INSERT INTO catalogue_purchase_sheet_settings DEFAULT VALUES;
