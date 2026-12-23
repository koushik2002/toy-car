import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';
import { isEventCashier, lockOpenEvent } from './events.js';
import {
  SUPER_ONLY_DATE_MESSAGE,
  cleanCustomFields,
  invoiceNumberPattern,
  lineCustomFields,
  todayIstSql,
} from './access.js';

type Payment = { cash: number; upi: number; card: number };
type EditItem = {
  productId?: string;
  name?: string;
  sku?: string;
  unitPricePaise?: number;
  quantity: number;
  lineDiscountPaise?: number;
  hsn?: string;
  serialCodes?: string[];
  customFields?: Record<string, string>;
};
type EditBody = {
  revisionId: string;
  expectedRevision: number;
  reason?: string;
  invoiceNumber?: string;
  billDate?: string;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  customerAddress?: string;
  note?: string;
  couponCode?: string;
  couponDiscountPaise?: number;
  shippingPaise?: number;
  paymentMethod?: '' | 'cash' | 'upi' | 'card' | 'bank_transfer' | 'split';
  paymentBreakdown?: Payment;
  expectedTotalPaise: number;
  items?: EditItem[];
};
type Closing = {
  cashCounted: number;
  upiCounted: number;
  cardCounted?: number;
  cashSales: number;
  upiSales: number;
  cardSales?: number;
  cashDifference: number;
  upiDifference: number;
  cardDifference?: number;
  countedStock: Record<string, number>;
  returnedSerials?: Record<string, string[]>;
  note: string;
};
type EventRow = { id: string; closed_at: Date | null; closing: Closing | null };
type BillRow = {
  id: string;
  invoice_number: string;
  channel: 'online' | 'offline';
  created_by: string;
  event_id: string | null;
  revision: number;
  subtotal_paise: number;
  discount_paise: number;
  tax_paise: number;
  total_paise: number;
  shipping_paise: number;
  coupon_code: string;
  coupon_discount_paise: number;
  payment_method: string;
  payment_breakdown: Payment | null;
  settings_snapshot: { defaultTaxBps?: number } | null;
  customer_name: string;
  customer_phone: string;
  customer_email: string;
  customer_address: string;
  note: string;
  bill_date_text: string;
  is_today: boolean;
};
type ItemRow = {
  id: string;
  product_id: string | null;
  name: string;
  quantity: number;
  unit_price_paise: number;
  line_discount_paise: number;
};
type OldUnit = {
  unit_id: string | null;
  serial_code: string;
  product_id: string;
  unit_price_paise: number;
  purchase_price_paise: number | null;
  sticker_price_paise: number | null;
  stock_type: string;
  invoice_item_id: string;
};
type Product = {
  id: string;
  sku: string;
  name: string;
  price_paise: number;
  mrp_paise: number;
  serial_tracking: boolean;
};
type UnitRow = {
  id: string;
  serial_code: string;
  product_id: string;
  state: string;
  sale_reference: string | null;
  purchase_price_paise: number | null;
  stock_type: string;
};
type Line = {
  product: Product | null;
  sku: string;
  name: string;
  quantity: number;
  price: number;
  discount: number;
  hsn: string;
  customFields: Record<string, string>;
  codes: string[];
  tracked: boolean;
  keepLegacy: boolean;
};

const amount = { type: 'integer', minimum: 0, maximum: 2147483647 };
const inr = (paise: number) => '₹' + (paise / 100).toFixed(2);

function stop(status: number, code: string, message: string): never {
  throw Object.assign(new Error(message), { httpStatus: status, publicCode: code });
}
const conflict = (message: string): never => stop(409, 'INVOICE_CONFLICT', message);

type SheetColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
const builtInLabels = [
  'sl no',
  'sku',
  'product name',
  'qty',
  'price',
  'disc (rs.)',
  'disc',
  'net price',
  'hsn',
];
async function sheetColumns(db: Pick<Pool, 'query'>) {
  const result = await db.query<{ settings: { columns?: SheetColumn[] } }>(
    'SELECT settings FROM billing_sheet_settings WHERE singleton=true',
  );
  return result.rows[0]?.settings.columns ?? [];
}

export async function registerInvoiceEdit(app: FastifyInstance, pool: Pool, auth: IdentityConfig) {
  const staffRoles = ['seller', 'admin', 'super_admin'] as const;

  app.get('/api/billing/sheet-columns', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, [...staffRoles]))) return reply;
    return reply.header('Cache-Control', 'no-store').send({ columns: await sheetColumns(pool) });
  });

  app.put<{ Body: { columns: SheetColumn[] } }>(
    '/api/billing/sheet-columns',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['columns'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 30,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'label', 'type', 'visible'],
                properties: {
                  id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
                  label: { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' },
                  type: { enum: ['text', 'number', 'date'] },
                  visible: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const columns = request.body.columns.map((column) => ({
        ...column,
        label: column.label.trim().replace(/\s+/g, ' '),
      }));
      const labels = columns.map((column) => column.label.toLowerCase());
      if (new Set(columns.map((column) => column.id)).size !== columns.length)
        return reply.code(400).send({ error: { message: 'Column IDs must be unique.' } });
      if (new Set(labels).size !== labels.length || labels.some((l) => builtInLabels.includes(l)))
        return reply.code(400).send({ error: { message: 'Give each column a different name.' } });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const before = await sheetColumns(client);
        const removed = before
          .map((column) => column.id)
          .filter((id) => !columns.some((column) => column.id === id));
        await client.query('UPDATE billing_sheet_settings SET settings=$1 WHERE singleton=true', [
          JSON.stringify({ columns }),
        ]);
        // Deleting a column deletes its values from the bills (earlier revisions keep their copy).
        if (removed.length) {
          await client.query("SELECT set_config('tinykars.sheet_columns','on',true)");
          await client.query(
            `UPDATE billing_invoice_items SET custom_fields=custom_fields - $1::text[]
              WHERE custom_fields ?| $1::text[]`,
            [removed],
          );
        }
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'billing.sheet_columns_saved',$2,$3,$4)`,
          [randomUUID(), session.user.id, request.id, JSON.stringify({ columns, removed })],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return { columns };
    },
  );

  // Numbered cars of one model that can still be put on a bill (for "pick automatically").
  app.get<{ Params: { id: string }; Querystring: { eventId?: string; limit?: number } }>(
    '/api/billing/products/:id/units',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            eventId: { type: 'string', format: 'uuid' },
            limit: { type: 'integer', minimum: 1, maximum: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...staffRoles]))) return reply;
      const { eventId, limit } = request.query;
      const result = await pool.query<{ serial_code: string }>(
        `SELECT serial_code FROM inventory_units WHERE product_id=$1
           AND (($2::uuid IS NULL AND state='available')
             OR ($2::uuid IS NOT NULL AND state='reserved' AND sale_reference=$2::text))
         ORDER BY serial_code LIMIT $3`,
        [request.params.id, eventId ?? null, limit ?? 100],
      );
      return reply
        .header('Cache-Control', 'no-store')
        .send({ serialCodes: result.rows.map((row) => row.serial_code) });
    },
  );

  app.post<{ Params: { id: string }; Body: EditBody }>(
    '/api/billing/invoices/:id/edit',
    {
      schema: {
        tags: ['Billing'],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['revisionId', 'expectedRevision', 'expectedTotalPaise'],
          properties: {
            revisionId: { type: 'string', format: 'uuid' },
            expectedRevision: amount,
            reason: { type: 'string', maxLength: 500 },
            invoiceNumber: { type: 'string', pattern: invoiceNumberPattern },
            billDate: { type: 'string', format: 'date' },
            customerName: { type: 'string', maxLength: 200 },
            customerPhone: { type: 'string', maxLength: 30 },
            customerEmail: { type: 'string', maxLength: 320 },
            customerAddress: { type: 'string', maxLength: 500 },
            note: { type: 'string', maxLength: 500 },
            couponCode: { type: 'string', maxLength: 80 },
            couponDiscountPaise: amount,
            shippingPaise: { type: 'integer', minimum: 0, maximum: 10000000 },
            paymentMethod: { enum: ['', 'cash', 'upi', 'card', 'bank_transfer', 'split'] },
            paymentBreakdown: {
              type: 'object',
              additionalProperties: false,
              required: ['cash', 'upi', 'card'],
              properties: { cash: amount, upi: amount, card: amount },
            },
            expectedTotalPaise: amount,
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['quantity'],
                properties: {
                  productId: { type: 'string', format: 'uuid' },
                  name: { type: 'string', maxLength: 200 },
                  sku: { type: 'string', maxLength: 80 },
                  unitPricePaise: { type: 'integer', minimum: 0, maximum: 10000000 },
                  quantity: { type: 'integer', minimum: 1, maximum: 100 },
                  lineDiscountPaise: { type: 'integer', minimum: 0, maximum: 10000000 },
                  hsn: { type: 'string', pattern: '^$|^[0-9]{4,8}$' },
                  serialCodes: {
                    type: 'array',
                    maxItems: 100,
                    uniqueItems: true,
                    items: { type: 'string', minLength: 1, maxLength: 80 },
                  },
                  customFields: lineCustomFields,
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...staffRoles]);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await applyEdit(
          client,
          request.params.id,
          request.body,
          session.user.role,
          session.user.id,
          request.id,
        );
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        const known = error as Error & {
          httpStatus?: number;
          statusCode?: number;
          publicCode?: string;
          code?: string;
          constraint?: string;
        };
        if (known.code === '23505' && known.constraint?.includes('invoice_number'))
          return reply.code(409).send({
            error: {
              code: 'INVOICE_NUMBER_TAKEN',
              message: 'That invoice number is already used.',
            },
            requestId: request.id,
          });
        if (known.httpStatus || known.statusCode === 409)
          return reply.code(known.httpStatus ?? 409).send({
            error: { code: known.publicCode ?? 'INVOICE_CONFLICT', message: known.message },
            requestId: request.id,
          });
        throw error;
      } finally {
        client.release();
      }
    },
  );
}

async function applyEdit(
  client: PoolClient,
  id: string,
  b: EditBody,
  role: string,
  userId: string,
  requestId: string,
) {
  const isSuper = role === 'super_admin';
  const {
    rows: [bill],
  } = await client.query<BillRow>(
    `SELECT *,to_char(bill_date,'YYYY-MM-DD') AS bill_date_text,
       bill_date=${todayIstSql} AS is_today FROM billing_invoices WHERE id=$1 FOR UPDATE`,
    [id],
  );
  if (!bill) return stop(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
  if (!isSuper && !bill.is_today) return stop(403, 'INVOICE_DATE_LOCKED', SUPER_ONLY_DATE_MESSAGE);
  if (role === 'seller' && (bill.channel !== 'offline' || bill.created_by !== userId))
    return stop(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');

  let event: EventRow | null = null;
  if (bill.event_id) {
    if (isSuper)
      event = (
        await client.query<EventRow>('SELECT * FROM billing_events WHERE id=$1 FOR UPDATE', [
          bill.event_id,
        ])
      ).rows[0];
    else event = (await lockOpenEvent(client, bill.event_id)) as unknown as EventRow;
    if (!event) return conflict('Event not found.');
    if (role === 'seller' && !(await isEventCashier(client, event.id, userId)))
      return stop(403, 'FORBIDDEN', 'You are not assigned to this event.');
    if (
      !isSuper &&
      !(
        await client.query(
          `SELECT 1 FROM billing_events WHERE id=$1 AND event_date=${todayIstSql}`,
          [event.id],
        )
      ).rowCount
    )
      return stop(403, 'INVOICE_DATE_LOCKED', 'Only a bill from a event held today can be edited.');
  }
  const closing: Closing | null =
    event?.closed_at && event.closing ? JSON.parse(JSON.stringify(event.closing)) : null;
  if (event?.closed_at && !closing) return conflict('This closed event has no cash-up to adjust.');

  const repeated = await client.query(
    'SELECT 1 FROM billing_invoice_revisions WHERE id=$1 AND invoice_id=$2',
    [b.revisionId, id],
  );
  if (repeated.rowCount) return { saved: true, revision: bill.revision };
  if (b.expectedRevision !== bill.revision)
    return conflict('This bill has changed since you opened it. Reopen it and review the changes.');
  const {
    rows: [job],
  } = await client.query<{ status: string }>(
    'SELECT status FROM billing_tally_jobs WHERE invoice_id=$1 FOR UPDATE',
    [id],
  );
  if (job?.status === 'processing')
    return conflict('Wait for the accounting sync to finish before editing this bill.');

  const online = bill.channel === 'online';
  if (!isSuper && b.invoiceNumber !== undefined && b.invoiceNumber !== bill.invoice_number)
    return stop(403, 'FORBIDDEN', 'Only the super admin can change the invoice number.');
  if (!isSuper && b.billDate !== undefined && b.billDate !== bill.bill_date_text)
    return stop(403, 'FORBIDDEN', 'Only the super admin can change the bill date.');
  const invoiceNumber = b.invoiceNumber ?? bill.invoice_number;
  if (invoiceNumber !== bill.invoice_number) {
    const taken = await client.query('SELECT 1 FROM billing_invoices WHERE invoice_number=$1', [
      invoiceNumber,
    ]);
    if (taken.rowCount)
      return stop(409, 'INVOICE_NUMBER_TAKEN', `Invoice number ${invoiceNumber} is already used.`);
  }
  if (online && b.items)
    return stop(
      409,
      'ONLINE_BILL_LOCKED',
      'This bill comes from an online order. Its items and payment follow the order; only the customer details, number, date and note can change here.',
    );

  const originalItems = (
    await client.query<ItemRow>(
      'SELECT * FROM billing_invoice_items WHERE invoice_id=$1 ORDER BY position,id',
      [id],
    )
  ).rows;
  const originalUnits = (
    await client.query<OldUnit>(
      `SELECT u.unit_id,u.serial_code,i.product_id,i.unit_price_paise,u.purchase_price_paise,
         u.sticker_price_paise,u.stock_type,u.invoice_item_id
         FROM billing_invoice_item_units u JOIN billing_invoice_items i ON i.id=u.invoice_item_id
        WHERE i.invoice_id=$1`,
      [id],
    )
  ).rows;

  const final = {
    subtotal: bill.subtotal_paise,
    discount: bill.discount_paise,
    tax: bill.tax_paise,
    total: bill.total_paise,
    shipping: (online ? undefined : b.shippingPaise) ?? bill.shipping_paise,
    coupon: (online ? undefined : b.couponDiscountPaise) ?? bill.coupon_discount_paise,
    method: bill.payment_method,
    breakdown: bill.payment_breakdown as Payment | null,
  };
  const lines: Line[] = [];
  const unitChoice = new Map<string, UnitRow>(); // chosen units by id
  const legacyKept: OldUnit[] = [];

  if (!online) {
    if (!b.items?.length)
      return stop(400, 'ITEMS_REQUIRED', 'A bill needs at least one product with a quantity.');
    if (
      role === 'seller' &&
      (b.couponDiscountPaise ?? bill.coupon_discount_paise) !== bill.coupon_discount_paise
    )
      return stop(403, 'FORBIDDEN', 'Only an admin can change the discount.');
    const productIds = [...new Set(b.items.flatMap((i) => (i.productId ? [i.productId] : [])))];
    const catalogueCount = b.items.filter((i) => i.productId).length;
    if (productIds.length !== catalogueCount)
      return stop(400, 'DUPLICATE_PRODUCT', 'Each catalogue product can appear on one row only.');
    const oldProductIds = originalItems.flatMap((i) =>
      i.product_id ? [i.product_id as string] : [],
    );
    const allProductIds = [...new Set([...productIds, ...oldProductIds])].sort();
    const products = new Map<string, Product>(
      (
        await client.query<Product>(
          `SELECT id,sku,name,price_paise,mrp_paise,serial_tracking FROM catalogue_products
            WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
          [allProductIds],
        )
      ).rows.map((p) => [p.id, p]),
    );
    if (productIds.some((pid) => !products.has(pid)))
      return stop(409, 'PRODUCT_UNAVAILABLE', 'A product on this bill was not found.');
    const oldByProduct = new Map<string, { qty: number; units: OldUnit[]; item: ItemRow }>();
    for (const item of originalItems) {
      if (!item.product_id) continue;
      const entry = oldByProduct.get(item.product_id) ?? { qty: 0, units: [], item };
      entry.qty += item.quantity;
      oldByProduct.set(item.product_id, entry);
    }
    for (const unit of originalUnits)
      if (unit.product_id) oldByProduct.get(unit.product_id)?.units.push(unit);

    for (const item of b.items) {
      const product = item.productId ? products.get(item.productId)! : null;
      const old = item.productId ? oldByProduct.get(item.productId) : undefined;
      let price: number;
      if (product) {
        price = item.unitPricePaise ?? old?.item.unit_price_paise ?? product.price_paise;
        if (role === 'seller' && price !== (old?.item.unit_price_paise ?? product.price_paise))
          return stop(403, 'FORBIDDEN', 'Only an admin can change a price.');
      } else {
        if (event) return stop(400, 'EVENT_SALE_INVALID', 'Event bills use catalogue items only.');
        const label = item.name?.trim() || item.sku?.trim();
        if (!label || item.unitPricePaise === undefined)
          return stop(
            400,
            'CUSTOM_ITEM_INVALID',
            'Give each item that is not in the catalogue a name (or SKU) and a price.',
          );
        price = item.unitPricePaise;
        if (
          role === 'seller' &&
          !originalItems.some(
            (o) =>
              !o.product_id &&
              o.name === (item.name?.trim() || item.sku!.trim()) &&
              o.unit_price_paise === price &&
              o.line_discount_paise === (item.lineDiscountPaise ?? 0),
          )
        )
          return stop(
            403,
            'FORBIDDEN',
            'Only an admin can add an item that is not in the catalogue.',
          );
      }
      const discount = item.lineDiscountPaise ?? 0;
      if (
        role === 'seller' &&
        product &&
        discount !==
          (originalItems.find((o) => o.product_id === item.productId)?.line_discount_paise ?? 0)
      )
        return stop(403, 'FORBIDDEN', 'Only an admin can change the discount.');
      if (discount > price * item.quantity)
        return stop(400, 'DISCOUNT_TOO_LARGE', 'A row discount cannot exceed its price.');
      const codes = (item.serialCodes ?? []).map((code) => code.trim().toUpperCase());
      const tracked = Boolean(product && (product.serial_tracking || old?.units.length));
      const keepLegacy = Boolean(
        tracked &&
        old &&
        old.qty > 0 &&
        old.units.length === 0 &&
        codes.length === 0 &&
        item.quantity === old.qty,
      );
      if (tracked && !keepLegacy && codes.length !== item.quantity)
        return stop(
          400,
          'SERIAL_QUANTITY_MISMATCH',
          `Pick ${item.quantity} numbered car${item.quantity === 1 ? '' : 's'} for ${product!.name} (${codes.length} chosen).`,
        );
      if (!tracked && codes.length)
        return stop(
          400,
          'SERIAL_NOT_TRACKED',
          `${product?.name ?? 'This item'} has no numbered cars.`,
        );
      lines.push({
        product,
        sku: product?.sku ?? (item.sku?.trim().toUpperCase() || 'CUSTOM'),
        name: product?.name ?? (item.name?.trim() || item.sku!.trim()),
        quantity: item.quantity,
        price,
        discount,
        hsn: item.hsn ?? '',
        customFields: cleanCustomFields(item.customFields),
        codes,
        tracked,
        keepLegacy,
      });
    }
    const allCodes = lines.flatMap((line) => line.codes);
    if (new Set(allCodes).size !== allCodes.length)
      return stop(400, 'SERIAL_DUPLICATE', 'Each numbered car can be on the bill once.');

    // Resolve the numbered cars, then lock the old and the chosen ones together.
    const candidates = allCodes.length
      ? (
          await client.query<{ id: string; serial_code: string; product_id: string }>(
            'SELECT id,serial_code,product_id FROM inventory_units WHERE upper(serial_code)=ANY($1::text[])',
            [allCodes],
          )
        ).rows
      : [];
    const bySerial = new Map(candidates.map((u) => [u.serial_code.toUpperCase(), u]));
    const oldBySerial = new Map(originalUnits.map((u) => [u.serial_code.toUpperCase(), u]));
    for (const line of lines)
      for (const code of line.codes) {
        const found = bySerial.get(code);
        if (found) {
          if (found.product_id !== line.product!.id)
            return stop(400, 'SERIAL_WRONG_MODEL', `${code} is not a ${line.product!.name}.`);
        } else if (oldBySerial.get(code)?.unit_id === null) {
          legacyKept.push(oldBySerial.get(code)!);
        } else return stop(409, 'SERIAL_UNAVAILABLE', `${code} is not a known numbered car.`);
      }
    const oldUnitIds = originalUnits.flatMap((u) => (u.unit_id ? [u.unit_id] : []));
    const lockIds = [...new Set([...candidates.map((u) => u.id), ...oldUnitIds])].sort();
    const locked = lockIds.length
      ? (
          await client.query<UnitRow>(
            `SELECT id,serial_code,product_id,state,sale_reference,purchase_price_paise,stock_type
               FROM inventory_units WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
            [lockIds],
          )
        ).rows
      : [];
    const oldIds = new Set(oldUnitIds);
    for (const unit of locked) {
      if (oldIds.has(unit.id)) {
        if (unit.state !== 'sold' || unit.sale_reference !== bill.invoice_number)
          return conflict('A car on this bill changed state elsewhere. Reopen the bill.');
      }
    }
    const chosenIds = new Set(candidates.map((u) => u.id));
    for (const unit of locked) {
      if (!chosenIds.has(unit.id)) continue;
      unitChoice.set(unit.id, unit);
      if (oldIds.has(unit.id)) continue;
      if (event) {
        if (closing) {
          if (
            unit.state !== 'available' ||
            !closing.returnedSerials?.[unit.product_id]?.includes(unit.serial_code)
          )
            return conflict(`${unit.serial_code} is not a verified returned car in shop stock.`);
        } else if (unit.state !== 'reserved' || unit.sale_reference !== event.id)
          return conflict(`${unit.serial_code} is not available at this event.`);
      } else if (unit.state !== 'available')
        return conflict(`${unit.serial_code} is ${unit.state}, so it cannot go on this bill.`);
    }

    // Totals.
    final.subtotal = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
    const lineDiscounts = lines.reduce((sum, line) => sum + line.discount, 0);
    final.discount = lineDiscounts + final.coupon;
    if (final.discount > final.subtotal)
      return stop(400, 'DISCOUNT_TOO_LARGE', 'The discount cannot be more than the items total.');
    final.tax = Math.floor(
      ((final.subtotal - final.discount) * (bill.settings_snapshot?.defaultTaxBps ?? 0)) / 10000,
    );
    final.total = final.subtotal - final.discount + final.tax + final.shipping;

    // Payments: nothing entered is fine, but amounts entered must add up to the grand total.
    const method = b.paymentMethod ?? bill.payment_method;
    final.method = method;
    final.breakdown =
      b.paymentMethod === undefined ? bill.payment_breakdown : (b.paymentBreakdown ?? null);
    if (event && !final.method) final.method = 'cash';
    const allowed = event
      ? ['cash', 'upi', 'card', 'split']
      : ['', 'cash', 'upi', 'card', 'bank_transfer', 'split', bill.payment_method];
    if (!allowed.includes(final.method))
      return stop(400, 'PAYMENT_INVALID', 'Choose a valid payment mode for this bill.');
    if (Boolean(final.breakdown) !== (final.method === 'split'))
      return stop(400, 'PAYMENT_INVALID', 'Choose a valid payment breakdown.');
    if (final.breakdown) {
      const paid = final.breakdown.cash + final.breakdown.upi + final.breakdown.card;
      if (paid !== final.total)
        return stop(
          400,
          'PAYMENT_MISMATCH',
          `Payments add up to ${inr(paid)} but the grand total is ${inr(final.total)} (${paid < final.total ? inr(final.total - paid) + ' short' : inr(paid - final.total) + ' over'}).`,
        );
    }
    if (final.total !== b.expectedTotalPaise)
      return stop(
        409,
        'TOTAL_CHANGED',
        'The bill total changed. Refresh the prices and review the payment.',
      );

    // Stock: compare what the bill held before with what it holds now, product by product.
    const newQty = new Map<string, number>();
    for (const line of lines)
      if (line.product)
        newQty.set(line.product.id, (newQty.get(line.product.id) ?? 0) + line.quantity);
    for (const pid of oldByProduct.keys()) if (!newQty.has(pid)) newQty.set(pid, 0);
    const newUnitIds = new Set(
      lines.flatMap(
        (line) => line.codes.map((code) => bySerial.get(code)?.id).filter(Boolean) as string[],
      ),
    );
    const addedUnits = [...newUnitIds].filter((uid) => !oldIds.has(uid));
    const removedUnits = [...oldIds].filter((uid) => !newUnitIds.has(uid));
    for (const [pid, qty] of newQty) {
      const delta = qty - (oldByProduct.get(pid)?.qty ?? 0);
      if (!delta) continue;
      const product = products.get(pid)!;
      if (event) {
        const updated = await client.query(
          'UPDATE billing_event_stock SET sold=sold+$3 WHERE event_id=$1 AND product_id=$2 AND sold+$3 BETWEEN 0 AND taken',
          [event.id, pid, delta],
        );
        if (!updated.rowCount)
          return conflict(`${product.name} does not have enough stock at this event.`);
      }
      if (!event || closing) {
        const updated = await client.query<{ available: number }>(
          'UPDATE catalogue_products SET available=available-$2,updated_at=now() WHERE id=$1 AND available-$2>=0 RETURNING available',
          [pid, delta],
        );
        if (!updated.rowCount) return conflict(`${product.name} does not have enough stock.`);
        await client.query(
          `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            randomUUID(),
            pid,
            -delta,
            updated.rows[0].available,
            'Invoice ' + bill.invoice_number + ' revised',
            b.revisionId + ':' + pid,
            userId,
          ],
        );
      }
      if (closing) {
        closing.countedStock[pid] = (closing.countedStock[pid] ?? 0) - delta;
        if (closing.countedStock[pid] < 0) return conflict('Returned stock changed.');
      }
    }
    if (addedUnits.length)
      await client.query(
        `UPDATE inventory_units SET state='sold',sold_at=now(),sale_reference=$2 WHERE id=ANY($1::uuid[])`,
        [addedUnits, invoiceNumber],
      );
    if (removedUnits.length)
      await client.query(
        `UPDATE inventory_units SET state=$2,sold_at=NULL,sale_reference=$3 WHERE id=ANY($1::uuid[])`,
        [
          removedUnits,
          event && !closing ? 'reserved' : 'available',
          event && !closing ? event.id : null,
        ],
      );
    if (closing) {
      const returned = closing.returnedSerials ?? (closing.returnedSerials = {});
      for (const uid of addedUnits) {
        const unit = unitChoice.get(uid)!;
        returned[unit.product_id] = (returned[unit.product_id] ?? []).filter(
          (code) => code !== unit.serial_code,
        );
      }
      for (const uid of removedUnits) {
        const unit = locked.find((u) => u.id === uid)!;
        returned[unit.product_id] = [...(returned[unit.product_id] ?? []), unit.serial_code];
      }
    }
  }

  await client.query(
    `INSERT INTO billing_invoice_revisions(id,invoice_id,revision,reason,previous_snapshot,settled_delta_paise,accounting_review,created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      b.revisionId,
      id,
      bill.revision + 1,
      b.reason?.trim() || 'Edited on the billing sheet',
      JSON.stringify({
        bill: {
          ...Object.fromEntries(
            Object.entries(bill).filter(([key]) => !['bill_date_text', 'is_today'].includes(key)),
          ),
          bill_date: bill.bill_date_text,
        },
        items: originalItems,
        units: originalUnits,
        closing: event?.closing ?? null,
      }),
      final.total - bill.total_paise,
      job?.status === 'sent',
      userId,
    ],
  );
  await client.query("SELECT set_config('tinykars.invoice_revision',$1,true)", [b.revisionId]);

  if (!online) {
    await client.query(
      'DELETE FROM billing_invoice_item_units WHERE invoice_item_id IN (SELECT id FROM billing_invoice_items WHERE invoice_id=$1)',
      [id],
    );
    await client.query('DELETE FROM billing_invoice_items WHERE invoice_id=$1', [id]);
    const oldUnitByUnit = new Map(originalUnits.map((u) => [u.unit_id ?? u.serial_code, u]));
    for (const [position, line] of lines.entries()) {
      const itemId = randomUUID();
      await client.query(
        `INSERT INTO billing_invoice_items(id,invoice_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise,hsn,line_discount_paise,position,custom_fields)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          itemId,
          id,
          line.product?.id ?? null,
          line.sku,
          line.name,
          line.quantity,
          line.price,
          line.price * line.quantity,
          line.hsn,
          line.discount,
          position,
          JSON.stringify(line.customFields),
        ],
      );
      if (line.keepLegacy) continue;
      for (const code of line.codes) {
        const legacy = legacyKept.find((u) => u.serial_code.toUpperCase() === code);
        const row = [...unitChoice.values()].find((u) => u.serial_code.toUpperCase() === code);
        const previous = legacy ?? (row ? oldUnitByUnit.get(row.id) : undefined);
        await client.query(
          `INSERT INTO billing_invoice_item_units(invoice_item_id,unit_id,serial_code,purchase_price_paise,sticker_price_paise,stock_type)
           VALUES($1,$2,$3,$4,$5,$6)`,
          [
            itemId,
            row?.id ?? null,
            row?.serial_code ?? legacy!.serial_code,
            previous ? previous.purchase_price_paise : (row?.purchase_price_paise ?? null),
            previous ? previous.sticker_price_paise : (line.product?.mrp_paise ?? null),
            previous?.stock_type ?? row?.stock_type ?? 'Regular',
          ],
        );
      }
    }
  }
  if (invoiceNumber !== bill.invoice_number)
    await client.query(
      `UPDATE inventory_units SET sale_reference=$1 WHERE state='sold' AND sale_reference=$2`,
      [invoiceNumber, bill.invoice_number],
    );

  const text = (value: string | undefined, current: string) => (value ?? current).trim();
  await client.query(
    `UPDATE billing_invoices SET invoice_number=$2,bill_date=COALESCE($3::date,bill_date),customer_name=$4,
       customer_phone=$5,customer_email=$6,customer_address=$7,note=$8,coupon_code=$9,coupon_discount_paise=$10,
       shipping_paise=$11,subtotal_paise=$12,discount_paise=$13,tax_paise=$14,total_paise=$15,
       payment_method=$16,payment_breakdown=$17,revision=revision+1 WHERE id=$1`,
    [
      id,
      invoiceNumber,
      b.billDate ?? null,
      text(b.customerName, bill.customer_name),
      text(b.customerPhone, bill.customer_phone),
      text(b.customerEmail, bill.customer_email),
      text(b.customerAddress, bill.customer_address),
      text(b.note, bill.note),
      text(b.couponCode, bill.coupon_code),
      online ? bill.coupon_discount_paise : final.coupon,
      final.shipping,
      final.subtotal,
      final.discount,
      final.tax,
      final.total,
      final.method,
      final.breakdown ? JSON.stringify(final.breakdown) : null,
    ],
  );
  if (closing) {
    const part = (
      method: string,
      breakdown: Payment | null | undefined,
      total: number,
      m: keyof Payment,
    ) => breakdown?.[m] ?? (method === m ? total : 0);
    const delta = (m: keyof Payment) =>
      part(final.method, final.breakdown, final.total, m) -
      part(bill.payment_method, bill.payment_breakdown, bill.total_paise, m);
    const cash = delta('cash'),
      upi = delta('upi'),
      card = delta('card');
    closing.cashSales += cash;
    closing.upiSales += upi;
    closing.cardSales = (closing.cardSales ?? 0) + card;
    closing.cashDifference -= cash;
    closing.upiDifference -= upi;
    closing.cardDifference = (closing.cardDifference ?? 0) - card;
    await client.query('UPDATE billing_events SET closing=$2 WHERE id=$1', [
      event!.id,
      JSON.stringify(closing),
    ]);
  }
  await client.query(
    "INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata) VALUES($1,$2,'invoice.revised',$3,$4,$5)",
    [
      randomUUID(),
      userId,
      id,
      requestId,
      JSON.stringify({
        revision: bill.revision + 1,
        settledDeltaPaise: final.total - bill.total_paise,
        renumbered: invoiceNumber !== bill.invoice_number,
        redated: b.billDate !== undefined && b.billDate !== bill.bill_date_text,
      }),
    ],
  );
  return { saved: true, revision: bill.revision + 1 };
}
