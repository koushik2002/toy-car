-- Purchases from suppliers. A draft can be edited freely; posting it adds the stock to the
-- store and updates the model's moving-average cost. A posted receipt never changes: it is
-- reversed (stock taken back out) and, to "edit" it, copied into a new draft.
CREATE TABLE suppliers (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  name_key text GENERATED ALWAYS AS (lower(btrim(name))) STORED UNIQUE,
  gstin text NOT NULL DEFAULT '' CHECK (char_length(gstin) <= 15),
  phone text NOT NULL DEFAULT '' CHECK (char_length(phone) <= 30),
  email text NOT NULL DEFAULT '' CHECK (char_length(email) <= 320),
  active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE purchase_receipt_number_seq START WITH 1;
CREATE TABLE purchase_receipts (
  id uuid PRIMARY KEY,
  receipt_number text NOT NULL UNIQUE,
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  supplier_invoice_no text NOT NULL DEFAULT '' CHECK (char_length(supplier_invoice_no) <= 60),
  supplier_invoice_date date,
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  replaces_id uuid REFERENCES purchase_receipts(id),
  version integer NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  posted_by uuid REFERENCES identity_users(id),
  posted_at timestamptz,
  reversed_by uuid REFERENCES identity_users(id),
  reversed_at timestamptz,
  reverse_reason text NOT NULL DEFAULT '' CHECK (char_length(reverse_reason) <= 500)
);
CREATE INDEX purchase_receipts_status_idx ON purchase_receipts(status, created_at DESC);

CREATE TABLE purchase_receipt_lines (
  id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL REFERENCES purchase_receipts(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES catalogue_products(id),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 10000),
  unit_cost_paise integer NOT NULL CHECK (unit_cost_paise BETWEEN 0 AND 100000000),
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 500),
  UNIQUE (receipt_id, position)
);
CREATE INDEX purchase_receipt_lines_product_idx ON purchase_receipt_lines(product_id);

-- Lines of a posted or reversed receipt are part of the stock and cost history.
CREATE FUNCTION purchase_protect_lines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT status FROM purchase_receipts WHERE id = COALESCE(OLD.receipt_id, NEW.receipt_id)) <> 'draft' THEN
    RAISE EXCEPTION 'Posted purchase lines are immutable';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER purchase_lines_immutable BEFORE INSERT OR UPDATE OR DELETE ON purchase_receipt_lines
  FOR EACH ROW EXECUTE FUNCTION purchase_protect_lines();

-- Moving-average cost of what is on hand, for margins and stock value (admins only).
ALTER TABLE catalogue_products ADD COLUMN avg_cost_paise integer CHECK (avg_cost_paise >= 0);
-- Units created by a purchase, so reversing it takes back exactly those units.
ALTER TABLE inventory_units ADD COLUMN purchase_receipt_id uuid REFERENCES purchase_receipts(id);
