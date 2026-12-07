-- Every physical collectible is individually tracked. Product/SKU codes remain useful for
-- catalogue lookup, while inventory, events, freezing and sales use the unit serial.
ALTER TABLE catalogue_products
  ADD COLUMN weight_grams integer CHECK (weight_grams IS NULL OR weight_grams >= 0),
  ADD COLUMN length_mm integer CHECK (length_mm IS NULL OR length_mm >= 0),
  ADD COLUMN width_mm integer CHECK (width_mm IS NULL OR width_mm >= 0),
  ADD COLUMN height_mm integer CHECK (height_mm IS NULL OR height_mm >= 0);
UPDATE catalogue_products SET serial_tracking=true WHERE NOT serial_tracking;

-- Older stock may predate unit serials. Give each currently available legacy piece a stable,
-- unique code so the aggregate stock count and physical-unit count start reconciled.
DO $$
DECLARE
  item record;
  missing integer;
  next_number integer;
BEGIN
  FOR item IN SELECT id,available FROM catalogue_products ORDER BY id LOOP
    SELECT item.available-count(*) INTO missing
      FROM inventory_units WHERE product_id=item.id AND state='available';
    IF missing > 0 THEN
      SELECT COALESCE(max((substring(serial_code from '([0-9]+)$'))::bigint),0)::integer+1
        INTO next_number FROM inventory_units WHERE product_id=item.id;
      INSERT INTO inventory_units(id,product_id,serial_code)
      SELECT md5(item.id::text || ':legacy-unit:' || (next_number+n-1)::text)::uuid,item.id,
        'TK-' || upper(substring(replace(item.id::text,'-','') from 1 for 12)) || '-U' ||
        lpad((next_number+n-1)::text,9,'0')
      FROM generate_series(1,missing) AS n;
    END IF;
  END LOOP;
END $$;

ALTER TABLE inventory_units DROP CONSTRAINT inventory_units_state_check;
ALTER TABLE inventory_units
  ADD CONSTRAINT inventory_units_state_check
    CHECK (state IN ('available','reserved','sold','quarantine','frozen')),
  ADD COLUMN frozen_reason text NOT NULL DEFAULT '' CHECK (char_length(frozen_reason) <= 500),
  ADD COLUMN frozen_at timestamptz,
  ADD COLUMN frozen_by uuid REFERENCES identity_users(id);

CREATE TABLE inventory_label_reprints (
  id uuid PRIMARY KEY,
  unit_id uuid NOT NULL REFERENCES inventory_units(id),
  printed_by uuid NOT NULL REFERENCES identity_users(id),
  reason text NOT NULL DEFAULT 'Damaged label' CHECK (char_length(reason) BETWEEN 2 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inventory_label_reprints_unit_idx
  ON inventory_label_reprints(unit_id,created_at DESC,id DESC);
