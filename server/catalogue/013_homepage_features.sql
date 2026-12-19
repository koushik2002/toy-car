CREATE TABLE catalogue_homepage_features (
  product_id uuid PRIMARY KEY REFERENCES catalogue_products(id),
  position integer NOT NULL UNIQUE CHECK (position BETWEEN 1 AND 8)
);

INSERT INTO catalogue_homepage_features(product_id,position)
SELECT id,row_number() OVER (ORDER BY popularity_score DESC,created_at DESC,id)::integer
FROM (
  SELECT p.id,p.popularity_score,p.created_at FROM catalogue_products p
  WHERE p.published_at IS NOT NULL AND p.available > 0
    AND EXISTS(SELECT 1 FROM catalogue_product_images i WHERE i.product_id=p.id)
  ORDER BY p.popularity_score DESC,p.created_at DESC,p.id LIMIT 4
) initial;
