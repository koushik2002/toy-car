-- The owner's own columns on the Customers sheet, and the values typed into them.
ALTER TABLE identity_users ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE customer_sheet_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  settings jsonb NOT NULL DEFAULT '{"columns":[]}'::jsonb
);
INSERT INTO customer_sheet_settings DEFAULT VALUES;
