ALTER TABLE catalogue_unit_label_layout ADD COLUMN elements jsonb;
CREATE TABLE catalogue_label_templates (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  layout jsonb NOT NULL,
  created_by uuid NOT NULL REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
