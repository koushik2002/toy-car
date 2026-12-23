-- Purchase lines keep the sticker and selling price written on the purchase. Either may be
-- unknown, so a saved line can be corrected to "missing" later.
ALTER TABLE catalogue_supplier_receipt_items ALTER COLUMN sticker_price_paise DROP NOT NULL;
ALTER TABLE catalogue_supplier_receipt_items ALTER COLUMN selling_price_paise DROP NOT NULL;
