-- Stock in (client decision, 27 Dec 2026): every physical piece is its own unit with its own
-- 7-digit SKU and its own three prices. Purchase price is what the shop really paid for the
-- piece (after supplier discount, plus GST and its share of shipping). Sticker price is the
-- asking price printed on the label. Sold price is recorded on the bill.
ALTER TABLE inventory_units
  ADD COLUMN purchase_price_paise integer CHECK (purchase_price_paise BETWEEN 0 AND 100000000),
  ADD COLUMN sticker_price_paise integer CHECK (sticker_price_paise BETWEEN 0 AND 100000000),
  -- A boxed set (for example 6 cars) is one SKU; single cars can be sold out of it.
  ADD COLUMN pieces_total smallint NOT NULL DEFAULT 1 CHECK (pieces_total BETWEEN 1 AND 100),
  ADD COLUMN pieces_left smallint NOT NULL DEFAULT 1 CHECK (pieces_left BETWEEN 0 AND 100),
  ADD CONSTRAINT inventory_units_pieces_left_max CHECK (pieces_left <= pieces_total);

ALTER TABLE purchase_receipts
  ADD COLUMN shipping_paise integer NOT NULL DEFAULT 0 CHECK (shipping_paise BETWEEN 0 AND 100000000);

-- The supplier's invoice (PDF, photo or Excel), kept private with the purchase.
CREATE TABLE purchase_attachments (
  receipt_id uuid PRIMARY KEY REFERENCES purchase_receipts(id) ON DELETE CASCADE,
  file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 200),
  content_type text NOT NULL CHECK (content_type IN (
    'application/pdf', 'image/jpeg', 'image/png',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 5242880),
  uploaded_by uuid NOT NULL REFERENCES identity_users(id),
  uploaded_at timestamptz NOT NULL DEFAULT now()
);

-- The website shows one listing per model at the lowest sticker price among the pieces that can
-- be bought online (in the store, not at an event). Kept in step by the database so every path
-- that adds, sells, freezes or returns a piece updates the listing without remembering to.
CREATE FUNCTION catalogue_refresh_listing_price(target uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE lowest integer;
BEGIN
  SELECT min(sticker_price_paise) INTO lowest FROM inventory_units
   WHERE product_id = target AND state = 'available' AND event_id IS NULL
     AND sticker_price_paise IS NOT NULL;
  IF lowest IS NOT NULL THEN
    UPDATE catalogue_products
       SET price_paise = lowest, mrp_paise = GREATEST(mrp_paise, lowest), updated_at = now()
     WHERE id = target AND price_paise IS DISTINCT FROM lowest;
  END IF;
END $$;

CREATE FUNCTION inventory_units_listing_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.state IS DISTINCT FROM OLD.state
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.sticker_price_paise IS DISTINCT FROM OLD.sticker_price_paise THEN
    PERFORM catalogue_refresh_listing_price(NEW.product_id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_units_listing_price AFTER INSERT OR UPDATE ON inventory_units
  FOR EACH ROW EXECUTE FUNCTION inventory_units_listing_price();
