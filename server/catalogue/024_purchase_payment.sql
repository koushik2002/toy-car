-- A purchase can record what was paid to the supplier and how. Both stay optional.
ALTER TABLE catalogue_supplier_receipts
  ADD COLUMN paid_paise integer CHECK (paid_paise >= 0),
  ADD COLUMN payment_mode text CHECK (payment_mode IN ('cash','upi','card','bank','credit'));

-- The purchase entry sheet now looks like the sale invoice: new-model details and the old
-- per-line date, vendor and invoice columns start hidden (the Columns panel can show them).
UPDATE catalogue_purchase_sheet_settings
SET settings = jsonb_set(
  settings,
  '{columns}',
  (
    SELECT COALESCE(
      jsonb_agg(
        CASE
          WHEN column_entry->>'id' IN
            ('date','supplier','invoice','brand','series','sticker','price','stockType','stockSource')
          THEN jsonb_set(column_entry, '{visible}', 'false'::jsonb)
          ELSE column_entry
        END
        ORDER BY position
      ),
      '[]'::jsonb
    )
    FROM jsonb_array_elements(settings->'columns') WITH ORDINALITY AS t(column_entry, position)
  )
)
WHERE jsonb_typeof(settings->'columns') = 'array';
