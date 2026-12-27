-- A counter bill can be paid with more than one method (for example part cash, part UPI). Each
-- tender is its own immutable row; the bill's payment_method becomes 'split' when there are two
-- or more. Held bills (parked carts) are drafts that do not reserve stock.
ALTER TABLE billing_invoices
  DROP CONSTRAINT billing_invoices_payment_method_check,
  ADD CONSTRAINT billing_invoices_payment_method_check
    CHECK (payment_method IN ('', 'cash', 'upi', 'card', 'bank_transfer', 'online', 'test', 'split'));

CREATE TABLE billing_invoice_payments (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES billing_invoices(id),
  method text NOT NULL CHECK (method IN ('cash', 'upi', 'card', 'bank_transfer')),
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  reference text NOT NULL DEFAULT '' CHECK (char_length(reference) <= 100),
  position smallint NOT NULL DEFAULT 1 CHECK (position BETWEEN 1 AND 10),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (invoice_id, position)
);
CREATE TRIGGER billing_invoice_payment_immutable BEFORE UPDATE OR DELETE ON billing_invoice_payments
  FOR EACH ROW EXECUTE FUNCTION billing_protect_invoice();

-- Existing counter bills get their single tender, so takings by method include them.
INSERT INTO billing_invoice_payments(id, invoice_id, method, amount_paise, created_at)
  SELECT gen_random_uuid(), id, payment_method, total_paise, created_at FROM billing_invoices
   WHERE channel = 'offline' AND total_paise > 0
     AND payment_method IN ('cash', 'upi', 'card', 'bank_transfer');

CREATE TABLE billing_drafts (
  id uuid PRIMARY KEY,
  created_by uuid NOT NULL REFERENCES identity_users(id),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  payload jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_drafts_owner_idx ON billing_drafts(created_by, updated_at DESC);
