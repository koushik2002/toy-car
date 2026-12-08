ALTER TABLE catalogue_supplier_receipts ADD COLUMN supplier_key text, ADD COLUMN invoice_key text;
CREATE UNIQUE INDEX catalogue_supplier_invoice_idx
  ON catalogue_supplier_receipts(supplier_key,invoice_key)
  WHERE supplier_key IS NOT NULL AND invoice_key IS NOT NULL;

CREATE TABLE billing_event_sellers (
  event_id uuid REFERENCES billing_events(id) NOT NULL,
  seller_id uuid REFERENCES identity_users(id) NOT NULL,
  PRIMARY KEY(event_id,seller_id)
);

CREATE TABLE catalogue_unit_label_layout (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  brand text NOT NULL DEFAULT 'TINY KARS',
  website text NOT NULL DEFAULT 'www.tinykars.com',
  social text NOT NULL DEFAULT 'Insta: @tinykars',
  width_mm integer NOT NULL DEFAULT 50 CHECK (width_mm BETWEEN 40 AND 100),
  height_mm integer NOT NULL DEFAULT 25 CHECK (height_mm BETWEEN 20 AND 60)
);
INSERT INTO catalogue_unit_label_layout DEFAULT VALUES;
