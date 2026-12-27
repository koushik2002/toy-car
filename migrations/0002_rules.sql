-- Database rules for Tiny Kars on D1 (SQLite): business-rule checks, numbering, protected
-- (append-only) records, and values PostgreSQL filled in with BEFORE triggers.
--
-- SQLite triggers cannot change NEW and cannot use WITH clauses, so values that PostgreSQL set
-- before the row was written are set by AFTER triggers in the same statement. RETURNING shows
-- the row as inserted, before those triggers ran: re-select generated codes and numbers.

-- assert_ok: the batch guard. INSERT INTO assert_ok(ok, code) SELECT <condition>, 'RULE_NAME'
-- aborts the statement (and so the whole D1 batch) when the condition is not exactly 1.
CREATE VIEW assert_ok AS SELECT 1 AS ok, '' AS code;
CREATE TRIGGER assert_ok_insert INSTEAD OF INSERT ON assert_ok
WHEN NEW.ok IS NOT 1
BEGIN
  SELECT RAISE(ABORT, 'BUSINESS:' || NEW.code);
END;

-- Numbering. `value` is the last number handed out (PostgreSQL sequence semantics: a number is
-- never reused, even when the work that took it fails). Take one with
--   UPDATE sequences SET value = value + 1 WHERE name = ?1 RETURNING value
CREATE TABLE sequences (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO sequences(name, value) VALUES
  ('billing_correction_number', 0),
  ('billing_invoice_number', 0),
  ('catalogue_generated_sku', 99999),
  ('catalogue_generated_unit', 99999),
  ('catalogue_model_code', 0),
  ('catalogue_scan_code', 1000000),
  ('commerce_order_number', 1000),
  ('purchase_receipt_number', 0);

-- ---------------------------------------------------------------------------------------------
-- Append-only and immutable records
-- ---------------------------------------------------------------------------------------------
CREATE TRIGGER billing_invoice_immutable_update BEFORE UPDATE ON billing_invoices
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_invoice_immutable_delete BEFORE DELETE ON billing_invoices
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_invoice_item_immutable_update BEFORE UPDATE ON billing_invoice_items
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_invoice_item_immutable_delete BEFORE DELETE ON billing_invoice_items
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_invoice_payment_immutable_update BEFORE UPDATE ON billing_invoice_payments
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_invoice_payment_immutable_delete BEFORE DELETE ON billing_invoice_payments
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_invoice_correction_immutable_update BEFORE UPDATE ON billing_invoice_corrections
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_invoice_correction_immutable_delete BEFORE DELETE ON billing_invoice_corrections
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_correction_line_immutable_update BEFORE UPDATE ON billing_correction_lines
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;
CREATE TRIGGER billing_correction_line_immutable_delete BEFORE DELETE ON billing_correction_lines
BEGIN SELECT RAISE(ABORT, 'RULE:Issued invoices are immutable'); END;

CREATE TRIGGER commerce_loyalty_entry_immutable_update BEFORE UPDATE ON commerce_loyalty_entries
BEGIN SELECT RAISE(ABORT, 'RULE:Financial ledger entries are append-only'); END;
CREATE TRIGGER commerce_loyalty_entry_immutable_delete BEFORE DELETE ON commerce_loyalty_entries
BEGIN SELECT RAISE(ABORT, 'RULE:Financial ledger entries are append-only'); END;
CREATE TRIGGER commerce_wallet_entry_immutable_update BEFORE UPDATE ON commerce_wallet_entries
BEGIN SELECT RAISE(ABORT, 'RULE:Financial ledger entries are append-only'); END;
CREATE TRIGGER commerce_wallet_entry_immutable_delete BEFORE DELETE ON commerce_wallet_entries
BEGIN SELECT RAISE(ABORT, 'RULE:Financial ledger entries are append-only'); END;
CREATE TRIGGER commerce_payment_review_resolution_immutable_update BEFORE UPDATE ON commerce_payment_review_resolutions
BEGIN SELECT RAISE(ABORT, 'RULE:Financial ledger entries are append-only'); END;
CREATE TRIGGER commerce_payment_review_resolution_immutable_delete BEFORE DELETE ON commerce_payment_review_resolutions
BEGIN SELECT RAISE(ABORT, 'RULE:Financial ledger entries are append-only'); END;
CREATE TRIGGER commerce_order_event_immutable_update BEFORE UPDATE ON commerce_order_events
BEGIN SELECT RAISE(ABORT, 'RULE:Order events are append-only'); END;
CREATE TRIGGER commerce_order_event_immutable_delete BEFORE DELETE ON commerce_order_events
BEGIN SELECT RAISE(ABORT, 'RULE:Order events are append-only'); END;
CREATE TRIGGER event_movement_immutable_update BEFORE UPDATE ON event_movements
BEGIN SELECT RAISE(ABORT, 'RULE:Inventory movements are append-only'); END;
CREATE TRIGGER event_movement_immutable_delete BEFORE DELETE ON event_movements
BEGIN SELECT RAISE(ABORT, 'RULE:Inventory movements are append-only'); END;
CREATE TRIGGER inventory_movement_immutable_update BEFORE UPDATE ON inventory_movements
BEGIN SELECT RAISE(ABORT, 'RULE:Inventory movements are append-only'); END;
CREATE TRIGGER inventory_movement_immutable_delete BEFORE DELETE ON inventory_movements
BEGIN SELECT RAISE(ABORT, 'RULE:Inventory movements are append-only'); END;
CREATE TRIGGER identity_audit_immutable_update BEFORE UPDATE ON identity_audit_log
BEGIN SELECT RAISE(ABORT, 'RULE:Audit entries are append-only'); END;
CREATE TRIGGER identity_audit_immutable_delete BEFORE DELETE ON identity_audit_log
BEGIN SELECT RAISE(ABORT, 'RULE:Audit entries are append-only'); END;

-- Purchase lines can change only while their receipt is a draft.
CREATE TRIGGER purchase_lines_immutable_insert BEFORE INSERT ON purchase_receipt_lines
WHEN (SELECT status FROM purchase_receipts WHERE id = NEW.receipt_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'RULE:Posted purchase lines are immutable'); END;
CREATE TRIGGER purchase_lines_immutable_update BEFORE UPDATE ON purchase_receipt_lines
WHEN (SELECT status FROM purchase_receipts WHERE id = OLD.receipt_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'RULE:Posted purchase lines are immutable'); END;
CREATE TRIGGER purchase_lines_immutable_delete BEFORE DELETE ON purchase_receipt_lines
WHEN (SELECT status FROM purchase_receipts WHERE id = OLD.receipt_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'RULE:Posted purchase lines are immutable'); END;

-- ---------------------------------------------------------------------------------------------
-- Product codes: model code "M000001" when none is given, and its scan codes
-- ---------------------------------------------------------------------------------------------
-- The next free model number above the sequence: either sequence+1, or the number just after a
-- model code someone already used (codes can be typed by hand).
CREATE TRIGGER catalogue_product_codes AFTER INSERT ON catalogue_products
BEGIN
  -- 1. Model code when none was given.
  UPDATE sequences SET value = (
    SELECT min(candidate + 1) FROM (
      SELECT value AS candidate FROM sequences WHERE name = 'catalogue_model_code'
      UNION ALL
      SELECT CAST(substr(code, 2) AS INTEGER) FROM catalogue_codes
       WHERE code GLOB 'M[0-9][0-9][0-9][0-9][0-9][0-9]'
         AND CAST(substr(code, 2) AS INTEGER) >= (SELECT value FROM sequences WHERE name = 'catalogue_model_code')
    ) AS c
    WHERE NOT EXISTS (
      SELECT 1 FROM catalogue_codes WHERE code = 'M' || printf('%06d', c.candidate + 1)
    )
  ) WHERE name = 'catalogue_model_code' AND NEW.code IS NULL;
  UPDATE catalogue_products
     SET code = 'M' || printf('%06d', (SELECT value FROM sequences WHERE name = 'catalogue_model_code'))
   WHERE id = NEW.id AND NEW.code IS NULL;
  -- 2. Register the model code and SKU as scan codes.
  INSERT INTO catalogue_codes(code, product_id, kind)
    VALUES ((SELECT code FROM catalogue_products WHERE id = NEW.id), NEW.id, 'product');
  INSERT INTO catalogue_codes(code, product_id, kind) VALUES (upper(NEW.sku), NEW.id, 'sku')
    ON CONFLICT (code) DO NOTHING;
END;

-- Brand and series rows, and the product's links to them (PostgreSQL: catalogue_sync_references).
CREATE TRIGGER catalogue_sync_references_insert AFTER INSERT ON catalogue_products
BEGIN
  INSERT INTO catalogue_brands(id, name, name_key)
    VALUES (
      lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
        || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
      trim(NEW.brand), lower(trim(NEW.brand)))
    ON CONFLICT (name_key) DO UPDATE SET name = excluded.name;
  INSERT INTO catalogue_series(id, brand_id, name, name_key)
    VALUES (
      lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
        || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
      (SELECT id FROM catalogue_brands WHERE name_key = lower(trim(NEW.brand))),
      trim(NEW.series), lower(trim(NEW.series)))
    ON CONFLICT (brand_id, name_key) DO UPDATE SET name = excluded.name;
  UPDATE catalogue_products
     SET brand_id = (SELECT id FROM catalogue_brands WHERE name_key = lower(trim(NEW.brand))),
         series_id = (SELECT s.id FROM catalogue_series s JOIN catalogue_brands b ON b.id = s.brand_id
                       WHERE b.name_key = lower(trim(NEW.brand)) AND s.name_key = lower(trim(NEW.series)))
   WHERE id = NEW.id;
END;

CREATE TRIGGER catalogue_sync_references_update AFTER UPDATE OF brand, series ON catalogue_products
BEGIN
  INSERT INTO catalogue_brands(id, name, name_key)
    VALUES (
      lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
        || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
      trim(NEW.brand), lower(trim(NEW.brand)))
    ON CONFLICT (name_key) DO UPDATE SET name = excluded.name;
  INSERT INTO catalogue_series(id, brand_id, name, name_key)
    VALUES (
      lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
        || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
      (SELECT id FROM catalogue_brands WHERE name_key = lower(trim(NEW.brand))),
      trim(NEW.series), lower(trim(NEW.series)))
    ON CONFLICT (brand_id, name_key) DO UPDATE SET name = excluded.name;
  UPDATE catalogue_products
     SET brand_id = (SELECT id FROM catalogue_brands WHERE name_key = lower(trim(NEW.brand))),
         series_id = (SELECT s.id FROM catalogue_series s JOIN catalogue_brands b ON b.id = s.brand_id
                       WHERE b.name_key = lower(trim(NEW.brand)) AND s.name_key = lower(trim(NEW.series)))
   WHERE id = NEW.id;
END;

-- Variant groups (PostgreSQL: catalogue_sync_variant).
CREATE TRIGGER catalogue_sync_variant_insert AFTER INSERT ON catalogue_products
BEGIN
  INSERT INTO catalogue_variant_groups(id, code)
    SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
             || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
           NEW.variant_group
     WHERE NEW.variant_group <> ''
    ON CONFLICT (code) DO NOTHING;
  INSERT INTO catalogue_product_variants(product_id, group_id, label)
    VALUES (NEW.id, (SELECT id FROM catalogue_variant_groups WHERE code = NEW.variant_group AND NEW.variant_group <> ''), NEW.variant_label)
    ON CONFLICT (product_id) DO UPDATE SET group_id = excluded.group_id, label = excluded.label;
END;

CREATE TRIGGER catalogue_sync_variant_update AFTER UPDATE OF variant_group, variant_label ON catalogue_products
BEGIN
  INSERT INTO catalogue_variant_groups(id, code)
    SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
             || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
           NEW.variant_group
     WHERE NEW.variant_group <> ''
    ON CONFLICT (code) DO NOTHING;
  INSERT INTO catalogue_product_variants(product_id, group_id, label)
    VALUES (NEW.id, (SELECT id FROM catalogue_variant_groups WHERE code = NEW.variant_group AND NEW.variant_group <> ''), NEW.variant_label)
    ON CONFLICT (product_id) DO UPDATE SET group_id = excluded.group_id, label = excluded.label;
END;

-- ---------------------------------------------------------------------------------------------
-- Piece SKUs: the next free 7-digit number when none is given (from 1000001), and scan codes
-- ---------------------------------------------------------------------------------------------
CREATE TRIGGER inventory_unit_codes AFTER INSERT ON inventory_units
BEGIN
  -- 1. Next free 7-digit SKU when none was given.
  UPDATE sequences SET value = (
    SELECT min(candidate + 1) FROM (
      SELECT value AS candidate FROM sequences WHERE name = 'catalogue_scan_code'
      UNION ALL
      SELECT CAST(code AS INTEGER) FROM catalogue_codes
       WHERE code GLOB '[1-9][0-9][0-9][0-9][0-9][0-9][0-9]*' AND code NOT GLOB '*[^0-9]*'
         AND CAST(code AS INTEGER) >= (SELECT value FROM sequences WHERE name = 'catalogue_scan_code')
    ) AS c
    WHERE NOT EXISTS (SELECT 1 FROM catalogue_codes WHERE code = CAST(c.candidate + 1 AS TEXT))
  ) WHERE name = 'catalogue_scan_code' AND NEW.code IS NULL;
  UPDATE inventory_units
     SET code = CAST((SELECT value FROM sequences WHERE name = 'catalogue_scan_code') AS TEXT)
   WHERE id = NEW.id AND NEW.code IS NULL;
  -- 2. Register the SKU and serial as scan codes.
  INSERT INTO catalogue_codes(code, product_id, unit_id, kind)
    VALUES ((SELECT code FROM inventory_units WHERE id = NEW.id), NEW.product_id, NEW.id, 'unit');
  INSERT INTO catalogue_codes(code, product_id, unit_id, kind)
    VALUES (upper(NEW.serial_code), NEW.product_id, NEW.id, 'serial') ON CONFLICT (code) DO NOTHING;
END;

-- A piece that is no longer sold forgets its sale price (PostgreSQL: inventory_units_clear_sale).
CREATE TRIGGER inventory_units_clear_sale AFTER UPDATE OF state ON inventory_units
WHEN OLD.state = 'sold' AND NEW.state <> 'sold'
BEGIN
  UPDATE inventory_units SET sold_price_paise = NULL, sold_via = NULL WHERE id = NEW.id;
END;

-- Website price = lowest sticker price among pieces in the store (not at an event).
CREATE TRIGGER inventory_units_listing_price_insert AFTER INSERT ON inventory_units
BEGIN
  UPDATE catalogue_products
     SET price_paise = lowest, mrp_paise = max(mrp_paise, lowest), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM (SELECT min(sticker_price_paise) AS lowest FROM inventory_units
           WHERE product_id = NEW.product_id AND state = 'available' AND event_id IS NULL
             AND sticker_price_paise IS NOT NULL) AS l
   WHERE catalogue_products.id = NEW.product_id AND l.lowest IS NOT NULL AND price_paise IS NOT l.lowest;
END;

CREATE TRIGGER inventory_units_listing_price_update AFTER UPDATE OF state, event_id, sticker_price_paise ON inventory_units
WHEN NEW.state IS NOT OLD.state OR NEW.event_id IS NOT OLD.event_id
  OR NEW.sticker_price_paise IS NOT OLD.sticker_price_paise
BEGIN
  UPDATE catalogue_products
     SET price_paise = lowest, mrp_paise = max(mrp_paise, lowest), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM (SELECT min(sticker_price_paise) AS lowest FROM inventory_units
           WHERE product_id = NEW.product_id AND state = 'available' AND event_id IS NULL
             AND sticker_price_paise IS NOT NULL) AS l
   WHERE catalogue_products.id = NEW.product_id AND l.lowest IS NOT NULL AND price_paise IS NOT l.lowest;
END;

-- ---------------------------------------------------------------------------------------------
-- Orders: TK-YYYY-N order numbers
-- ---------------------------------------------------------------------------------------------
CREATE TRIGGER commerce_orders_number AFTER INSERT ON commerce_orders
WHEN NEW.order_number IS NULL
BEGIN
  UPDATE sequences SET value = value + 1 WHERE name = 'commerce_order_number';
  UPDATE commerce_orders
     SET order_number = 'TK-' || strftime('%Y', 'now') || '-' || (SELECT value FROM sequences WHERE name = 'commerce_order_number')
   WHERE id = NEW.id;
END;

-- ---------------------------------------------------------------------------------------------
-- Events: days follow times in India time; old callers may give days only
-- ---------------------------------------------------------------------------------------------
CREATE TRIGGER events_days_and_times_insert AFTER INSERT ON events
BEGIN
  UPDATE events
     SET starts_at = coalesce(starts_at, strftime('%Y-%m-%dT%H:%M:%fZ', starts_on, '-330 minutes')),
         ends_at = coalesce(ends_at, strftime('%Y-%m-%dT%H:%M:%fZ', ends_on, '+1 day', '-331 minutes'))
   WHERE id = NEW.id AND (NEW.starts_at IS NULL OR NEW.ends_at IS NULL);
  UPDATE events
     SET starts_on = date(starts_at, '+330 minutes'),
         ends_on = date(ends_at, '+330 minutes')
   WHERE id = NEW.id;
END;

CREATE TRIGGER events_days_from_times_update AFTER UPDATE OF starts_at, ends_at ON events
BEGIN
  UPDATE events
     SET starts_on = date(NEW.starts_at, '+330 minutes'),
         ends_on = date(NEW.ends_at, '+330 minutes')
   WHERE id = NEW.id;
END;
