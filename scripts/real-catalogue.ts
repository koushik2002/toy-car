import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { moveOne } from '../server/events/routes.js';

/**
 * The client's real stock for the local demo, entered the way Stock in does it: one row per piece
 * with its own 7-digit SKU. Prices are in paise and include GST.
 *
 * - Supplier invoice 7536 (Manoghna Enterprises, 11 Dec 2026): purchase price = amount after the
 *   supplier's 33.33% discount plus 5% GST; sticker price = the MRP printed on the invoice line.
 *   The display box on the invoice is not stock.
 * - Supplier invoice HWZ-2412-01 (HW Zone, 24 Dec 2026): prices include tax; purchase price = the
 *   line's "your price" plus its share of the ₹350 shipping by value; sticker price = the printed
 *   price. Each line is a boxed set of 6 sold whole or car by car.
 *
 * Brand, category and scale are a best reading of the invoice text; the shop can change them
 * on the products page. Models stay hidden from the website until their five photos are added.
 *
 * Then one live demo event takes three pieces out to the stall, so the client can see how stock
 * goes into an event. Nothing is sold.
 */
type Line = {
  name: string;
  scale: string;
  category: string;
  qty: number;
  purchase: number;
  sticker: number;
  pieces: number;
};
type Invoice = {
  supplier: { name: string; gstin: string; phone: string };
  invoiceNo: string;
  invoiceDate: string;
  shippingPaise: number;
  brand: string;
  lines: Line[];
};

const invoices: Invoice[] = [
  {
    supplier: { name: 'Manoghna Enterprises', gstin: '29AKPPM0261L1ZP', phone: '9880214254' },
    invoiceNo: '7536',
    invoiceDate: '2026-12-11',
    shippingPaise: 0,
    brand: 'Bburago',
    lines: [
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
    ],
  },
  {
    supplier: { name: 'HW Zone', gstin: '', phone: '+91 99251 92357' },
    invoiceNo: 'HWZ-2412-01',
    invoiceDate: '2026-12-24',
    shippingPaise: 35000,
    brand: 'Majorette',
    lines: [
      {
        name: 'Majorette BMW Edition White M Livery',
        scale: '',
        category: 'Sets',
        qty: 1,
        purchase: 306684,
        sticker: 319900,
        pieces: 6,
      },
      {
        name: 'Majorette BMW Edition Metal Cars',
        scale: '',
        category: 'Sets',
        qty: 2,
        purchase: 212158,
        sticker: 234300,
        pieces: 6,
      },
    ],
  },
];

const demoEvent = {
  name: 'Bengaluru Diecast Meet (demo)',
  venue: 'Palace Grounds, Hall 2, Stall 14',
  // One piece of each of these models goes to the stall.
  takeOut: ['Ferrari F80', 'Oracle Red Bull Racing RB21', 'Majorette BMW Edition Metal Cars'],
};

async function postInvoice(client: pg.PoolClient, invoice: Invoice, ownerId: string) {
  const supplier = await client.query<{ id: string }>(
    `INSERT INTO suppliers(id,name,gstin,phone,created_by) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT (name_key) DO UPDATE SET active=true RETURNING id`,
    [randomUUID(), invoice.supplier.name, invoice.supplier.gstin, invoice.supplier.phone, ownerId],
  );
  const receiptId = randomUUID();
  const number = await client.query<{ value: string }>(
    `SELECT 'PR-' || to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY') || '-' ||
       lpad(nextval('purchase_receipt_number_seq')::text,5,'0') AS value`,
  );
  // Inserted as a draft and posted at the end, because posted rows are immutable.
  await client.query(
    `INSERT INTO purchase_receipts(id,receipt_number,supplier_id,supplier_invoice_no,supplier_invoice_date,
       note,shipping_paise,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      receiptId,
      number.rows[0].value,
      supplier.rows[0].id,
      invoice.invoiceNo,
      invoice.invoiceDate,
      `Supplier invoice ${invoice.invoiceNo}`,
      invoice.shippingPaise,
      ownerId,
    ],
  );
  const categories = new Map<string, string>();
  for (const name of new Set(invoice.lines.map((line) => line.category))) {
    const row = await client.query<{ id: string }>(
      `INSERT INTO catalogue_categories(id,name,created_by) VALUES($1,$2,$3)
       ON CONFLICT (name_key) DO UPDATE SET name=excluded.name RETURNING id`,
      [randomUUID(), name, ownerId],
    );
    categories.set(name, row.rows[0].id);
  }
  let position = 0;
  for (const line of invoice.lines) {
    const productId = randomUUID();
    const sku = `RS-${randomUUID().slice(0, 8).toUpperCase()}`;
    // The model's internal "M" number comes from catalogue_model_code_seq (a trigger fills it in).
    await client.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,scale,price_paise,mrp_paise,available,
         serial_tracking,category_id,avg_cost_paise,description)
       VALUES($1,$2,$3,$4,$4,$5,$6,$6,$7,true,$8,$9,$10)`,
      [
        productId,
        sku,
        line.name,
        invoice.brand,
        line.scale,
        line.sticker,
        line.qty,
        categories.get(line.category),
        line.purchase,
        `${line.name}${line.pieces > 1 ? ` (set of ${line.pieces})` : ''} by ${invoice.brand}.`,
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
}

/** A live event (started 10 minutes ago, ends in 2 days) with three pieces taken to the stall. */
async function seedDemoEvent(client: pg.PoolClient, ownerId: string) {
  const eventId = randomUUID();
  await client.query(
    `INSERT INTO events(id,name,venue,starts_at,ends_at,created_by,status)
     VALUES($1,$2,$3,now() - interval '10 minutes',now() + interval '2 days',$4,'live')`,
    [eventId, demoEvent.name, demoEvent.venue, ownerId],
  );
  for (const name of demoEvent.takeOut) {
    const unit = await client.query<{ code: string }>(
      `SELECT u.code FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id
        WHERE p.name=$1 AND u.state='available' ORDER BY u.code DESC LIMIT 1`,
      [name],
    );
    // The same move a scan in "Take to the event" makes, so movements are recorded.
    await moveOne(client, {
      eventId,
      eventName: demoEvent.name,
      code: unit.rows[0].code,
      direction: 'out',
      sourceKey: `scan:${randomUUID()}`,
      actorId: ownerId,
    });
  }
}

export async function seedRealCatalogue(pool: pg.Pool, ownerId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const invoice of invoices) await postInvoice(client, invoice, ownerId);
    await seedDemoEvent(client, ownerId);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
