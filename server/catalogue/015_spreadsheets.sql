ALTER TABLE catalogue_products ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE catalogue_product_sku_aliases (
  sku text PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES catalogue_products(id)
);
CREATE UNIQUE INDEX catalogue_products_normalized_sku_idx ON catalogue_products(upper(sku));
CREATE TABLE catalogue_product_sheet_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb
);
INSERT INTO catalogue_product_sheet_settings DEFAULT VALUES;
ALTER TABLE inventory_units ADD COLUMN rack text NOT NULL DEFAULT '',
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN condition_note text NOT NULL DEFAULT '';

CREATE FUNCTION catalogue_check_sku_alias() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM catalogue_product_sku_aliases a WHERE a.sku=upper(NEW.sku) AND a.product_id<>NEW.id)
  THEN RAISE EXCEPTION 'SKU belongs to a previous product code' USING ERRCODE='23505'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER catalogue_sku_alias_guard BEFORE INSERT OR UPDATE OF sku ON catalogue_products
  FOR EACH ROW EXECUTE FUNCTION catalogue_check_sku_alias();
