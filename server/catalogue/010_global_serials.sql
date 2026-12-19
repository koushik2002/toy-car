CREATE SEQUENCE inventory_global_serial_seq AS bigint START WITH 100001;
CREATE UNIQUE INDEX inventory_serial_normalized_idx ON inventory_units (upper(serial_code));
CREATE TABLE inventory_retired_serials (
  serial_code text PRIMARY KEY CHECK (serial_code = upper(serial_code)),
  unit_id uuid NOT NULL REFERENCES inventory_units(id),
  retired_at timestamptz NOT NULL DEFAULT now()
);
