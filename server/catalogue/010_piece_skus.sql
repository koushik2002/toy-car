-- One number per piece (client decision, 27 Dec 2026): the 7-digit series is for pieces only,
-- printed as their barcode. A model (website listing) gets an internal "M" number from its own
-- series, so piece SKUs run without gaps. Models made before this keep the numbers they have.
CREATE SEQUENCE catalogue_model_code_seq START WITH 1;

CREATE OR REPLACE FUNCTION catalogue_product_code_before() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE candidate text;
BEGIN
  IF NEW.code IS NULL THEN
    LOOP
      candidate := 'M' || lpad(nextval('catalogue_model_code_seq')::text, 6, '0');
      EXIT WHEN NOT EXISTS (SELECT 1 FROM catalogue_codes WHERE code = candidate);
    END LOOP;
    NEW.code := candidate;
  END IF;
  RETURN NEW;
END $$;
