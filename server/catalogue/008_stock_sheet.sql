-- Stock sheet (client decision, 27 Dec 2026): one row per SKU with its three prices. The sold
-- price is fixed on the piece when it is sold (after any discount), so profit per SKU is exact
-- and does not depend on later price changes.
ALTER TABLE inventory_units
  ADD COLUMN sold_price_paise integer CHECK (sold_price_paise BETWEEN 0 AND 100000000),
  ADD COLUMN sold_via text CHECK (sold_via IN ('website', 'event', 'counter')),
  -- Why a piece was taken out of stock by hand (damaged, missing), when it was.
  ADD COLUMN removed_reason text NOT NULL DEFAULT '' CHECK (char_length(removed_reason) <= 300),
  ADD COLUMN removed_at timestamptz;
CREATE INDEX inventory_units_sold_idx ON inventory_units(sold_at DESC) WHERE state = 'sold';

-- A sale that is cancelled or refunded puts the piece back: its sale details go with it.
CREATE FUNCTION inventory_units_clear_sale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'sold' AND NEW.state <> 'sold' THEN
    NEW.sold_price_paise := NULL;
    NEW.sold_via := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_units_clear_sale BEFORE UPDATE OF state ON inventory_units
  FOR EACH ROW EXECUTE FUNCTION inventory_units_clear_sale();
