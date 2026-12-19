ALTER TABLE billing_invoices
  DROP CONSTRAINT billing_invoices_payment_method_check,
  ADD CONSTRAINT billing_invoices_payment_method_check
    CHECK (payment_method IN ('', 'cash', 'upi', 'card', 'bank_transfer', 'online', 'test', 'split')),
  ADD COLUMN payment_breakdown jsonb,
  ADD CONSTRAINT billing_payment_breakdown_check CHECK (
    (payment_method <> 'split' AND payment_breakdown IS NULL)
    OR (
      payment_method = 'split' AND channel = 'offline' AND payment_breakdown IS NOT NULL
      AND jsonb_typeof(payment_breakdown) = 'object'
      AND payment_breakdown ?& ARRAY['cash','upi','card']
      AND (payment_breakdown - 'cash' - 'upi' - 'card') = '{}'::jsonb
      AND jsonb_typeof(payment_breakdown->'cash') = 'number'
      AND jsonb_typeof(payment_breakdown->'upi') = 'number'
      AND jsonb_typeof(payment_breakdown->'card') = 'number'
      AND (payment_breakdown->>'cash')::bigint >= 0
      AND (payment_breakdown->>'upi')::bigint >= 0
      AND (payment_breakdown->>'card')::bigint >= 0
      AND (payment_breakdown->>'cash')::bigint + (payment_breakdown->>'upi')::bigint
          + (payment_breakdown->>'card')::bigint = total_paise
    )
  );

ALTER TABLE billing_invoice_items ADD COLUMN line_discount_paise integer NOT NULL DEFAULT 0
  CHECK (line_discount_paise >= 0 AND line_discount_paise <= line_total_paise);
