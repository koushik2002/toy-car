CREATE TABLE billing_events (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 120),
  event_date date NOT NULL,
  cash_float_paise integer NOT NULL CHECK (cash_float_paise >= 0),
  created_by uuid NOT NULL REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_by uuid REFERENCES identity_users(id),
  closed_at timestamptz,
  closing jsonb
);
CREATE TABLE billing_event_stock (
  event_id uuid NOT NULL REFERENCES billing_events(id),
  product_id uuid NOT NULL REFERENCES catalogue_products(id),
  taken integer NOT NULL CHECK (taken > 0),
  sold integer NOT NULL DEFAULT 0 CHECK (sold >= 0 AND sold <= taken),
  PRIMARY KEY (event_id, product_id)
);
CREATE TABLE billing_event_expenses (
  id uuid PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES billing_events(id),
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 2 AND 200),
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  method text NOT NULL CHECK (method IN ('cash', 'upi')),
  created_by uuid NOT NULL REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_event_expenses_event_idx ON billing_event_expenses(event_id);
ALTER TABLE billing_invoices ADD COLUMN event_id uuid REFERENCES billing_events(id);
CREATE INDEX billing_invoices_event_idx ON billing_invoices(event_id) WHERE event_id IS NOT NULL;
