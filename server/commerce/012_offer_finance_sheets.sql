-- Spreadsheet layouts and the owner's own columns for the Offers & shipping and Loyalty & refunds
-- pages, plus optional reasons on money records.
CREATE TABLE commerce_sheet_settings (
  sheet text PRIMARY KEY CHECK (sheet IN ('vouchers','shipping','loyalty','refunds')),
  settings jsonb NOT NULL DEFAULT '{"columns":[]}'::jsonb
);
INSERT INTO commerce_sheet_settings(sheet) VALUES ('vouchers'),('shipping'),('loyalty'),('refunds');

ALTER TABLE commerce_vouchers ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE commerce_shipping_policies
  ADD COLUMN name text CHECK (char_length(name) <= 100),
  ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE commerce_loyalty_policies
  ADD COLUMN name text CHECK (char_length(name) <= 100),
  ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE commerce_refunds ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;

-- A reason is a note: when none is given it is stored as missing.
ALTER TABLE commerce_loyalty_entries
  DROP CONSTRAINT IF EXISTS commerce_loyalty_entries_reason_check,
  ALTER COLUMN reason DROP NOT NULL,
  ADD CONSTRAINT commerce_loyalty_entries_reason_len CHECK (char_length(reason) <= 500);
ALTER TABLE commerce_wallet_entries
  DROP CONSTRAINT IF EXISTS commerce_wallet_entries_reason_check,
  ALTER COLUMN reason DROP NOT NULL,
  ADD CONSTRAINT commerce_wallet_entries_reason_len CHECK (char_length(reason) <= 500);
ALTER TABLE commerce_refunds
  DROP CONSTRAINT IF EXISTS commerce_refunds_reason_check,
  ALTER COLUMN reason DROP NOT NULL,
  ADD CONSTRAINT commerce_refunds_reason_len CHECK (char_length(reason) <= 500);
