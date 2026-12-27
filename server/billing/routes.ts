import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import type { ServerConfig } from '../config.js';
import { PdfWriter, rupees } from '../pdf.js';

/** Request to issue an invoice (online order or counter/event sale). */
type IssueBody = {
  channel: 'online' | 'offline';
  orderId?: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  customerAddress?: string;
  paymentMethod?: 'cash' | 'upi' | 'card' | 'bank_transfer';
  payments?: {
    method: 'cash' | 'upi' | 'card' | 'bank_transfer';
    amountPaise: number;
    reference?: string;
  }[];
  draftId?: string;
  eventId?: string;
  note?: string;
  shippingPaise?: number;
  discountPaise?: number;
  items?: {
    productId?: string;
    name?: string;
    unitPricePaise?: number;
    quantity: number;
    hsn?: string;
    unitCodes?: string[];
    /** A discount in rupees on this row of the bill (admins only). */
    discountPaise?: number;
    /** Sell `quantity` single cars out of the set whose SKU is the one code, at unitPricePaise. */
    pieceSale?: boolean;
  }[];
  /** A shop coupon code, checked and priced here. */
  couponCode?: string;
  idempotencyKey: string;
};

/** Shared request schema for the items and tenders of a bill. */
const issueProperties = {
  payments: {
    type: 'array',
    minItems: 1,
    maxItems: 4,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['method', 'amountPaise'],
      properties: {
        method: { type: 'string', enum: ['cash', 'upi', 'card', 'bank_transfer'] },
        amountPaise: { type: 'integer', minimum: 1, maximum: 100000000 },
        reference: { type: 'string', maxLength: 100 },
      },
    },
  },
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
        name: { type: 'string', minLength: 2, maxLength: 200 },
        unitPricePaise: { type: 'integer', minimum: 0, maximum: 10000000 },
        quantity: { type: 'integer', minimum: 1, maximum: 100 },
        hsn: { type: 'string', pattern: '^$|^[0-9]{4,8}$' },
        // The exact units scanned at the counter, for serial-tracked models.
        unitCodes: {
          type: 'array',
          maxItems: 100,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 80 },
        },
        discountPaise: { type: 'integer', minimum: 0, maximum: 10000000 },
        pieceSale: { type: 'boolean' },
      },
    },
  },
} as const;

/** Checks a bill before any stock is touched; returns the problem, or null when it is fine. */
function checkBill(b: IssueBody, role: string) {
  const catalogueItems = (b.items || []).filter((item) => item.productId);
  const customItems = (b.items || []).filter((item) => !item.productId);
  // Sellers bill catalogue stock only; discounts and free-text items need an admin. A shop
  // coupon is a discount the shop already agreed to, so anyone may apply it.
  const managerOnly =
    customItems.length > 0 ||
    (b.discountPaise ?? 0) > 0 ||
    catalogueItems.some((item) => (item.discountPaise ?? 0) > 0);
  if (b.channel === 'offline' && managerOnly && role === 'seller')
    return {
      status: 403,
      code: 'FORBIDDEN',
      message: 'Only an admin can add a discount or an item that is not in the catalogue.',
    };
  if (customItems.some((item) => !item.name?.trim() || item.unitPricePaise === undefined))
    return {
      status: 400,
      code: 'CUSTOM_ITEM_INVALID',
      message: 'Give each custom item a name and price.',
    };
  if (
    catalogueItems.some(
      (item) =>
        item.pieceSale && (item.unitCodes?.length !== 1 || item.unitPricePaise === undefined),
    )
  )
    return {
      status: 400,
      code: 'PIECE_SALE_INVALID',
      message: 'To sell single cars from a set, scan the set and give the price of one car.',
    };
  // Each SKU appears once; a model without SKUs appears on one row.
  const codes = catalogueItems.flatMap((item) => item.unitCodes ?? []).map((c) => c.toUpperCase());
  const plain = catalogueItems.filter((item) => !item.unitCodes?.length).map((i) => i.productId);
  if (
    b.channel === 'offline' &&
    (!b.customerName ||
      !b.items?.length ||
      new Set(codes).size !== codes.length ||
      new Set(plain).size !== plain.length)
  )
    return {
      status: 400,
      code: 'OFFLINE_DETAILS_REQUIRED',
      message: 'Add the customer, and each SKU or model once.',
    };
  return null;
}

/**
 * Who may change an issued counter bill (client decision, December 2026): the super admin any
 * bill of any date; an admin any bill issued today; a seller only their own bills issued today.
 * "Today" is the shop's India calendar day.
 */
export function editRule(
  row: { channel: string; created_by: string; issued_today: boolean; closed: boolean },
  user: { id: string; role: string },
) {
  if (row.channel !== 'offline')
    return {
      status: 409,
      code: 'ONLINE_INVOICE',
      message: 'Online invoices are changed through refunds.',
    };
  if (row.closed)
    return {
      status: 409,
      code: 'INVOICE_CLOSED',
      message: 'This bill was already cancelled or replaced.',
    };
  if (user.role === 'super_admin') return null;
  if (user.role === 'admin')
    return row.issued_today
      ? null
      : {
          status: 403,
          code: 'EDIT_WINDOW_CLOSED',
          message:
            'Admins can change bills issued today. Ask the super admin to change older bills.',
        };
  if (user.role === 'seller' && row.created_by === user.id)
    return row.issued_today
      ? null
      : {
          status: 403,
          code: 'EDIT_WINDOW_CLOSED',
          message: 'You can change your own bills on the day they were issued. Ask an admin.',
        };
  // Sellers cannot see other sellers' bills, so the answer matches the invoice view: not found.
  return { status: 404, code: 'INVOICE_NOT_FOUND', message: 'Invoice not found.' };
}
const editRowSql = `SELECT i.id,i.invoice_number,i.channel,i.created_by,i.total_paise,i.event_id,
    (i.created_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date AS issued_today,
    (EXISTS (SELECT 1 FROM billing_invoice_corrections c WHERE c.invoice_id=i.id AND c.kind='void_notice')
      OR EXISTS (SELECT 1 FROM billing_invoices r WHERE r.replaces_invoice_id=i.id)) AS closed
   FROM billing_invoices i WHERE i.id=$1`;
type EditRow = {
  id: string;
  invoice_number: string;
  channel: string;
  created_by: string;
  total_paise: number;
  event_id: string | null;
  issued_today: boolean;
  closed: boolean;
};

type SettingsRow = {
  id: string;
  legal_name: string;
  gstin: string | null;
  invoice_prefix: string;
  default_tax_bps: number;
  active: boolean;
  created_at: Date;
  activated_at: Date | null;
};

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

function connectorAllowed(authorization: string | undefined, secret: string | undefined) {
  if (!secret || !authorization?.startsWith('Bearer ')) return false;
  const received = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function exposeSettings(row: SettingsRow) {
  return {
    id: row.id,
    legalName: row.legal_name,
    gstin: row.gstin,
    invoicePrefix: row.invoice_prefix,
    defaultTaxBps: row.default_tax_bps,
    active: row.active,
    createdAt: row.created_at,
    activatedAt: row.activated_at,
  };
}

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;

async function invoiceDetail(pool: Pool | PoolClient, id: string) {
  const invoice = await pool.query<Record<string, unknown>>(
    'SELECT * FROM billing_invoices WHERE id=$1',
    [id],
  );
  if (!invoice.rowCount) return null;
  const items = await pool.query<Record<string, unknown>>(
    `SELECT i.product_id,i.sku,i.name,i.hsn,i.quantity,i.unit_price_paise,i.line_total_paise,
       i.discount_paise,
       COALESCE((SELECT json_agg(u.serial_code ORDER BY u.serial_code)
         FROM billing_invoice_item_units u WHERE u.invoice_item_id=i.id),'[]'::json) AS serial_codes,
       (SELECT max(u.pieces) FROM billing_invoice_item_units u WHERE u.invoice_item_id=i.id) AS set_pieces
       FROM billing_invoice_items i WHERE i.invoice_id=$1 ORDER BY i.position,i.id`,
    [id],
  );
  const corrections = await pool.query<Record<string, unknown>>(
    `SELECT id,correction_number,kind,reason,amount_paise,created_by,created_at
       FROM billing_invoice_corrections WHERE invoice_id=$1 ORDER BY created_at,id`,
    [id],
  );
  const links = await pool.query<Record<string, unknown>>(
    `SELECT (SELECT jsonb_build_object('id',r.id,'number',r.invoice_number) FROM billing_invoices r
              WHERE r.replaces_invoice_id=$1) AS replaced_by,
            (SELECT jsonb_build_object('id',o.id,'number',o.invoice_number) FROM billing_invoices o
              WHERE o.id=(SELECT replaces_invoice_id FROM billing_invoices WHERE id=$1)) AS replaces,
            EXISTS (SELECT 1 FROM billing_invoice_corrections c WHERE c.invoice_id=$1 AND c.kind='void_notice') AS cancelled`,
    [id],
  );
  const payments = await pool.query<Record<string, unknown>>(
    `SELECT method,amount_paise,reference FROM billing_invoice_payments
      WHERE invoice_id=$1 ORDER BY position`,
    [id],
  );
  return {
    ...invoice.rows[0],
    items: items.rows,
    corrections: corrections.rows,
    payments: payments.rows,
    ...links.rows[0],
  };
}

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

export function invoiceHtml(invoice: Record<string, unknown>) {
  const settings = invoice.settings_snapshot as Record<string, unknown>;
  const items = invoice.items as Record<string, unknown>[];
  const rows = items
    .map(
      (item) => `<tr><td>${escapeHtml(item.name)}<small>${escapeHtml(item.sku)}</small></td>
        <td>${escapeHtml(item.hsn || '—')}</td><td>${escapeHtml(item.quantity)}</td>
        <td>₹${(Number(item.unit_price_paise) / 100).toFixed(2)}</td>
        <td>${Number(item.discount_paise) ? `−₹${(Number(item.discount_paise) / 100).toFixed(2)}` : '—'}</td>
        <td>₹${((Number(item.line_total_paise) - Number(item.discount_paise || 0)) / 100).toFixed(2)}</td></tr>`,
    )
    .join('');
  const money = (value: unknown) => `₹${(Number(value) / 100).toFixed(2)}`;
  const paymentWords: Record<string, string> = {
    cash: 'Cash',
    upi: 'UPI',
    card: 'Card',
    bank_transfer: 'Bank transfer',
    online: 'Paid online',
    test: 'Local test payment',
  };
  const tenders =
    (invoice.payments as { method: string; amount_paise: number }[] | undefined) ?? [];
  const payment =
    tenders.length > 1
      ? tenders
          .map(
            (tender) =>
              `${paymentWords[tender.method] || tender.method} ${money(tender.amount_paise)}`,
          )
          .join(' + ')
      : paymentWords[String(invoice.payment_method)] || invoice.payment_method;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(invoice.invoice_number)}</title>
<style>@page{size:A4;margin:14mm}body{font:13px Arial,sans-serif;color:#18212d;margin:0}header{display:flex;justify-content:space-between;border-bottom:2px solid;padding-bottom:16px}h1,h2,p{margin:4px 0}.customer{padding:20px 0}table{width:100%;border-collapse:collapse}th,td{padding:9px;border:1px solid #dbe0e6;text-align:left}th{background:#f2f4f7}small{display:block;color:#526072}.totals{width:320px;margin:20px 0 0 auto}.totals p{display:flex;justify-content:space-between}.grand{border-top:2px solid;padding-top:8px;font-size:17px}footer{text-align:center;margin-top:30px}@media print{button{display:none}}</style></head><body>
<header><div><h1>${escapeHtml(settings.legalName)}</h1><p>${settings.gstin ? `GSTIN: ${escapeHtml(settings.gstin)}` : 'GST not registered'}</p></div>
<div><h2>${settings.gstin ? 'TAX INVOICE' : 'INVOICE'}</h2><b>${escapeHtml(invoice.invoice_number)}</b><p>${escapeHtml(invoice.created_at)}</p><p>${invoice.channel === 'online' ? 'Online order' : 'Counter sale'}</p></div></header>
<section class="customer"><small>BILL TO</small><h2>${escapeHtml(invoice.customer_name)}</h2><p>${escapeHtml(invoice.customer_address)}</p><p>${escapeHtml([invoice.customer_phone, invoice.customer_email].filter(Boolean).join(' · '))}</p></section>
<table><thead><tr><th>Item / SKU</th><th>HSN</th><th>Qty</th><th>Price</th><th>Disc</th><th>Net price</th></tr></thead><tbody>${rows}</tbody></table>
<section class="totals"><p><span>Subtotal</span><b>${money(invoice.subtotal_paise)}</b></p><p><span>Discount</span><b>−${money(invoice.discount_paise)}</b></p><p><span>Shipping</span><b>${money(invoice.shipping_paise)}</b></p><p><span>Tax</span><b>${money(invoice.tax_paise)}</b></p><p class="grand"><span>Total</span><b>${money(invoice.total_paise)}</b></p><p><span>Payment</span><b>${escapeHtml(payment)}</b></p></section>
<p>${escapeHtml(invoice.note)}</p><footer>Thank you for collecting with Tiny Kars.<br><small>Issued invoices are immutable.</small></footer></body></html>`;
}

/**
 * What a shop coupon takes off a bill of `amountPaise`: checked against its dates, minimum and
 * single use like on the website. `lock` holds the coupon until the bill is saved, so a
 * use-once coupon cannot go on two bills at the same moment.
 */
export async function priceCoupon(
  db: Pick<PoolClient, 'query'>,
  rawCode: string,
  amountPaise: number,
  customerPhone: string,
  lock: boolean,
) {
  const fail = (code: string, message: string) =>
    Object.assign(new Error(message), { httpStatus: 400, publicCode: code });
  const voucher = await db.query<{
    id: string;
    code: string;
    kind: 'fixed' | 'percent';
    value: number;
    max_discount_paise: number | null;
    minimum_subtotal_paise: number;
    use_scope: 'global_once' | 'once_per_customer';
  }>(
    `SELECT id,code,kind,value,max_discount_paise,minimum_subtotal_paise,use_scope
       FROM commerce_vouchers
      WHERE code=$1 AND active AND now()>=starts_at AND now()<expires_at ${lock ? 'FOR UPDATE' : ''}`,
    [rawCode.trim().toUpperCase()],
  );
  const v = voucher.rows[0];
  if (!v) throw fail('COUPON_INVALID', 'This coupon is not valid or has expired.');
  if (amountPaise < v.minimum_subtotal_paise)
    throw fail(
      'COUPON_MINIMUM',
      `This coupon needs a bill of at least ₹${(v.minimum_subtotal_paise / 100).toFixed(2)}.`,
    );
  const used = await db.query<{ used: boolean }>(
    v.use_scope === 'global_once'
      ? `SELECT EXISTS(SELECT 1 FROM commerce_voucher_redemptions WHERE voucher_id=$1)
           OR EXISTS(SELECT 1 FROM billing_coupon_uses WHERE voucher_id=$1) AS used`
      : `SELECT $2::text<>'' AND EXISTS(SELECT 1 FROM billing_coupon_uses
           WHERE voucher_id=$1 AND customer_phone=$2) AS used`,
    v.use_scope === 'global_once' ? [v.id] : [v.id, customerPhone],
  );
  if (used.rows[0].used) throw fail('COUPON_USED', 'This coupon has already been used.');
  const raw = v.kind === 'fixed' ? v.value : Math.floor((amountPaise * v.value) / 10000);
  const discountPaise = Math.min(amountPaise, raw, v.max_discount_paise ?? Number.MAX_SAFE_INTEGER);
  return discountPaise > 0 ? { id: v.id, code: v.code, discountPaise } : null;
}

/** The bill as a PDF to download or send: the same rows and totals as the printed bill. */
export async function invoicePdf(invoice: Record<string, unknown>) {
  const settings = invoice.settings_snapshot as Record<string, unknown>;
  const items = invoice.items as Record<string, unknown>[];
  const tenders =
    (invoice.payments as { method: string; amount_paise: number }[] | undefined) ?? [];
  const words: Record<string, string> = {
    cash: 'Cash',
    upi: 'UPI',
    card: 'Card',
    bank_transfer: 'Bank transfer',
    online: 'Paid online',
    test: 'Test payment',
  };
  const pdf = await PdfWriter.create(
    String(invoice.invoice_number),
    `${settings.legalName} · ${invoice.invoice_number}`,
  );
  pdf.heading(String(settings.legalName ?? 'Tiny Kars'), 18);
  pdf.text(settings.gstin ? `GSTIN: ${settings.gstin}` : 'GST not registered');
  pdf.text(`${settings.gstin ? 'TAX INVOICE' : 'INVOICE'}  ${invoice.invoice_number}`, {
    bold: true,
    size: 12,
  });
  pdf.text(
    new Date(String(invoice.created_at)).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
    { gap: 10 },
  );
  pdf.text('BILL TO', { size: 8 });
  pdf.text(String(invoice.customer_name), { bold: true, size: 11 });
  const contact = [invoice.customer_phone, invoice.customer_email].filter(Boolean).join(' · ');
  if (invoice.customer_address) pdf.text(String(invoice.customer_address));
  if (contact) pdf.text(contact);
  pdf.space(8);
  pdf.table(
    [
      { title: 'Sl no', width: 34 },
      { title: 'SKU', width: 60 },
      { title: 'Product name', width: 190 },
      { title: 'Qty', width: 32, align: 'right' },
      { title: 'Price', width: 70, align: 'right' },
      { title: 'Disc', width: 60, align: 'right' },
      { title: 'Net price', width: 74, align: 'right' },
    ],
    items.map((item, index) => [
      String(index + 1),
      item.sku && item.sku !== 'CUSTOM' ? String(item.sku) : '-',
      String(item.name),
      String(item.quantity),
      rupees(Number(item.unit_price_paise)),
      Number(item.discount_paise) ? `-${rupees(Number(item.discount_paise))}` : '-',
      rupees(Number(item.line_total_paise) - Number(item.discount_paise || 0)),
    ]),
  );
  pdf.space(8);
  pdf.pairs(
    [
      ['Total', rupees(Number(invoice.subtotal_paise))],
      ...(Number(invoice.discount_paise)
        ? ([
            [
              invoice.coupon_code ? `Discount (incl. coupon ${invoice.coupon_code})` : 'Discount',
              `-${rupees(Number(invoice.discount_paise))}`,
            ],
          ] as [string, string][])
        : []),
      ...(Number(invoice.shipping_paise)
        ? ([['Shipping', rupees(Number(invoice.shipping_paise))]] as [string, string][])
        : []),
      ...(Number(invoice.tax_paise)
        ? ([['GST', rupees(Number(invoice.tax_paise))]] as [string, string][])
        : []),
      ['Grand total', rupees(Number(invoice.total_paise))],
    ],
    { boldLast: true },
  );
  pdf.space(6);
  pdf.text(
    `Paid by ${
      tenders.length
        ? tenders
            .map(
              (tender) => `${words[tender.method] ?? tender.method} ${rupees(tender.amount_paise)}`,
            )
            .join(' + ')
        : (words[String(invoice.payment_method)] ?? String(invoice.payment_method))
    }`,
  );
  if (invoice.note) pdf.text(String(invoice.note), { gap: 8 });
  pdf.text('Thank you for collecting with Tiny Kars.', { size: 9 });
  return pdf.save();
}

async function sellerOwnsInvoice(pool: Pool, invoiceId: string, sellerId: string) {
  const result = await pool.query(
    `SELECT 1 FROM billing_invoices
      WHERE id=$1 AND channel='offline' AND created_by=$2`,
    [invoiceId, sellerId],
  );
  return Boolean(result.rowCount);
}

function tallyPayload(invoice: Record<string, unknown>, exportReference: string) {
  const settings = invoice.settings_snapshot as Record<string, unknown>;
  return {
    format: 'tiny-kars-tally-v1',
    exportReference,
    sale: {
      invoiceNumber: invoice.invoice_number,
      issuedAt: invoice.created_at,
      channel: invoice.channel,
      paymentMethod: invoice.payment_method,
      payments: invoice.payments ?? [],
    },
    business: { legalName: settings.legalName, gstin: settings.gstin || null },
    customer: {
      name: invoice.customer_name,
      email: invoice.customer_email,
      phone: invoice.customer_phone,
      address: invoice.customer_address,
    },
    amounts: {
      subtotalPaise: invoice.subtotal_paise,
      discountPaise: invoice.discount_paise,
      shippingPaise: invoice.shipping_paise,
      taxPaise: invoice.tax_paise,
      totalPaise: invoice.total_paise,
      taxRateBps: settings.defaultTaxBps,
    },
    items: invoice.items,
  };
}

export async function registerBillingRoutes(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
  config: ServerConfig,
) {
  app.get(
    '/api/admin/billing-settings',
    { schema: { tags: ['Billing settings'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['super_admin']))) return reply;
      const result = await pool.query<SettingsRow>(
        'SELECT * FROM billing_settings ORDER BY created_at DESC,id DESC LIMIT 100',
      );
      return { items: result.rows.map(exposeSettings) };
    },
  );

  app.post<{
    Body: {
      legalName: string;
      gstin?: string | null;
      invoicePrefix: string;
      defaultTaxBps: number;
    };
  }>(
    '/api/admin/billing-settings',
    {
      schema: {
        tags: ['Billing settings'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['legalName', 'invoicePrefix', 'defaultTaxBps'],
          properties: {
            legalName: { type: 'string', minLength: 2, maxLength: 200 },
            gstin: {
              anyOf: [{ type: 'string', pattern: '^[0-9A-Za-z]{15}$' }, { type: 'null' }],
            },
            invoicePrefix: { type: 'string', pattern: '^[A-Za-z0-9-]{2,12}$' },
            defaultTaxBps: { type: 'integer', minimum: 0, maximum: 10000 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      const result = await pool.query<SettingsRow>(
        `INSERT INTO billing_settings
          (id,legal_name,gstin,invoice_prefix,default_tax_bps,created_by)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
        [
          randomUUID(),
          b.legalName.trim(),
          b.gstin?.toUpperCase() || null,
          b.invoicePrefix.toUpperCase(),
          b.defaultTaxBps,
          session.user.id,
        ],
      );
      return reply.code(201).send({ settings: exposeSettings(result.rows[0]) });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/billing-settings/:id/activate',
    { schema: { tags: ['Billing settings'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(98511435)');
        const found = await client.query('SELECT 1 FROM billing_settings WHERE id=$1', [
          request.params.id,
        ]);
        if (!found.rowCount) {
          await client.query('ROLLBACK');
          return fail(reply, 404, 'SETTINGS_NOT_FOUND', 'Billing settings not found.');
        }
        await client.query('UPDATE billing_settings SET active=false WHERE active=true');
        const result = await client.query<SettingsRow>(
          'UPDATE billing_settings SET active=true,activated_at=now() WHERE id=$1 RETURNING *',
          [request.params.id],
        );
        await client.query('COMMIT');
        return { settings: exposeSettings(result.rows[0]) };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  );

  // Read-only view of the active rules so the billing desk can preview tax before issuing.
  app.get(
    '/api/billing/settings/active',
    { schema: { tags: ['Billing'] } },
    async (request, reply) => {
      if (
        !(await requireIdentityRole(pool, request, reply, auth, ['seller', 'admin', 'super_admin']))
      )
        return reply;
      const result = await pool.query<SettingsRow>(
        'SELECT * FROM billing_settings WHERE active=true',
      );
      return reply
        .header('Cache-Control', 'no-store')
        .send({ settings: result.rowCount ? exposeSettings(result.rows[0]) : null });
    },
  );

  app.get<{ Querystring: { q: string } }>(
    '/api/billing/products',
    {
      schema: {
        tags: ['Billing'],
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['q'],
          properties: { q: { type: 'string', minLength: 1, maxLength: 100 } },
        },
      },
    },
    async (request, reply) => {
      if (
        !(await requireIdentityRole(pool, request, reply, auth, ['seller', 'admin', 'super_admin']))
      )
        return reply;
      const query = request.query.q.trim();
      const contains = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
      const result = await pool.query(
        `SELECT id,sku,code,name,brand,series,price_paise,available,serial_tracking,
            (SELECT url FROM catalogue_product_images i WHERE i.product_id=p.id ORDER BY slot LIMIT 1) AS image
           FROM catalogue_products p
          WHERE published_at IS NOT NULL
            AND (sku ILIKE $1 ESCAPE '\\' OR name ILIKE $2 ESCAPE '\\' OR code=upper($3))
          ORDER BY CASE WHEN upper(sku)=upper($3) OR code=upper($3) THEN 0 ELSE 1 END,name,id LIMIT 12`,
        [contains, contains, query],
      );
      return reply.header('Cache-Control', 'private, no-store').send({
        items: result.rows.map((row) => ({
          id: row.id,
          sku: row.sku,
          code: row.code,
          barcode: row.code,
          image: row.image ?? null,
          name: row.name,
          brand: row.brand,
          series: row.series,
          pricePaise: row.price_paise,
          available: row.available,
          serialTracking: row.serial_tracking,
        })),
      });
    },
  );

  app.get('/api/billing/invoices', { schema: { tags: ['Billing'] } }, async (request, reply) => {
    const session = await requireIdentityRole(pool, request, reply, auth, [
      'seller',
      'admin',
      'super_admin',
    ]);
    if (!session) return reply;
    const sellerFilter =
      session.user.role === 'seller' ? "WHERE created_by=$1 AND channel='offline'" : '';
    const values = session.user.role === 'seller' ? [session.user.id] : [];
    const result = await pool.query(
      `SELECT id,invoice_number,order_id,channel,customer_name,subtotal_paise,shipping_paise,
        discount_paise,tax_paise,total_paise,created_at,replaces_invoice_id,
        EXISTS (SELECT 1 FROM billing_invoice_corrections c WHERE c.invoice_id=billing_invoices.id
          AND c.kind='void_notice') AS cancelled,
        EXISTS (SELECT 1 FROM billing_invoices r WHERE r.replaces_invoice_id=billing_invoices.id) AS replaced
       FROM billing_invoices ${sellerFilter} ORDER BY created_at DESC,id DESC LIMIT 200`,
      values,
    );
    return reply.header('Cache-Control', 'no-store').send({ items: result.rows });
  });

  /** Shows what a coupon takes off before the bill is made; nothing is used up here. */
  app.get<{ Params: { code: string }; Querystring: { amountPaise: number; phone?: string } }>(
    '/api/billing/coupons/:code',
    {
      schema: {
        tags: ['Billing'],
        params: {
          type: 'object',
          required: ['code'],
          properties: {
            code: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[A-Za-z0-9-]+$' },
          },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['amountPaise'],
          properties: {
            amountPaise: { type: 'integer', minimum: 0, maximum: 1000000000 },
            phone: { type: 'string', maxLength: 30 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      try {
        const coupon = await priceCoupon(
          pool,
          request.params.code,
          request.query.amountPaise,
          request.query.phone?.trim() ?? '',
          false,
        );
        return reply.header('Cache-Control', 'no-store').send({
          code: coupon?.code ?? request.params.code.toUpperCase(),
          discountPaise: coupon?.discountPaise ?? 0,
        });
      } catch (error) {
        const failure = error as { httpStatus?: number; publicCode?: string; message: string };
        if (!failure.publicCode) throw error;
        return reply.code(failure.httpStatus ?? 400).send({
          error: { code: failure.publicCode, message: failure.message },
          requestId: request.id,
        });
      }
    },
  );

  app.get(
    '/api/billing/eligible-orders',
    { schema: { tags: ['Billing'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
        return reply;
      const result = await pool.query(
        `SELECT o.id,o.total_paise,o.status,o.created_at,u.name AS customer_name,u.email
           FROM commerce_orders o JOIN identity_users u ON u.id=o.customer_id
          WHERE o.channel='online' AND o.status IN ('paid','processing','shipped','out_for_delivery','delivered','refunded')
            AND NOT EXISTS (SELECT 1 FROM billing_invoices i WHERE i.order_id=o.id)
          ORDER BY o.created_at DESC,o.id DESC LIMIT 200`,
      );
      return reply.header('Cache-Control', 'no-store').send({ items: result.rows });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/billing/invoices/:id',
    { schema: { tags: ['Billing'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      if (
        session.user.role === 'seller' &&
        !(await sellerOwnsInvoice(pool, request.params.id, session.user.id))
      )
        return fail(reply, 404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      const invoice = await invoiceDetail(pool, request.params.id);
      if (!invoice) return fail(reply, 404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      // Tells the screen whether this person may edit or cancel this bill right now, and why not.
      const row = await pool.query<EditRow>(editRowSql, [request.params.id]);
      const blocked = editRule(row.rows[0], session.user);
      return reply
        .header('Cache-Control', 'no-store')
        .send({ invoice, canEdit: !blocked, editBlockedReason: blocked?.message ?? null });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/billing/invoices/:id/pdf',
    { schema: { tags: ['Billing'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      if (
        session.user.role === 'seller' &&
        !(await sellerOwnsInvoice(pool, request.params.id, session.user.id))
      )
        return fail(reply, 404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      const invoice = await invoiceDetail(pool, request.params.id);
      if (!invoice) return fail(reply, 404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      const filename = String((invoice as Record<string, unknown>).invoice_number).replace(
        /[^A-Za-z0-9-]/g,
        '_',
      );
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `attachment; filename="${filename}.pdf"`)
        .send(await invoicePdf(invoice as Record<string, unknown>));
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/billing/invoices/:id/download',
    { schema: { tags: ['Billing'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      if (
        session.user.role === 'seller' &&
        !(await sellerOwnsInvoice(pool, request.params.id, session.user.id))
      )
        return fail(reply, 404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      const invoice = await invoiceDetail(pool, request.params.id);
      if (!invoice) return fail(reply, 404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      const filename = String((invoice as Record<string, unknown>).invoice_number).replace(
        /[^A-Za-z0-9-]/g,
        '_',
      );
      return reply
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `attachment; filename="${filename}.html"`)
        .type('text/html; charset=utf-8')
        .send(invoiceHtml(invoice));
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      kind: 'note' | 'credit_note' | 'void_notice';
      reason: string;
      amountPaise?: number;
      idempotencyKey: string;
    };
  }>(
    '/api/admin/billing/invoices/:id/corrections',
    {
      schema: {
        tags: ['Billing settings'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'reason', 'idempotencyKey'],
          properties: {
            kind: { type: 'string', enum: ['note', 'credit_note', 'void_notice'] },
            reason: { type: 'string', minLength: 3, maxLength: 1000 },
            amountPaise: { type: 'integer', minimum: 0, maximum: 100000000 },
            idempotencyKey: { type: 'string', format: 'uuid' },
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
      const repeated = await pool.query<{ invoice_id: string } & Record<string, unknown>>(
        'SELECT * FROM billing_invoice_corrections WHERE idempotency_key=$1',
        [request.body.idempotencyKey],
      );
      if (repeated.rowCount) {
        if (repeated.rows[0].invoice_id !== request.params.id)
          return fail(
            reply,
            409,
            'CORRECTION_KEY_USED',
            'This correction submission key has already been used.',
          );
        return reply.send({ correction: repeated.rows[0] });
      }
      const invoice = await pool.query<{ invoice_number: string }>(
        'SELECT invoice_number FROM billing_invoices WHERE id=$1',
        [request.params.id],
      );
      if (!invoice.rowCount) return fail(reply, 404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Lock the invoice so two corrections cannot both use up the same remaining amount. The
        // totals are read by a second statement: under READ COMMITTED a statement that waited
        // for the lock still sees its earlier snapshot, which would miss the other correction.
        await client.query('SELECT 1 FROM billing_invoices WHERE id=$1 FOR UPDATE', [
          request.params.id,
        ]);
        const totals = await client.query<{
          total_paise: number;
          credited: number;
          voided: boolean;
        }>(
          `SELECT i.total_paise,
             COALESCE((SELECT sum(amount_paise) FROM billing_invoice_corrections
               WHERE invoice_id=i.id AND kind IN ('credit_note','void_notice')),0)::integer AS credited,
             EXISTS (SELECT 1 FROM billing_invoice_corrections
               WHERE invoice_id=i.id AND kind='void_notice') AS voided
            FROM billing_invoices i WHERE i.id=$1`,
          [request.params.id],
        );
        const { total_paise: total, credited, voided } = totals.rows[0];
        const amount = request.body.amountPaise ?? 0;
        if (voided && request.body.kind !== 'note')
          throw Object.assign(new Error('This bill is already void.'), {
            httpStatus: 409,
            publicCode: 'INVOICE_VOID',
          });
        if (request.body.kind !== 'note' && amount > total - credited)
          throw Object.assign(
            new Error(
              `The amount can be at most ₹${((total - credited) / 100).toFixed(2)}, what is left on this bill.`,
            ),
            { httpStatus: 400, publicCode: 'CORRECTION_TOO_LARGE' },
          );
        const number = await client.query<{ value: string }>(
          `SELECT $1 || '-C' || lpad(nextval('billing_correction_number_seq')::text,4,'0') AS value`,
          [invoice.rows[0].invoice_number],
        );
        const result = await client.query(
          `INSERT INTO billing_invoice_corrections
            (id,idempotency_key,invoice_id,correction_number,kind,reason,amount_paise,created_by)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [
            randomUUID(),
            request.body.idempotencyKey,
            request.params.id,
            number.rows[0].value,
            request.body.kind,
            request.body.reason.trim(),
            request.body.amountPaise ?? 0,
            session.user.id,
          ],
        );
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'invoice.correction_recorded',$3,$4,$5)`,
          [
            randomUUID(),
            session.user.id,
            request.params.id,
            request.id,
            JSON.stringify({
              correctionNumber: number.rows[0].value,
              kind: request.body.kind,
              amountPaise: request.body.amountPaise ?? 0,
            }),
          ],
        );
        await client.query('COMMIT');
        return reply.code(201).send({ correction: result.rows[0] });
      } catch (error) {
        await client.query('ROLLBACK');
        if ((error as { code?: string }).code === '23505') {
          const prior = await pool.query(
            'SELECT * FROM billing_invoice_corrections WHERE idempotency_key=$1',
            [request.body.idempotencyKey],
          );
          if (prior.rowCount) return reply.send({ correction: prior.rows[0] });
        }
        const known = error as Error & { httpStatus?: number; publicCode?: string };
        if (known.httpStatus)
          return fail(
            reply,
            known.httpStatus,
            known.publicCode || 'CORRECTION_FAILED',
            known.message,
          );
        throw error;
      } finally {
        client.release();
      }
    },
  );

  type IssueSession = NonNullable<Awaited<ReturnType<typeof requireIdentityRole>>>;
  /**
   * Issues one invoice inside the caller's transaction and returns its id. Used for new bills
   * and for the replacement issued when a bill is edited.
   */
  async function issueInTransaction(
    client: PoolClient,
    b: IssueBody,
    session: IssueSession,
    requestId: string,
    edit?: { replacesInvoiceId: string; reason: string },
  ): Promise<string> {
    const catalogueItems = (b.items || []).filter((item) => item.productId);
    const customItems = (b.items || []).filter((item) => !item.productId);
    const settings = await client.query<SettingsRow>(
      'SELECT * FROM billing_settings WHERE active=true FOR SHARE',
    );
    if (!settings.rowCount)
      throw Object.assign(new Error('Billing settings are not active.'), {
        httpStatus: 503,
        publicCode: 'BILLING_NOT_CONFIGURED',
      });
    const rule = settings.rows[0];
    const number = await client.query<{ value: string }>(
      `SELECT $1 || '-' || EXTRACT(YEAR FROM now())::integer || '-' ||
        lpad(nextval('billing_invoice_number_seq')::text,6,'0') AS value`,
      [rule.invoice_prefix],
    );
    const invoiceId = randomUUID();
    let orderId: string | null = null;
    let customerId: string | null = null;
    let customerName = b.customerName?.trim() || '';
    let customerEmail = b.customerEmail?.trim() || '';
    let customerPhone = b.customerPhone?.trim() || '';
    let customerAddress = b.customerAddress?.trim() || '';
    // Set by the online or counter branch below.
    let subtotalPaise: number;
    let shippingPaise: number;
    let discountPaise: number;
    let taxPaise: number;
    let totalPaise: number;
    let paymentMethod = b.paymentMethod || '';
    const eventSales: { productId: string; quantity: number }[] = [];
    const lines: {
      orderItemId?: string;
      productId: string | null;
      sku: string;
      name: string;
      quantity: number;
      unitPricePaise: number;
      hsn?: string;
      discountPaise?: number;
      /** What the row sold for after its own and its share of the whole-bill discount. */
      netPaise?: number;
      units?: { id: string; serialCode: string; pieces?: number }[];
    }[] = [];
    let coupon: { id: string; code: string; discountPaise: number } | null = null;
    if (b.channel === 'online') {
      const order = await client.query<Record<string, unknown>>(
        `SELECT o.*,u.name AS customer_name,u.email AS customer_email
           FROM commerce_orders o JOIN identity_users u ON u.id=o.customer_id
          WHERE o.id=$1 AND o.channel='online' AND o.status IN
            ('paid','processing','shipped','out_for_delivery','delivered','refunded') FOR SHARE OF o`,
        [b.orderId],
      );
      if (!order.rowCount)
        throw Object.assign(new Error('Paid online order not found.'), {
          httpStatus: 404,
          publicCode: 'ORDER_NOT_FOUND',
        });
      const row = order.rows[0];
      orderId = String(row.id);
      customerId = String(row.customer_id);
      customerName = String(row.customer_name);
      customerEmail = String(row.customer_email);
      const address = row.address_snapshot as Record<string, unknown>;
      customerPhone = String(address?.phone || '');
      customerAddress = [
        address?.line1,
        address?.line2,
        address?.city,
        address?.state,
        address?.postalCode,
      ]
        .filter(Boolean)
        .join(', ');
      subtotalPaise = Number(row.subtotal_paise);
      shippingPaise = Number(row.shipping_paise);
      discountPaise = Number(row.discount_paise);
      taxPaise = Number(row.tax_paise);
      totalPaise = Number(row.total_paise);
      paymentMethod = String(row.gateway_payment_id || '').startsWith('test_pay_')
        ? 'test'
        : 'online';
      const orderItems = await client.query<{
        id: string;
        product_id: string;
        sku: string;
        name: string;
        quantity: number;
        unit_price_paise: number;
      }>('SELECT * FROM commerce_order_items WHERE order_id=$1 ORDER BY id', [orderId]);
      lines.push(
        ...orderItems.rows.map((item) => ({
          orderItemId: item.id,
          productId: item.product_id,
          sku: item.sku,
          name: item.name,
          quantity: item.quantity,
          unitPricePaise: item.unit_price_paise,
        })),
      );
    } else {
      const fail = (status: number, code: string, message: string) =>
        Object.assign(new Error(message), { httpStatus: status, publicCode: code });
      const pieceItems = catalogueItems.filter((item) => item.pieceSale);
      const stockItems = catalogueItems.filter((item) => !item.pieceSale);
      const ids = [...new Set(catalogueItems.map((item) => item.productId!))];
      const products = await client.query<{
        id: string;
        sku: string;
        name: string;
        price_paise: number;
        available: number;
        serial_tracking: boolean;
        published: boolean;
      }>(
        `SELECT id,sku,name,price_paise,available,serial_tracking,published_at IS NOT NULL AS published
           FROM catalogue_products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
        [ids],
      );
      const byId = new Map(products.rows.map((product) => [product.id, product]));
      // A piece with its own SKU label can be sold even before its model is on the website
      // (fresh stock in); without a scanned SKU only published models are on sale.
      for (const item of catalogueItems) {
        const product = byId.get(item.productId!);
        if (!product || (!product.published && !item.unitCodes?.length))
          throw fail(409, 'PRODUCT_UNAVAILABLE', 'A product on this bill is not on sale.');
      }
      if (b.eventId) {
        const event = await client.query<{ status: string }>(
          'SELECT status FROM events WHERE id=$1 FOR SHARE',
          [b.eventId],
        );
        if (event.rows[0]?.status !== 'live')
          throw fail(409, 'EVENT_NOT_LIVE', 'Sales can be billed only while the event is live.');
      }
      const via = b.eventId ? 'event' : 'counter';
      const eventTaken = new Map<string, number>();
      /** Takes stock of a model from the event stall or the store, with its history row. */
      const take = async (productId: string, quantity: number, name: string, key: string) => {
        if (b.eventId) {
          const stall = await client.query<{ quantity: number }>(
            'SELECT quantity FROM event_stock WHERE event_id=$1 AND product_id=$2 FOR UPDATE',
            [b.eventId, productId],
          );
          if ((stall.rows[0]?.quantity ?? 0) < quantity)
            throw fail(
              409,
              'INSUFFICIENT_STOCK',
              `Only ${stall.rows[0]?.quantity ?? 0} × ${name} at this event.`,
            );
          await client.query(
            'UPDATE event_stock SET quantity=quantity-$3 WHERE event_id=$1 AND product_id=$2',
            [b.eventId, productId, quantity],
          );
          eventTaken.set(productId, (eventTaken.get(productId) ?? 0) + quantity);
        } else {
          const updated = await client.query<{ available: number }>(
            `UPDATE catalogue_products SET available=available-$2,updated_at=now()
              WHERE id=$1 AND available>=$2 RETURNING available`,
            [productId, quantity],
          );
          if (!updated.rowCount)
            throw fail(409, 'INSUFFICIENT_STOCK', `${name} does not have enough stock.`);
          await client.query(
            `INSERT INTO inventory_movements
              (id,product_id,delta,after_available,reason,source_key,actor_id)
             VALUES($1,$2,$3,$4,'Offline invoice sale',$5,$6)`,
            [
              randomUUID(),
              productId,
              -quantity,
              updated.rows[0].available,
              `invoice:${invoiceId}:${key}`,
              session.user.id,
            ],
          );
        }
      };

      // Rows of the same model are counted together, so its stock is checked and taken once.
      type Group = {
        quantity: number;
        codes: string[];
        discounts: Map<string, number>;
        plainDiscount: number;
        hsn: string;
      };
      const groups = new Map<string, Group>();
      for (const item of stockItems) {
        const codes = (item.unitCodes ?? []).map((code) => code.trim().toUpperCase());
        const group = groups.get(item.productId!) ?? {
          quantity: 0,
          codes: [],
          discounts: new Map<string, number>(),
          plainDiscount: 0,
          hsn: item.hsn || '',
        };
        if (codes.length) {
          if (codes.length !== item.quantity)
            throw fail(400, 'UNIT_CODES_INVALID', 'Scan one label for each piece on the bill.');
          if (item.discountPaise && codes.length !== 1)
            throw fail(
              400,
              'LINE_DISCOUNT_INVALID',
              'Give a discount on one scanned piece at a time.',
            );
          group.codes.push(...codes);
          if (item.discountPaise) group.discounts.set(codes[0], item.discountPaise);
        } else group.plainDiscount += item.discountPaise ?? 0;
        group.quantity += item.quantity;
        groups.set(item.productId!, group);
      }
      for (const productId of [...groups.keys()].sort()) {
        const group = groups.get(productId)!;
        const product = byId.get(productId)!;
        if (
          group.codes.length &&
          (!product.serial_tracking || group.codes.length !== group.quantity)
        )
          throw fail(
            400,
            'UNIT_CODES_INVALID',
            `Scan one label for each ${product.name} on the bill.`,
          );
        if (group.codes.length) {
          // Sell exactly the pieces scanned, so the label in the customer's hand matches the
          // piece marked sold. A piece at an event sells only at that event, and vice versa.
          const units = await client.query<{
            id: string;
            code: string;
            state: string;
            event_id: string | null;
          }>(
            `SELECT u.id,u.code,u.state,u.event_id FROM catalogue_codes c
               JOIN inventory_units u ON u.id=c.unit_id
              WHERE c.code=ANY($1::text[]) AND u.product_id=$2
              ORDER BY u.id FOR UPDATE OF u`,
            [group.codes, product.id],
          );
          const unavailable = units.rows.filter(
            (unit) => unit.state !== 'available' || (unit.event_id ?? null) !== (b.eventId ?? null),
          );
          if (units.rowCount !== group.codes.length || unavailable.length)
            throw fail(
              409,
              'UNIT_NOT_AVAILABLE',
              unavailable.length
                ? `${unavailable.map((unit) => unit.code).join(', ')} is no longer available${b.eventId ? ' at this event' : ''}.`
                : `A scanned label does not belong to ${product.name}.`,
            );
        }
        await take(product.id, group.quantity, product.name, product.id);
        if (!product.serial_tracking) {
          lines.push({
            productId: product.id,
            sku: product.sku,
            name: product.name,
            quantity: group.quantity,
            unitPricePaise: product.price_paise,
            discountPaise: group.plainDiscount,
            hsn: group.hsn,
            units: [],
          });
          continue;
        }
        const sold = await client.query<{
          id: string;
          serial_code: string;
          code: string;
          sticker_price_paise: number | null;
        }>(
          group.codes.length
            ? `UPDATE inventory_units u SET state='sold',sold_at=now(),sale_reference=$2
                FROM catalogue_codes c
                WHERE c.unit_id=u.id AND c.code=ANY($3::text[]) AND u.product_id=$1
                  AND u.state='available' AND u.event_id IS NOT DISTINCT FROM $4::uuid
                RETURNING u.id,u.serial_code,u.code,u.sticker_price_paise`
            : `UPDATE inventory_units SET state='sold',sold_at=now(),sale_reference=$2
                WHERE id IN (SELECT id FROM inventory_units WHERE product_id=$1 AND state='available'
                  AND event_id IS NOT DISTINCT FROM $4::uuid AND pieces_left=pieces_total
                  ORDER BY sticker_price_paise NULLS LAST,created_at,id FOR UPDATE SKIP LOCKED LIMIT $3)
                RETURNING id,serial_code,code,sticker_price_paise`,
          [
            product.id,
            number.rows[0].value,
            group.codes.length ? group.codes : group.quantity,
            b.eventId ?? null,
          ],
        );
        if (sold.rowCount !== group.quantity)
          throw fail(
            409,
            'SERIAL_STOCK_MISMATCH',
            `${product.name} serial inventory needs reconciliation.`,
          );
        // Each piece is its own row of the bill at its own sticker price, in the order scanned.
        const order = (code: string) => {
          const at = group.codes.indexOf(code);
          return at < 0 ? Number.MAX_SAFE_INTEGER : at;
        };
        for (const [index, unit] of [...sold.rows]
          .sort((a, z) => order(a.code) - order(z.code))
          .entries())
          lines.push({
            productId: product.id,
            sku: unit.code,
            name: product.name,
            quantity: 1,
            unitPricePaise: unit.sticker_price_paise ?? product.price_paise,
            discountPaise:
              group.discounts.get(unit.code) ?? (index === 0 ? group.plainDiscount : 0),
            hsn: group.hsn,
            units: [{ id: unit.id, serialCode: unit.serial_code }],
          });
      }

      // Single cars sold out of a boxed set: the set keeps its SKU until its last car goes.
      for (const item of pieceItems) {
        const product = byId.get(item.productId!)!;
        const code = item.unitCodes![0].trim().toUpperCase();
        const found = await client.query<{
          id: string;
          code: string;
          serial_code: string;
          state: string;
          event_id: string | null;
          pieces_total: number;
          pieces_left: number;
        }>(
          `SELECT u.id,u.code,u.serial_code,u.state,u.event_id,u.pieces_total,u.pieces_left
             FROM catalogue_codes c JOIN inventory_units u ON u.id=c.unit_id
            WHERE c.code=$1 AND u.product_id=$2 FOR UPDATE OF u`,
          [code, product.id],
        );
        const unit = found.rows[0];
        if (!unit || unit.state !== 'available' || (unit.event_id ?? null) !== (b.eventId ?? null))
          throw fail(
            409,
            'UNIT_NOT_AVAILABLE',
            `${code} is no longer available${b.eventId ? ' at this event' : ''}.`,
          );
        if (unit.pieces_total < 2)
          throw fail(400, 'PIECE_SALE_INVALID', `${code} is a single piece, not a set.`);
        if (unit.pieces_left < item.quantity)
          throw fail(
            409,
            'PIECES_LEFT',
            `Only ${unit.pieces_left} car${unit.pieces_left === 1 ? '' : 's'} left in set ${code}.`,
          );
        const soldOut = unit.pieces_left === item.quantity;
        if (soldOut) {
          await client.query(
            `UPDATE inventory_units SET pieces_left=0,state='sold',sold_at=now(),sale_reference=$2,sold_via=$3
              WHERE id=$1`,
            [unit.id, number.rows[0].value, via],
          );
          await take(product.id, 1, product.name, `${product.id}:set:${unit.code}`);
        } else
          await client.query('UPDATE inventory_units SET pieces_left=pieces_left-$2 WHERE id=$1', [
            unit.id,
            item.quantity,
          ]);
        lines.push({
          productId: product.id,
          sku: unit.code,
          name: `${product.name} · ${item.quantity} car${item.quantity === 1 ? '' : 's'} from a set of ${unit.pieces_total}`,
          quantity: item.quantity,
          unitPricePaise: item.unitPricePaise!,
          discountPaise: item.discountPaise ?? 0,
          hsn: item.hsn || '',
          units: [{ id: unit.id, serialCode: unit.serial_code, pieces: item.quantity }],
        });
      }
      for (const [productId, quantity] of eventTaken) eventSales.push({ productId, quantity });

      for (const item of customItems)
        lines.push({
          productId: null,
          sku: 'CUSTOM',
          name: item.name!.trim(),
          quantity: item.quantity,
          unitPricePaise: item.unitPricePaise!,
          discountPaise: 0,
          hsn: item.hsn || '',
        });
      for (const line of lines)
        if ((line.discountPaise ?? 0) > line.unitPricePaise * line.quantity)
          throw fail(
            400,
            'LINE_DISCOUNT_TOO_LARGE',
            `The discount on ${line.name} is more than its price.`,
          );
      subtotalPaise = lines.reduce((sum, line) => sum + line.unitPricePaise * line.quantity, 0);
      const lineDiscount = lines.reduce((sum, line) => sum + (line.discountPaise ?? 0), 0);
      const afterRows = subtotalPaise - lineDiscount;

      // A shop coupon: checked against its dates, minimum and single use like on the website.
      if (b.couponCode?.trim())
        coupon = await priceCoupon(client, b.couponCode, afterRows, customerPhone, true);
      const billDiscount = (b.discountPaise ?? 0) + (coupon?.discountPaise ?? 0);
      if (billDiscount > afterRows)
        throw fail(400, 'DISCOUNT_TOO_LARGE', 'The discount cannot be more than the items total.');
      // The whole-bill discount is shared over the rows by value, so each piece knows what it
      // really sold for. Rounding paise go to the row worth the most.
      let shared = 0;
      for (const line of lines) {
        const net = line.unitPricePaise * line.quantity - (line.discountPaise ?? 0);
        const share = afterRows ? Math.floor((billDiscount * net) / afterRows) : 0;
        line.netPaise = net - share;
        shared += share;
      }
      const biggest = lines.reduce<(typeof lines)[number] | null>(
        (best, line) => (!best || (line.netPaise ?? 0) > (best.netPaise ?? 0) ? line : best),
        null,
      );
      if (biggest) biggest.netPaise = (biggest.netPaise ?? 0) - (billDiscount - shared);
      shippingPaise = b.shippingPaise ?? 0;
      discountPaise = lineDiscount + billDiscount;
      // Tax applies to the discounted goods value; shipping is not taxed here.
      taxPaise = Math.floor(((subtotalPaise - discountPaise) * rule.default_tax_bps) / 10000);
      totalPaise = subtotalPaise + shippingPaise + taxPaise - discountPaise;
    }
    const tenders =
      b.channel === 'offline'
        ? b.payments?.length
          ? b.payments
          : paymentMethod && totalPaise > 0
            ? [{ method: paymentMethod as 'cash', amountPaise: totalPaise, reference: '' }]
            : []
        : [];
    if (b.channel === 'offline' && b.payments?.length) {
      const paid = b.payments.reduce((sum, tender) => sum + tender.amountPaise, 0);
      if (paid !== totalPaise)
        throw Object.assign(
          new Error(
            `The payments add up to ₹${(paid / 100).toFixed(2)} but the bill total is ₹${(totalPaise / 100).toFixed(2)}.`,
          ),
          { httpStatus: 400, publicCode: 'PAYMENT_TOTAL_MISMATCH' },
        );
      paymentMethod = b.payments.length === 1 ? b.payments[0].method : 'split';
    }
    await client.query(
      `INSERT INTO billing_invoices
        (id,idempotency_key,invoice_number,order_id,customer_id,channel,customer_name,customer_email,
         customer_phone,subtotal_paise,shipping_paise,discount_paise,tax_paise,total_paise,
         settings_snapshot,created_by,customer_address,payment_method,note,event_id,replaces_invoice_id,edit_reason,
         coupon_code,coupon_discount_paise)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [
        invoiceId,
        b.idempotencyKey,
        number.rows[0].value,
        orderId,
        customerId,
        b.channel,
        customerName,
        customerEmail,
        customerPhone,
        subtotalPaise,
        shippingPaise,
        discountPaise,
        taxPaise,
        totalPaise,
        JSON.stringify(exposeSettings(rule)),
        session.user.id,
        customerAddress,
        paymentMethod,
        b.note?.trim() || '',
        b.channel === 'offline' ? (b.eventId ?? null) : null,
        edit?.replacesInvoiceId ?? null,
        edit?.reason ?? '',
        coupon?.code ?? '',
        coupon?.discountPaise ?? 0,
      ],
    );
    if (coupon)
      await client.query(
        `INSERT INTO billing_coupon_uses(invoice_id,voucher_id,customer_phone,discount_paise)
         VALUES($1,$2,$3,$4)`,
        [invoiceId, coupon.id, customerPhone, coupon.discountPaise],
      );
    for (const sale of eventSales)
      await client.query(
        `INSERT INTO event_movements(id,event_id,product_id,kind,quantity,invoice_id,source_key,actor_id)
         VALUES($1,$2,$3,'sold',$4,$5,$6,$7)`,
        [
          randomUUID(),
          b.eventId,
          sale.productId,
          sale.quantity,
          invoiceId,
          `invoice:${invoiceId}:${sale.productId}`,
          session.user.id,
        ],
      );
    for (const [position, line] of lines.entries()) {
      const invoiceItemId = randomUUID();
      await client.query(
        `INSERT INTO billing_invoice_items
          (id,invoice_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise,hsn,discount_paise,position)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          invoiceItemId,
          invoiceId,
          line.productId,
          line.sku,
          line.name,
          line.quantity,
          line.unitPricePaise,
          line.unitPricePaise * line.quantity,
          line.hsn || '',
          line.discountPaise ?? 0,
          position + 1,
        ],
      );
      if (line.orderItemId)
        await client.query(
          `INSERT INTO billing_invoice_item_units(invoice_item_id,unit_id,serial_code)
           SELECT $1,unit_id,serial_code FROM commerce_order_item_units WHERE order_item_id=$2`,
          [invoiceItemId, line.orderItemId],
        );
      for (const unit of line.units || [])
        await client.query(
          `INSERT INTO billing_invoice_item_units(invoice_item_id,unit_id,serial_code,pieces,net_paise)
           VALUES($1,$2,$3,$4,$5)`,
          [
            invoiceItemId,
            unit.id,
            unit.serialCode,
            unit.pieces ?? null,
            line.units!.length === 1 ? (line.netPaise ?? null) : null,
          ],
        );
    }
    // Each piece keeps what it really sold for after every discount; the stock sheet's profit
    // per SKU reads this. A set collects the money for its single cars until its last one goes.
    if (b.channel === 'offline') {
      const via = b.eventId ? 'event' : 'counter';
      await client.query(
        `UPDATE inventory_units u SET sold_via=$2,sold_price_paise=iu.net_paise
           FROM billing_invoice_item_units iu JOIN billing_invoice_items i ON i.id=iu.invoice_item_id
          WHERE i.invoice_id=$1 AND iu.unit_id=u.id AND iu.pieces IS NULL AND u.state='sold'`,
        [invoiceId, via],
      );
      await client.query(
        `UPDATE inventory_units u SET pieces_sold_paise=u.pieces_sold_paise+COALESCE(iu.net_paise,0),
             sold_price_paise=CASE WHEN u.state='sold' THEN u.pieces_sold_paise+COALESCE(iu.net_paise,0) END
           FROM billing_invoice_item_units iu JOIN billing_invoice_items i ON i.id=iu.invoice_item_id
          WHERE i.invoice_id=$1 AND iu.unit_id=u.id AND iu.pieces IS NOT NULL`,
        [invoiceId],
      );
    }
    for (const [index, tender] of tenders.entries())
      await client.query(
        `INSERT INTO billing_invoice_payments(id,invoice_id,method,amount_paise,reference,position)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [
          randomUUID(),
          invoiceId,
          tender.method,
          tender.amountPaise,
          tender.reference?.trim() || '',
          index + 1,
        ],
      );
    // A held bill that has now been issued is no longer needed.
    if (b.draftId)
      await client.query(`DELETE FROM billing_drafts WHERE id=$1 AND (created_by=$2 OR $3)`, [
        b.draftId,
        session.user.id,
        session.user.role !== 'seller',
      ]);
    await client.query('INSERT INTO billing_tally_jobs(id,invoice_id) VALUES($1,$2)', [
      randomUUID(),
      invoiceId,
    ]);
    await client.query(
      `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id)
       VALUES($1,$2,'invoice.issued',$3,$4)`,
      [randomUUID(), session.user.id, invoiceId, requestId],
    );
    return invoiceId;
  }

  app.post<{ Body: IssueBody }>(
    '/api/billing/invoices',
    {
      schema: {
        tags: ['Billing'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['channel', 'idempotencyKey'],
          properties: {
            channel: { type: 'string', enum: ['online', 'offline'] },
            orderId: { type: 'string', format: 'uuid' },
            customerName: { type: 'string', minLength: 2, maxLength: 200 },
            customerEmail: { type: 'string', maxLength: 320 },
            customerPhone: { type: 'string', maxLength: 30 },
            customerAddress: { type: 'string', maxLength: 500 },
            paymentMethod: { type: 'string', enum: ['cash', 'upi', 'card', 'bank_transfer'] },
            // Split tender: the amounts must add up to the bill total worked out by the server.
            payments: issueProperties.payments,
            draftId: { type: 'string', format: 'uuid' },
            // Sell from a live event's stall stock instead of the store.
            eventId: { type: 'string', format: 'uuid' },
            note: { type: 'string', maxLength: 500 },
            shippingPaise: { type: 'integer', minimum: 0, maximum: 10000000 },
            discountPaise: { type: 'integer', minimum: 0, maximum: 10000000 },
            couponCode: { type: 'string', maxLength: 32, pattern: '^[A-Za-z0-9-]*$' },
            idempotencyKey: { type: 'string', format: 'uuid' },
            items: issueProperties.items,
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const b = request.body;
      if (session.user.role === 'seller' && b.channel !== 'offline')
        return fail(reply, 403, 'FORBIDDEN', 'Sellers can issue counter-sale invoices only.');
      if (b.channel === 'online' && !b.orderId)
        return fail(reply, 400, 'ORDER_REQUIRED', 'Choose an online order.');
      const repeated = await pool.query<{ id: string; created_by: string }>(
        'SELECT id,created_by FROM billing_invoices WHERE idempotency_key=$1',
        [b.idempotencyKey],
      );
      if (repeated.rowCount) {
        if (session.user.role === 'seller' && repeated.rows[0].created_by !== session.user.id)
          return fail(reply, 409, 'INVOICE_EXISTS', 'This submission key has already been used.');
        return reply.send({ invoice: await invoiceDetail(pool, repeated.rows[0].id) });
      }
      const invalid = checkBill(b, session.user.role);
      if (invalid) return fail(reply, invalid.status, invalid.code, invalid.message);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const invoiceId = await issueInTransaction(client, b, session, request.id);
        await client.query('COMMIT');
        return reply.code(201).send({ invoice: await invoiceDetail(client, invoiceId) });
      } catch (error) {
        await client.query('ROLLBACK');
        if ((error as { code?: string }).code === '23505') {
          const prior = await pool.query<{ id: string; created_by: string }>(
            'SELECT id,created_by FROM billing_invoices WHERE idempotency_key=$1 OR order_id=$2',
            [b.idempotencyKey, b.orderId || null],
          );
          if (
            prior.rowCount &&
            session.user.role === 'seller' &&
            prior.rows[0].created_by !== session.user.id
          )
            return fail(reply, 409, 'INVOICE_EXISTS', 'This submission key has already been used.');
          const existing = prior.rowCount ? await invoiceDetail(pool, prior.rows[0].id) : null;
          if (existing) return reply.send({ invoice: existing });
          return fail(reply, 409, 'INVOICE_EXISTS', 'This invoice was already issued.');
        }
        const known = error as Error & { httpStatus?: number; publicCode?: string };
        if (known.httpStatus)
          return fail(reply, known.httpStatus, known.publicCode || 'BILLING_FAILED', known.message);
        request.log.error({ err: error }, 'Invoice creation failed');
        return fail(reply, 503, 'BILLING_UNAVAILABLE', 'Billing is temporarily unavailable.');
      } finally {
        client.release();
      }
    },
  );

  app.get('/api/admin/tally-jobs', { schema: { tags: ['Tally sync'] } }, async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
      return reply;
    const result = await pool.query(
      `SELECT j.*,i.invoice_number FROM billing_tally_jobs j
        JOIN billing_invoices i ON i.id=j.invoice_id
       ORDER BY j.created_at DESC,j.id DESC LIMIT 200`,
    );
    return { items: result.rows };
  });

  app.post<{ Params: { id: string } }>(
    '/api/admin/tally-jobs/:id/retry',
    { schema: { tags: ['Tally sync'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
        return reply;
      const result = await pool.query(
        `UPDATE billing_tally_jobs SET status='pending',available_at=now(),last_error=NULL,
          lease_until=NULL,lease_owner=NULL WHERE id=$1 AND status='failed' RETURNING *`,
        [request.params.id],
      );
      return result.rowCount
        ? { job: result.rows[0] }
        : fail(reply, 409, 'JOB_NOT_RETRYABLE', 'This Tally job is not failed.');
    },
  );

  app.post(
    '/api/connectors/tally/claim',
    { schema: { tags: ['Tally connector'] } },
    async (request, reply) => {
      if (!config.tallyConnectorSecret)
        return fail(reply, 503, 'TALLY_NOT_CONFIGURED', 'Tally connector is not configured.');
      if (!connectorAllowed(request.headers.authorization, config.tallyConnectorSecret))
        return fail(reply, 401, 'CONNECTOR_UNAUTHORISED', 'Connector authentication failed.');
      const leaseToken = randomUUID();
      const claimed = await pool.query<{
        id: string;
        invoice_id: string;
        correction_id: string | null;
      }>(
        `UPDATE billing_tally_jobs SET status='processing',attempts=attempts+1,
          lease_until=now()+interval '5 minutes',lease_owner=$1
         WHERE id IN (
           SELECT id FROM billing_tally_jobs
            WHERE (status='pending' AND available_at<=now())
               OR (status='processing' AND lease_until<now())
            ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 20
         ) RETURNING id,invoice_id,correction_id`,
        [leaseToken],
      );
      const jobs = [];
      for (const job of claimed.rows) {
        const invoice = await invoiceDetail(pool, job.invoice_id);
        if (!invoice) continue;
        if (!job.correction_id) {
          jobs.push({
            id: job.id,
            exportReference: job.id,
            invoice,
            payload: tallyPayload(invoice, job.id),
          });
          continue;
        }
        // A credit note that cancels (part of) an invoice is its own Tally voucher.
        const note = await pool.query<Record<string, unknown>>(
          `SELECT c.correction_number,c.kind,c.reason,c.amount_paise,c.created_at,
             COALESCE((SELECT json_agg(json_build_object('sku',i.sku,'name',i.name,'quantity',l.quantity,
               'unitPricePaise',i.unit_price_paise,'restockedTo',l.restocked_to))
               FROM billing_correction_lines l JOIN billing_invoice_items i ON i.id=l.invoice_item_id
              WHERE l.correction_id=c.id),'[]'::json) AS lines
             FROM billing_invoice_corrections c WHERE c.id=$1`,
          [job.correction_id],
        );
        const row = note.rows[0];
        jobs.push({
          id: job.id,
          exportReference: job.id,
          invoice,
          payload: {
            format: 'tiny-kars-tally-v1',
            exportReference: job.id,
            document: 'credit_note',
            creditNote: {
              number: row.correction_number,
              kind: row.kind,
              reason: row.reason,
              amountPaise: row.amount_paise,
              issuedAt: row.created_at,
              againstInvoice: (invoice as Record<string, unknown>).invoice_number,
              lines: row.lines,
            },
          },
        });
      }
      return reply.header('Cache-Control', 'no-store').send({ leaseToken, jobs });
    },
  );

  app.post<{
    Params: { id: string };
    Body: { leaseToken: string; success: boolean; externalId?: string; errorCode?: string };
  }>(
    '/api/connectors/tally/:id/complete',
    {
      schema: {
        tags: ['Tally connector'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['leaseToken', 'success'],
          properties: {
            leaseToken: { type: 'string', format: 'uuid' },
            success: { type: 'boolean' },
            externalId: { type: 'string', maxLength: 200 },
            errorCode: { type: 'string', pattern: '^[a-z0-9_]{3,80}$' },
          },
        },
      },
    },
    async (request, reply) => {
      if (!config.tallyConnectorSecret)
        return fail(reply, 503, 'TALLY_NOT_CONFIGURED', 'Tally connector is not configured.');
      if (!connectorAllowed(request.headers.authorization, config.tallyConnectorSecret))
        return fail(reply, 401, 'CONNECTOR_UNAUTHORISED', 'Connector authentication failed.');
      const b = request.body;
      if (b.success && !b.externalId?.trim())
        return fail(
          reply,
          400,
          'EXTERNAL_REFERENCE_REQUIRED',
          'A successful Tally export must include its Tally reference.',
        );
      let result;
      try {
        result = await pool.query(
          `UPDATE billing_tally_jobs SET status=$3,lease_until=NULL,lease_owner=NULL,
            external_id=CASE WHEN $2 THEN $4 ELSE external_id END,
            last_error=CASE WHEN $2 THEN NULL ELSE $5 END,
            sent_at=CASE WHEN $2 THEN now() ELSE sent_at END,
            available_at=CASE WHEN $2 THEN available_at ELSE now()+interval '5 minutes' END
           WHERE id=$1 AND status='processing' AND lease_owner=$6 RETURNING *`,
          [
            request.params.id,
            b.success,
            b.success ? 'sent' : 'failed',
            b.externalId?.trim() || null,
            b.errorCode || 'tally_rejected',
            b.leaseToken,
          ],
        );
      } catch (error) {
        if ((error as { code?: string }).code === '23505')
          return fail(
            reply,
            409,
            'TALLY_REFERENCE_EXISTS',
            'That Tally reference is already attached to another export.',
          );
        throw error;
      }
      return result.rowCount
        ? { job: result.rows[0] }
        : fail(reply, 409, 'LEASE_INVALID', 'This job lease is no longer active.');
    },
  );

  /**
   * Cancels an issued counter bill inside the caller's transaction: a credit note for what is
   * left on it, every item put back where it came from (the event stall while that event is
   * open, otherwise the store), its units available again, and a Tally job for the note.
   */
  async function cancelInTransaction(
    client: PoolClient,
    invoice: EditRow,
    reason: string,
    actorId: string,
    requestId: string,
  ) {
    const credited = await client.query<{ total: number }>(
      `SELECT COALESCE(sum(amount_paise),0)::int AS total FROM billing_invoice_corrections
        WHERE invoice_id=$1 AND kind IN ('credit_note','void_notice')`,
      [invoice.id],
    );
    const correctionId = randomUUID();
    const number = await client.query<{ value: string }>(
      `SELECT $1 || '-C' || lpad(nextval('billing_correction_number_seq')::text,4,'0') AS value`,
      [invoice.invoice_number],
    );
    await client.query(
      `INSERT INTO billing_invoice_corrections
        (id,idempotency_key,invoice_id,correction_number,kind,reason,amount_paise,created_by)
       VALUES($1,$2,$3,$4,'void_notice',$5,$6,$7)`,
      [
        correctionId,
        randomUUID(),
        invoice.id,
        number.rows[0].value,
        reason,
        Math.max(0, invoice.total_paise - credited.rows[0].total),
        actorId,
      ],
    );
    const event = invoice.event_id
      ? await client.query<{ status: string }>('SELECT status FROM events WHERE id=$1 FOR SHARE', [
          invoice.event_id,
        ])
      : null;
    const toStall = Boolean(invoice.event_id && event?.rows[0]?.status !== 'closed');
    const items = await client.query<{ id: string; product_id: string | null; quantity: number }>(
      'SELECT id,product_id,quantity FROM billing_invoice_items WHERE invoice_id=$1 ORDER BY product_id NULLS LAST,id',
      [invoice.id],
    );
    for (const item of items.rows) {
      let restockedTo: 'store' | 'event' | 'none' = 'none';
      if (item.product_id) {
        await client.query('SELECT 1 FROM catalogue_products WHERE id=$1 FOR UPDATE', [
          item.product_id,
        ]);
        // Single cars from a set go back into the set; the set itself comes back into stock
        // only if this bill (or a later one) had sold its last car.
        const setSale = await client.query<{
          unit_id: string;
          pieces: number;
          net_paise: number | null;
          state: string;
        }>(
          `SELECT iu.unit_id,iu.pieces,iu.net_paise,u.state FROM billing_invoice_item_units iu
             JOIN inventory_units u ON u.id=iu.unit_id
            WHERE iu.invoice_item_id=$1 AND iu.pieces IS NOT NULL FOR UPDATE OF u`,
          [item.id],
        );
        if (setSale.rowCount) {
          const set = setSale.rows[0];
          const wasSoldOut = set.state === 'sold';
          await client.query(
            `UPDATE inventory_units SET pieces_left=pieces_left+$2,
                pieces_sold_paise=GREATEST(0,pieces_sold_paise-$3)
                ${wasSoldOut ? ",state='available',sold_at=NULL,sale_reference=NULL,event_id=$4" : ''}
              WHERE id=$1`,
            wasSoldOut
              ? [set.unit_id, set.pieces, set.net_paise ?? 0, toStall ? invoice.event_id : null]
              : [set.unit_id, set.pieces, set.net_paise ?? 0],
          );
          restockedTo = toStall ? 'event' : 'store';
          if (wasSoldOut) {
            if (toStall)
              await client.query(
                `INSERT INTO event_stock(event_id,product_id,quantity) VALUES($1,$2,1)
                 ON CONFLICT (event_id,product_id) DO UPDATE SET quantity=event_stock.quantity+1`,
                [invoice.event_id, item.product_id],
              );
            else {
              const store = await client.query<{ available: number }>(
                'UPDATE catalogue_products SET available=available+1,updated_at=now() WHERE id=$1 RETURNING available',
                [item.product_id],
              );
              await client.query(
                `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
                 VALUES($1,$2,1,$3,$4,$5,$6)`,
                [
                  randomUUID(),
                  item.product_id,
                  store.rows[0].available,
                  `Bill ${invoice.invoice_number} cancelled: ${reason}`.slice(0, 500),
                  `void:${correctionId}:${item.id}`,
                  actorId,
                ],
              );
            }
          }
          await client.query(
            `INSERT INTO billing_correction_lines(correction_id,invoice_item_id,quantity,restocked_to)
             VALUES($1,$2,$3,$4)`,
            [correctionId, item.id, item.quantity, restockedTo],
          );
          continue;
        }
        if (toStall) {
          restockedTo = 'event';
          await client.query(
            `INSERT INTO event_stock(event_id,product_id,quantity) VALUES($1,$2,$3)
             ON CONFLICT (event_id,product_id) DO UPDATE SET quantity=event_stock.quantity+$3`,
            [invoice.event_id, item.product_id, item.quantity],
          );
          await client.query(
            `INSERT INTO event_movements(id,event_id,product_id,kind,quantity,reason,invoice_id,source_key,actor_id)
             VALUES($1,$2,$3,'returned',$4,$5,$6,$7,$8)`,
            [
              randomUUID(),
              invoice.event_id,
              item.product_id,
              item.quantity,
              `Bill ${invoice.invoice_number} cancelled`,
              invoice.id,
              `void:${correctionId}:${item.id}`,
              actorId,
            ],
          );
        } else {
          restockedTo = 'store';
          const store = await client.query<{ available: number }>(
            'UPDATE catalogue_products SET available=available+$2,updated_at=now() WHERE id=$1 RETURNING available',
            [item.product_id, item.quantity],
          );
          await client.query(
            `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
             VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [
              randomUUID(),
              item.product_id,
              item.quantity,
              store.rows[0].available,
              `Bill ${invoice.invoice_number} cancelled: ${reason}`.slice(0, 500),
              `void:${correctionId}:${item.id}`,
              actorId,
            ],
          );
        }
        await client.query(
          `UPDATE inventory_units SET state='available',sold_at=NULL,sale_reference=NULL,event_id=$2
            WHERE id IN (SELECT unit_id FROM billing_invoice_item_units WHERE invoice_item_id=$1 AND unit_id IS NOT NULL)
              AND state='sold'`,
          [item.id, toStall ? invoice.event_id : null],
        );
      }
      await client.query(
        `INSERT INTO billing_correction_lines(correction_id,invoice_item_id,quantity,restocked_to)
         VALUES($1,$2,$3,$4)`,
        [correctionId, item.id, item.quantity, restockedTo],
      );
    }
    // A coupon used on a cancelled bill can be used again.
    await client.query('DELETE FROM billing_coupon_uses WHERE invoice_id=$1', [invoice.id]);
    await client.query(
      'INSERT INTO billing_tally_jobs(id,invoice_id,correction_id) VALUES($1,$2,$3)',
      [randomUUID(), invoice.id, correctionId],
    );
    await client.query(
      `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
       VALUES($1,$2,'invoice.cancelled',$3,$4,$5)`,
      [
        randomUUID(),
        actorId,
        invoice.id,
        requestId,
        JSON.stringify({ correctionNumber: number.rows[0].value, reason }),
      ],
    );
    return number.rows[0].value;
  }

  const lockForEdit = async (client: PoolClient, id: string) => {
    await client.query('SELECT 1 FROM billing_invoices WHERE id=$1 FOR UPDATE', [id]);
    const row = await client.query<EditRow>(editRowSql, [id]);
    return row.rows[0] ?? null;
  };
  const failure = (status: number, code: string, message: string) =>
    Object.assign(new Error(message), { httpStatus: status, publicCode: code });

  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/api/billing/invoices/:id/cancel',
    {
      schema: {
        tags: ['Billing'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reason'],
          properties: { reason: { type: 'string', minLength: 3, maxLength: 500 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const row = await lockForEdit(client, request.params.id);
        if (!row) throw failure(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
        const blocked = editRule(row, session.user);
        if (blocked) throw failure(blocked.status, blocked.code, blocked.message);
        await cancelInTransaction(
          client,
          row,
          request.body.reason.trim(),
          session.user.id,
          request.id,
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        const known = error as Error & { httpStatus?: number; publicCode?: string };
        if (known.httpStatus)
          return fail(reply, known.httpStatus, known.publicCode!, known.message);
        throw error;
      } finally {
        client.release();
      }
      return reply.code(201).send({ invoice: await invoiceDetail(pool, request.params.id) });
    },
  );

  app.post<{
    Params: { id: string };
    Body: Omit<IssueBody, 'channel' | 'orderId' | 'eventId' | 'draftId'> & { reason: string };
  }>(
    '/api/billing/invoices/:id/replace',
    {
      schema: {
        tags: ['Billing'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reason', 'idempotencyKey', 'customerName', 'items'],
          properties: {
            reason: { type: 'string', minLength: 3, maxLength: 500 },
            customerName: { type: 'string', minLength: 2, maxLength: 200 },
            customerEmail: { type: 'string', maxLength: 320 },
            customerPhone: { type: 'string', maxLength: 30 },
            customerAddress: { type: 'string', maxLength: 500 },
            paymentMethod: { type: 'string', enum: ['cash', 'upi', 'card', 'bank_transfer'] },
            payments: issueProperties.payments,
            note: { type: 'string', maxLength: 500 },
            shippingPaise: { type: 'integer', minimum: 0, maximum: 10000000 },
            discountPaise: { type: 'integer', minimum: 0, maximum: 10000000 },
            couponCode: { type: 'string', maxLength: 32, pattern: '^[A-Za-z0-9-]*$' },
            idempotencyKey: { type: 'string', format: 'uuid' },
            items: issueProperties.items,
          },
        },
      },
    },
    async (request, reply) => {
      // "Edit bill": the original is cancelled by a credit note and a replacement with a new
      // number is issued, in one transaction, so a failed replacement leaves the original intact.
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const { reason, ...bill } = request.body;
      const repeated = await pool.query<{ id: string }>(
        'SELECT id FROM billing_invoices WHERE idempotency_key=$1 AND replaces_invoice_id=$2',
        [bill.idempotencyKey, request.params.id],
      );
      if (repeated.rowCount)
        return reply.send({ invoice: await invoiceDetail(pool, repeated.rows[0].id) });
      const client = await pool.connect();
      let replacementId: string;
      try {
        await client.query('BEGIN');
        const row = await lockForEdit(client, request.params.id);
        if (!row) throw failure(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
        const blocked = editRule(row, session.user);
        if (blocked) throw failure(blocked.status, blocked.code, blocked.message);
        const issue: IssueBody = {
          ...bill,
          channel: 'offline',
          ...(row.event_id ? { eventId: row.event_id } : {}),
        };
        const invalid = checkBill(issue, session.user.role);
        if (invalid) throw failure(invalid.status, invalid.code, invalid.message);
        await cancelInTransaction(
          client,
          row,
          `Edited: ${reason.trim()}`,
          session.user.id,
          request.id,
        );
        replacementId = await issueInTransaction(client, issue, session, request.id, {
          replacesInvoiceId: row.id,
          reason: reason.trim(),
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        const known = error as Error & { httpStatus?: number; publicCode?: string };
        if (known.httpStatus)
          return fail(reply, known.httpStatus, known.publicCode!, known.message);
        throw error;
      } finally {
        client.release();
      }
      return reply.code(201).send({ invoice: await invoiceDetail(pool, replacementId) });
    },
  );
}
