-- Starting data every Tiny Kars database needs: the staff and customer roles, and the default
-- 50 x 25 mm price label (the shop can change or replace it in the label designer).
INSERT INTO identity_roles (code, privileged) VALUES
  ('customer', 0), ('seller', 1), ('staff', 1), ('admin', 1), ('super_admin', 1);

INSERT INTO label_templates (id, name, width_mm, height_mm, elements, is_default, version) VALUES (
  '6f1c2d8e-3b7a-4f2e-9c1d-5a8b7e6f4d30', 'Standard 50 × 25 mm', 50.0, 25.0,
  '[{"h": 3.6, "w": 47, "x": 1.5, "y": 0.8, "id": "name", "bold": true, "type": "text", "align": "center", "field": "name", "fontSize": 7}, {"h": 10.5, "w": 42, "x": 4, "y": 4.8, "id": "barcode", "type": "barcode", "field": "code"}, {"h": 3.2, "w": 47, "x": 1.5, "y": 15.6, "id": "sku", "bold": true, "mono": true, "type": "text", "align": "center", "field": "code", "fontSize": 7}, {"h": 4.6, "w": 47, "x": 1.5, "y": 19.4, "id": "price", "bold": true, "type": "text", "align": "center", "field": "sticker", "fontSize": 10}]',
  1, 1);
