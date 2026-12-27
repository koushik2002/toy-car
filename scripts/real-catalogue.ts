import { randomUUID } from 'node:crypto';
import type pg from 'pg';

/**
 * The client's real stock for the local demo, from supplier invoice 7536 (Manoghna Enterprises,
 * 11 Dec 2026), entered the way Stock in does it: one row per piece with its own 7-digit SKU,
 * purchase price = amount after the supplier's 33.33% discount plus 5% GST, sticker price =
 * the MRP printed on the invoice line. The display box on the invoice is not stock.
 *
 * Brand, category and scale are a best reading of the invoice text; the shop can change them
 * on the products page. Models stay hidden from the website until their five photos are added.
 */
const lines = [
  {
    name: 'McLaren F1 2 Pack Premium',
    scale: '1:64',
    category: 'Formula 1',
    qty: 1,
    purchase: 145257,
    sticker: 207500,
    pieces: 2,
  },
  {
    name: 'Ferrari F1 2 Pack Premium',
    scale: '1:64',
    category: 'Formula 1',
    qty: 1,
    purchase: 145257,
    sticker: 207500,
    pieces: 2,
  },
  {
    name: 'Porsche 911 GT3 R',
    scale: '',
    category: 'Racing & GT',
    qty: 1,
    purchase: 209661,
    sticker: 299500,
    pieces: 1,
  },
  {
    name: 'Ferrari F80',
    scale: '1:64',
    category: 'Supercars',
    qty: 2,
    purchase: 75254,
    sticker: 107500,
    pieces: 1,
  },
  {
    name: 'Oracle Red Bull Racing RB21',
    scale: '',
    category: 'Formula 1',
    qty: 1,
    purchase: 83655,
    sticker: 119500,
    pieces: 1,
  },
];
const brand = 'Bburago';

export async function seedRealCatalogue(pool: pg.Pool, ownerId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const supplier = await client.query<{ id: string }>(
      `INSERT INTO suppliers(id,name,gstin,phone,created_by) VALUES($1,'Manoghna Enterprises','29AKPPM0261L1ZP','9880214254',$2)
       ON CONFLICT (name_key) DO UPDATE SET active=true RETURNING id`,
      [randomUUID(), ownerId],
    );
    const receiptId = randomUUID();
    const number = await client.query<{ value: string }>(
      `SELECT 'PR-' || to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY') || '-' ||
         lpad(nextval('purchase_receipt_number_seq')::text,5,'0') AS value`,
    );
    await client.query(
      `INSERT INTO purchase_receipts(id,receipt_number,supplier_id,supplier_invoice_no,supplier_invoice_date,
         note,created_by) VALUES($1,$2,$3,'7536','2026-12-11','Supplier invoice 7536',$4)`,
      [receiptId, number.rows[0].value, supplier.rows[0].id, ownerId],
    );
    const categories = new Map<string, string>();
    for (const name of new Set(lines.map((line) => line.category))) {
      const row = await client.query<{ id: string }>(
        `INSERT INTO catalogue_categories(id,name,created_by) VALUES($1,$2,$3)
         ON CONFLICT (name_key) DO UPDATE SET name=excluded.name RETURNING id`,
        [randomUUID(), name, ownerId],
      );
      categories.set(name, row.rows[0].id);
    }
    let position = 0;
    for (const line of lines) {
      const productId = randomUUID();
      const sku = `RS-${randomUUID().slice(0, 8).toUpperCase()}`;
      await client.query(
        `INSERT INTO catalogue_products(id,sku,name,brand,series,scale,price_paise,mrp_paise,available,
           serial_tracking,category_id,avg_cost_paise,description)
         VALUES($1,$2,$3,$4,$4,$5,$6,$6,$7,true,$8,$9,$10)`,
        [
          productId,
          sku,
          line.name,
          brand,
          line.scale,
          line.sticker,
          line.qty,
          categories.get(line.category),
          line.purchase,
          `${line.name}${line.pieces > 1 ? ` (set of ${line.pieces})` : ''} by ${brand}.`,
        ],
      );
      for (let n = 0; n < line.qty; n += 1)
        await client.query(
          `INSERT INTO inventory_units(id,product_id,code,serial_code,purchase_receipt_id,purchase_price_paise,
             sticker_price_paise,pieces_total,pieces_left)
           SELECT $1,$2,c,c,$3,$4,$5,$6,$6 FROM catalogue_next_scan_code() c`,
          [randomUUID(), productId, receiptId, line.purchase, line.sticker, line.pieces],
        );
      position += 1;
      await client.query(
        `INSERT INTO purchase_receipt_lines(id,receipt_id,product_id,quantity,unit_cost_paise,position)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), receiptId, productId, line.qty, line.purchase, position],
      );
      await client.query(
        `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
         VALUES($1,$2,$3,$3,$4,$5,$6)`,
        [
          randomUUID(),
          productId,
          line.qty,
          `Stock in ${number.rows[0].value}`,
          `purchase:${receiptId}:${productId}`,
          ownerId,
        ],
      );
    }
    await client.query(
      "UPDATE purchase_receipts SET status='posted',posted_at=now(),posted_by=$2 WHERE id=$1",
      [receiptId, ownerId],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
