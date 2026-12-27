-- Editing an issued bill keeps the original: it is cancelled by a credit note (with the stock
-- put back where it came from) and a replacement bill is issued with a new number. Under GST an
-- issued tax invoice is never altered.
ALTER TABLE billing_invoices
  ADD COLUMN replaces_invoice_id uuid REFERENCES billing_invoices(id),
  ADD COLUMN edit_reason text NOT NULL DEFAULT '' CHECK (char_length(edit_reason) <= 500);
CREATE UNIQUE INDEX billing_invoices_replaces_once ON billing_invoices(replaces_invoice_id)
  WHERE replaces_invoice_id IS NOT NULL;

-- What a cancelling credit note took back, line by line, and where the stock went.
CREATE TABLE billing_correction_lines (
  correction_id uuid NOT NULL REFERENCES billing_invoice_corrections(id),
  invoice_item_id uuid NOT NULL REFERENCES billing_invoice_items(id),
  quantity integer NOT NULL CHECK (quantity > 0),
  restocked_to text NOT NULL CHECK (restocked_to IN ('store', 'event', 'none')),
  PRIMARY KEY (correction_id, invoice_item_id)
);
CREATE TRIGGER billing_correction_line_immutable BEFORE UPDATE OR DELETE ON billing_correction_lines
  FOR EACH ROW EXECUTE FUNCTION billing_protect_invoice();

-- Credit notes go to Tally as their own documents, next to the invoice they reverse.
ALTER TABLE billing_tally_jobs ADD COLUMN correction_id uuid UNIQUE REFERENCES billing_invoice_corrections(id);
ALTER TABLE billing_tally_jobs DROP CONSTRAINT billing_tally_jobs_invoice_id_key;
CREATE UNIQUE INDEX billing_tally_jobs_invoice_once ON billing_tally_jobs(invoice_id)
  WHERE correction_id IS NULL;

-- A cancelled event sale puts the item back at the stall (when the event is still open).
ALTER TABLE event_movements DROP CONSTRAINT event_movements_kind_check;
ALTER TABLE event_movements ADD CONSTRAINT event_movements_kind_check
  CHECK (kind IN ('out', 'back', 'sold', 'written_off', 'returned'));
