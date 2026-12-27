-- Label designs (client decision, 27 Dec 2026): the super admin lays out labels like in label
-- software (barcode, SKU, name, price, logo, text, lines, boxes) and every laptop prints the same
-- design. Positions and sizes are in millimetres on the label.
CREATE TABLE label_templates (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  width_mm numeric(5,1) NOT NULL CHECK (width_mm BETWEEN 10 AND 300),
  height_mm numeric(5,1) NOT NULL CHECK (height_mm BETWEEN 10 AND 300),
  elements jsonb NOT NULL CHECK (jsonb_typeof(elements) = 'array' AND jsonb_array_length(elements) <= 40),
  is_default boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  updated_by uuid REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX label_templates_one_default ON label_templates(is_default) WHERE is_default;

-- A starting design for the common 50 × 25 mm thermal roll: name, barcode, SKU and price.
INSERT INTO label_templates(id,name,width_mm,height_mm,elements,is_default) VALUES (
  '6f1c2d8e-3b7a-4f2e-9c1d-5a8b7e6f4d30', 'Standard 50 × 25 mm', 50, 25,
  '[{"id":"name","type":"text","field":"name","x":1.5,"y":0.8,"w":47,"h":3.6,"fontSize":7,"bold":true,"align":"center"},
    {"id":"barcode","type":"barcode","field":"code","x":4,"y":4.8,"w":42,"h":10.5},
    {"id":"sku","type":"text","field":"code","x":1.5,"y":15.6,"w":47,"h":3.2,"fontSize":7,"bold":true,"align":"center","mono":true},
    {"id":"price","type":"text","field":"sticker","x":1.5,"y":19.4,"w":47,"h":4.6,"fontSize":10,"bold":true,"align":"center"}]',
  true);
