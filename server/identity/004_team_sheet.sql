-- Team & codes sheet: a free-text note per team member, and the owner's own columns on that sheet.
-- (Typed values live in identity_users.custom_fields, added with the Customers sheet.)
ALTER TABLE identity_users ADD COLUMN team_notes text CHECK (team_notes IS NULL OR char_length(team_notes) <= 500);
CREATE TABLE team_sheet_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  settings jsonb NOT NULL DEFAULT '{"columns":[]}'::jsonb
);
INSERT INTO team_sheet_settings DEFAULT VALUES;
