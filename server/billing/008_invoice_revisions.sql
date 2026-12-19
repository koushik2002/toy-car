ALTER TABLE billing_invoices ADD COLUMN revision integer NOT NULL DEFAULT 0 CHECK(revision>=0);
CREATE TABLE billing_invoice_revisions (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES billing_invoices(id),
  revision integer NOT NULL,
  reason text NOT NULL CHECK(char_length(reason) BETWEEN 2 AND 500),
  previous_snapshot jsonb NOT NULL,
  settled_delta_paise integer NOT NULL,
  accounting_review boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(invoice_id,revision)
);
CREATE TRIGGER billing_invoice_revision_immutable BEFORE UPDATE OR DELETE ON billing_invoice_revisions
  FOR EACH ROW EXECUTE FUNCTION billing_protect_invoice();

-- Ordinary updates remain prohibited. The revision transaction must first
-- record the complete prior version and name that revision explicitly.
CREATE OR REPLACE FUNCTION billing_protect_invoice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_invoice uuid;
BEGIN
  IF TG_TABLE_NAME = 'billing_invoices' AND TG_OP = 'UPDATE' THEN
    target_invoice := OLD.id;
  ELSIF TG_TABLE_NAME = 'billing_invoice_items' THEN
    target_invoice := OLD.invoice_id;
  ELSE
    RAISE EXCEPTION 'Issued invoices are immutable';
  END IF;
  IF EXISTS(
    SELECT 1 FROM billing_invoice_revisions r
      JOIN billing_invoices i ON i.id=r.invoice_id
    WHERE r.id::text=current_setting('tinykars.invoice_revision',true)
      AND r.invoice_id=target_invoice AND i.event_id IS NOT NULL
      AND (r.revision=i.revision+1 OR (TG_TABLE_NAME='billing_invoice_items' AND r.revision=i.revision))
  ) THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Issued invoices are immutable';
END;
$$;
