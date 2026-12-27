-- One 7-digit scan code for every product and every serial-tracked unit, drawn from a single
-- sequence that starts at 1000001 (client decision, December 2026). Every code that may be
-- scanned, including the human SKU and the older long unit serials printed on existing labels,
-- lives in catalogue_codes so a scan always resolves to exactly one product or unit.
CREATE SEQUENCE catalogue_scan_code_seq START WITH 1000001 MINVALUE 1000001 MAXVALUE 9999999;

CREATE TABLE catalogue_codes (
  code text PRIMARY KEY CHECK (code = upper(code) AND char_length(code) BETWEEN 1 AND 80),
  product_id uuid NOT NULL REFERENCES catalogue_products(id) ON DELETE CASCADE,
  unit_id uuid REFERENCES inventory_units(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('product','sku','unit','serial')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX catalogue_codes_product_idx ON catalogue_codes(product_id);

ALTER TABLE catalogue_products ADD COLUMN code text UNIQUE;
ALTER TABLE inventory_units ADD COLUMN code text UNIQUE;

-- Existing products and units are numbered in the order they were created.
UPDATE catalogue_products p SET code = numbered.code
  FROM (SELECT id, nextval('catalogue_scan_code_seq')::text AS code
          FROM (SELECT id FROM catalogue_products ORDER BY created_at, id) ordered) numbered
 WHERE p.id = numbered.id;
UPDATE inventory_units u SET code = numbered.code
  FROM (SELECT id, nextval('catalogue_scan_code_seq')::text AS code
          FROM (SELECT id FROM inventory_units ORDER BY created_at, id) ordered) numbered
 WHERE u.id = numbered.id;
INSERT INTO catalogue_codes(code, product_id, kind) SELECT code, id, 'product' FROM catalogue_products;
INSERT INTO catalogue_codes(code, product_id, unit_id, kind)
  SELECT code, product_id, id, 'unit' FROM inventory_units;
INSERT INTO catalogue_codes(code, product_id, kind)
  SELECT upper(sku), id, 'sku' FROM catalogue_products ON CONFLICT (code) DO NOTHING;
INSERT INTO catalogue_codes(code, product_id, unit_id, kind)
  SELECT upper(serial_code), product_id, id, 'serial' FROM inventory_units ON CONFLICT (code) DO NOTHING;
ALTER TABLE catalogue_products ALTER COLUMN code SET NOT NULL;
ALTER TABLE inventory_units ALTER COLUMN code SET NOT NULL;

-- New rows get their code here, so every creation path (admin form, CSV import, purchases,
-- seed scripts) is covered without each having to remember it.
CREATE FUNCTION catalogue_next_scan_code() RETURNS text LANGUAGE plpgsql AS $$
DECLARE candidate text;
BEGIN
  LOOP
    candidate := nextval('catalogue_scan_code_seq')::text;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM catalogue_codes WHERE code = candidate);
  END LOOP;
  RETURN candidate;
END $$;

CREATE FUNCTION catalogue_product_code_before() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.code IS NULL THEN NEW.code := catalogue_next_scan_code(); END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION catalogue_product_code_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO catalogue_codes(code, product_id, kind) VALUES (NEW.code, NEW.id, 'product');
  INSERT INTO catalogue_codes(code, product_id, kind) VALUES (upper(NEW.sku), NEW.id, 'sku')
    ON CONFLICT (code) DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER catalogue_product_code_assign BEFORE INSERT ON catalogue_products
  FOR EACH ROW EXECUTE FUNCTION catalogue_product_code_before();
CREATE TRIGGER catalogue_product_code_register AFTER INSERT ON catalogue_products
  FOR EACH ROW EXECUTE FUNCTION catalogue_product_code_after();

CREATE FUNCTION inventory_unit_code_before() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.code IS NULL THEN NEW.code := catalogue_next_scan_code(); END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION inventory_unit_code_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO catalogue_codes(code, product_id, unit_id, kind)
    VALUES (NEW.code, NEW.product_id, NEW.id, 'unit');
  INSERT INTO catalogue_codes(code, product_id, unit_id, kind)
    VALUES (upper(NEW.serial_code), NEW.product_id, NEW.id, 'serial') ON CONFLICT (code) DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_unit_code_assign BEFORE INSERT ON inventory_units
  FOR EACH ROW EXECUTE FUNCTION inventory_unit_code_before();
CREATE TRIGGER inventory_unit_code_register AFTER INSERT ON inventory_units
  FOR EACH ROW EXECUTE FUNCTION inventory_unit_code_after();
