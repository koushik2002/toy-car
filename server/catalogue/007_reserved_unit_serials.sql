-- Previously unnumbered stock can already be reserved. Keep those pieces reserved when
-- enabling unit tracking so open events can close and pending checkouts can release stock.
WITH reservations AS (
  SELECT s.product_id, s.event_id::text AS reference, s.taken - s.sold AS quantity
  FROM billing_event_stock s JOIN billing_events e ON e.id=s.event_id
  WHERE e.closed_at IS NULL AND s.taken>s.sold
  UNION ALL
  SELECT i.product_id, o.id::text, i.quantity
  FROM commerce_order_items i JOIN commerce_orders o ON o.id=i.order_id
  WHERE o.channel='online' AND o.status='pending_payment'
), missing_units AS (
  SELECT r.product_id,r.reference,n
  FROM reservations r
  CROSS JOIN LATERAL generate_series(1, r.quantity - (
    SELECT count(*)::integer FROM inventory_units u
    WHERE u.product_id=r.product_id AND u.sale_reference=r.reference AND u.state='reserved'
  )) AS units(n)
), numbered AS (
  SELECT *,row_number() OVER (ORDER BY product_id,reference,n) AS serial_number
  FROM missing_units
)
INSERT INTO inventory_units(id,product_id,serial_code,state,sale_reference)
SELECT md5('legacy-reserved:' || product_id || ':' || reference || ':' || n)::uuid,
  product_id,'TK-R-U' || lpad(serial_number::text,10,'0'),'reserved',reference
FROM numbered;
