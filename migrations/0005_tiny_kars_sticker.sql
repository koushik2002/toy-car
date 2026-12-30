-- Keep previous designs. Only switch the default if the initial seed is still untouched.
INSERT INTO label_templates (id, name, width_mm, height_mm, elements) VALUES (
  '91fdb57e-9134-41ac-96d4-19ba20d5f4bf', 'Tiny Kars sticker 50 × 25 mm', 50, 25,
  '[
    {"id":"logo","type":"image","field":"shop","x":3.7,"y":1.6,"w":8.6,"h":8.6},
    {"id":"website","type":"text","field":"custom","text":"www.tinykars.com","x":13,"y":2,"w":26,"h":3.7,"fontSize":9,"bold":true,"autoFit":true},
    {"id":"instagram","type":"text","field":"custom","text":"Insta : @tinykars","x":13,"y":5.9,"w":26,"h":3.7,"fontSize":9,"bold":true,"autoFit":true},
    {"id":"bars","type":"barcode","field":"code","symbology":"code128","x":4.2,"y":11.3,"w":34.8,"h":7.1},
    {"id":"sku","type":"text","field":"code","x":2.6,"y":18.5,"w":38,"h":4.5,"fontSize":12,"autoFit":true},
    {"id":"price","type":"text","field":"priceNumber","x":36.5,"y":10.5,"w":16,"h":4,"fontSize":9,"bold":true,"rotate":90,"autoFit":true}
  ]'
);
UPDATE label_templates SET is_default=0
WHERE id='6f1c2d8e-3b7a-4f2e-9c1d-5a8b7e6f4d30' AND is_default=1 AND version=1;
UPDATE label_templates SET is_default=1
WHERE id='91fdb57e-9134-41ac-96d4-19ba20d5f4bf' AND NOT EXISTS (SELECT 1 FROM label_templates WHERE is_default=1);
