ALTER TABLE inventory_units DROP CONSTRAINT inventory_units_state_check;
ALTER TABLE inventory_units ADD CONSTRAINT inventory_units_state_check
  CHECK (state IN ('available','reserved','sold','quarantine','frozen','missing'));

CREATE INDEX inventory_units_event_reservations_idx ON inventory_units(sale_reference)
  WHERE state='reserved';

CREATE TABLE billing_event_cash_adjustments (
  id uuid PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES billing_events(id),
  delta_paise integer NOT NULL CHECK (delta_paise <> 0),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 2 AND 500),
  created_by uuid NOT NULL REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_event_cash_adjustments_event_idx
  ON billing_event_cash_adjustments(event_id,created_at,id);
