-- The six garage displays are opt-in. Never publish the shop's drafts or auto-select stock.
CREATE TABLE catalogue_homepage_features (
  product_id TEXT PRIMARY KEY NOT NULL REFERENCES catalogue_products(id) ON DELETE CASCADE,
  position INTEGER NOT NULL UNIQUE CHECK (position BETWEEN 1 AND 6)
);
