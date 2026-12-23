-- A model may be saved before its sticker price (MRP) is known: 0 means "not set".
-- A sticker price that is set must still be at least the selling price.
ALTER TABLE catalogue_products DROP CONSTRAINT IF EXISTS catalogue_products_check;
ALTER TABLE catalogue_products
  ADD CONSTRAINT catalogue_products_sticker_check CHECK (mrp_paise = 0 OR mrp_paise >= price_paise);
