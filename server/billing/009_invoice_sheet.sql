-- Spreadsheet-style invoices: a bill date of its own, optional customer details, a coupon,
-- ordered lines with owner-defined custom columns, and revisions for every invoice.
ALTER TABLE billing_invoices ADD COLUMN bill_date date;
ALTER TABLE billing_invoices DISABLE TRIGGER billing_invoice_immutable;
UPDATE billing_invoices SET bill_date=(created_at AT TIME ZONE 'Asia/Kolkata')::date;
ALTER TABLE billing_invoices ENABLE TRIGGER billing_invoice_immutable;
ALTER TABLE billing_invoices
  ALTER COLUMN bill_date SET NOT NULL,
  ALTER COLUMN bill_date SET DEFAULT ((now() AT TIME ZONE 'Asia/Kolkata')::date),
  ADD COLUMN coupon_code text NOT NULL DEFAULT '' CHECK (char_length(coupon_code) <= 80),
  ADD COLUMN coupon_discount_paise integer NOT NULL DEFAULT 0 CHECK (coupon_discount_paise >= 0);
CREATE INDEX billing_invoices_bill_date_idx ON billing_invoices(bill_date DESC, created_at DESC, id DESC);

-- A missing customer name is simply missing.
ALTER TABLE billing_invoices DROP CONSTRAINT billing_invoices_customer_name_check;
ALTER TABLE billing_invoices
  ADD CONSTRAINT billing_invoices_customer_name_check CHECK (char_length(customer_name) <= 200);

ALTER TABLE billing_invoice_items
  ADD COLUMN position integer NOT NULL DEFAULT 0,
  ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE billing_sheet_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  settings jsonb NOT NULL DEFAULT '{"columns":[]}'::jsonb
);
INSERT INTO billing_sheet_settings DEFAULT VALUES;

-- Any invoice may now be revised, but only inside a revision transaction that first
-- recorded the complete prior version. Deleting a custom column may also strip its values.
CREATE OR REPLACE FUNCTION billing_protect_invoice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_invoice uuid;
BEGIN
  IF TG_TABLE_NAME = 'billing_invoices' AND TG_OP = 'UPDATE' THEN
    target_invoice := OLD.id;
  ELSIF TG_TABLE_NAME = 'billing_invoice_items' THEN
    target_invoice := OLD.invoice_id;
    IF TG_OP = 'UPDATE' AND current_setting('tinykars.sheet_columns',true) = 'on'
       AND (to_jsonb(NEW) - 'custom_fields') = (to_jsonb(OLD) - 'custom_fields') THEN
      RETURN NEW;
    END IF;
  ELSE
    RAISE EXCEPTION 'Issued invoices are immutable';
  END IF;
  IF EXISTS(
    SELECT 1 FROM billing_invoice_revisions r
      JOIN billing_invoices i ON i.id=r.invoice_id
    WHERE r.id::text=current_setting('tinykars.invoice_revision',true)
      AND r.invoice_id=target_invoice
      AND (r.revision=i.revision+1 OR (TG_TABLE_NAME='billing_invoice_items' AND r.revision=i.revision))
  ) THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Issued invoices are immutable';
END;
$$;
