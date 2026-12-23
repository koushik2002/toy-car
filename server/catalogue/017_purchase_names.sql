-- Purchases may be saved with only what is known: a record-only line can omit its quantity,
-- and every purchase can carry an optional name shown in the history.
ALTER TABLE catalogue_supplier_receipt_items ALTER COLUMN quantity DROP NOT NULL;
ALTER TABLE catalogue_supplier_receipts
  ADD COLUMN name text CHECK (char_length(name) BETWEEN 1 AND 160);
