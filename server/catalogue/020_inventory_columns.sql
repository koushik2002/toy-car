-- The owner's own columns on the Individual pieces sheet, and the values they type into them.
ALTER TABLE inventory_units ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE inventory_sheet_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  settings jsonb NOT NULL DEFAULT '{"columns":[]}'::jsonb
);
INSERT INTO inventory_sheet_settings DEFAULT VALUES;
