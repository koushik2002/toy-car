-- Excel-style editing: each product row carries a version so two people editing the same row
-- cannot silently overwrite each other, and products can be grouped by a category.
ALTER TABLE catalogue_products ADD COLUMN version integer NOT NULL DEFAULT 1;

CREATE TABLE catalogue_categories (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  name_key text GENERATED ALWAYS AS (lower(btrim(name))) STORED UNIQUE,
  created_by uuid REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE catalogue_products ADD COLUMN category_id uuid REFERENCES catalogue_categories(id);
CREATE INDEX catalogue_products_category_idx ON catalogue_products(category_id);
