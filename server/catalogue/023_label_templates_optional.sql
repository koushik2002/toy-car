-- A saved label template needs no name (it shows as "Untitled" until the owner names it), and the
-- owner can rename one later.
ALTER TABLE catalogue_label_templates DROP CONSTRAINT IF EXISTS catalogue_label_templates_name_check;
ALTER TABLE catalogue_label_templates
  ADD CONSTRAINT catalogue_label_templates_name_check CHECK (char_length(name) <= 100),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
