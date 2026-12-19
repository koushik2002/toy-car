ALTER TABLE inventory_units ADD COLUMN stock_type text NOT NULL DEFAULT 'Regular' CHECK(stock_type IN ('Regular','Custom')),
  ADD COLUMN stock_source text NOT NULL DEFAULT 'Unknown' CHECK(stock_source IN ('Unknown','Vendor','Opened pack','Other')),
  ADD COLUMN parent_unit_id uuid REFERENCES inventory_units(id);
ALTER TABLE inventory_units DROP CONSTRAINT inventory_units_state_check;
ALTER TABLE inventory_units ADD CONSTRAINT inventory_units_state_check
  CHECK(state IN ('available','reserved','sold','quarantine','frozen','missing','opened'));
ALTER TABLE billing_invoice_item_units ADD COLUMN stock_type text NOT NULL DEFAULT 'Regular' CHECK(stock_type IN ('Regular','Custom'));
