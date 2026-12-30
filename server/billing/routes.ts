import {
  billPresentation,
  billSwitches,
  billText,
  type BillOptions,
} from '../../src/production/billOptions.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import {
  BusinessRuleError,
  assertChanges,
  assertThat,
  nextSequence,
  nowIso,
  sql,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import type { ServerConfig } from '../config.js';
import { PdfWriter, rupees } from '../pdf.js';

// D1 has no interactive transactions. Every workflow that used BEGIN … FOR UPDATE … COMMIT is
// now: read (no locks) → decide in JavaScript → one atomic db.batch() that re-checks every
// assumption it made (conditional UPDATE + assertChanges, assertThat), so a concurrent change
// rolls the whole batch back. A failed check is retried with fresh reads, which then gives the
// person the same answer the PostgreSQL version gave (e.g. UNIT_NOT_AVAILABLE).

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
    date(i.created_at,'+330 minutes') = date($2,'+330 minutes') AS issued_today,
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

/** The bill as editRule sees it; "today" is the shop's India calendar day (UTC+5:30). */
async function readEditRow(db: Db, id: string): Promise<EditRow | null> {
  const row = await db.one<EditRow>(editRowSql, [id, nowIso()]);
  return row
    ? { ...row, issued_today: Boolean(row.issued_today), closed: Boolean(row.closed) }
    : null;
}

type SettingsRow = {
  print_options: Partial<BillOptions>;
  id: string;
  legal_name: string;
  gstin: string | null;
  invoice_prefix: string;
  default_tax_bps: number;
  active: boolean;
  created_at: string;
  activated_at: string | null;
};

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

type KnownFailure = Error & { httpStatus: number; publicCode: string };
const failure = (status: number, code: string, message: string): KnownFailure =>
  Object.assign(new Error(message), { httpStatus: status, publicCode: code });

/**
 * Names the in-batch checks of one attempt, so a check that fails inside the batch maps back to
 * the HTTP answer it stands for. Rule names are `<CODE>_<n>` (assert_ok accepts [A-Z0-9_]).
 */
class Guards {
  private rules = new Map<string, KnownFailure>();
  rule(status: number, code: string, message: string) {
    const name = `${code}_${this.rules.size + 1}`;
    this.rules.set(name, failure(status, code, message));
    return name;
  }
  failureFor(rule: string) {
    return this.rules.get(rule);
  }
}

/**
 * Runs read → decide → batch, re-running it with fresh reads when an in-batch check fails
 * because someone else changed the same rows at the same moment. On the last attempt the failed
 * check's own answer is returned.
 */
async function withRetries<T>(work: (guards: Guards) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const guards = new Guards();
    try {
      return await work(guards);
    } catch (error) {
      if (!(error instanceof BusinessRuleError)) throw error;
      if (attempt < attempts) continue;
      throw (
        guards.failureFor(error.rule) ??
        failure(409, 'BILL_CHANGED', 'This bill changed at the same moment. Please try again.')
      );
    }
  }
}

/** D1 allows 1,000 statements per Worker request; a bill must fit in one atomic batch. */
async function runBatch(db: Db, statements: Statement[]) {
  if (statements.length > 900)
    throw failure(
      400,
      'BILL_TOO_LARGE',
      'This bill has too many rows to save at once. Split it into two bills.',
    );
  return db.batch(statements);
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
    printOptions: row.print_options,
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

const parseJson = (value: unknown) =>
  typeof value === 'string' ? JSON.parse(value) : (value ?? null);

async function invoiceDetail(pool: Db, id: string) {
  const invoice = await pool.query<Record<string, unknown>>(
    'SELECT * FROM billing_invoices WHERE id=$1',
    [id],
  );
  if (!invoice.rows.length) return null;
  const items = await pool.query<Record<string, unknown>>(
    `SELECT i.id AS item_id,i.product_id,i.sku,i.name,i.hsn,i.quantity,i.unit_price_paise,
       i.line_total_paise,i.discount_paise
       FROM billing_invoice_items i WHERE i.invoice_id=$1 ORDER BY i.position,i.id`,
    [id],
  );
  const units = await pool.query<{
    invoice_item_id: string;
    serial_code: string;
    pieces: number | null;
  }>(
    `SELECT u.invoice_item_id,u.serial_code,u.pieces FROM billing_invoice_item_units u
       JOIN billing_invoice_items i ON i.id=u.invoice_item_id
      WHERE i.invoice_id=$1 ORDER BY u.serial_code`,
    [id],
  );
  const corrections = await pool.query<Record<string, unknown>>(
    `SELECT id,correction_number,kind,reason,amount_paise,created_by,created_at
       FROM billing_invoice_corrections WHERE invoice_id=$1 ORDER BY created_at,id`,
    [id],
  );
  const links = await pool.query<Record<string, unknown>>(
    `SELECT (SELECT json_object('id',r.id,'number',r.invoice_number) FROM billing_invoices r
              WHERE r.replaces_invoice_id=$1) AS replaced_by,
            (SELECT json_object('id',o.id,'number',o.invoice_number) FROM billing_invoices o
              WHERE o.id=(SELECT replaces_invoice_id FROM billing_invoices WHERE id=$1)) AS replaces,
            EXISTS (SELECT 1 FROM billing_invoice_corrections c WHERE c.invoice_id=$1 AND c.kind='void_notice') AS cancelled`,
    [id],
  );
  const payments = await pool.query<Record<string, unknown>>(
    `SELECT method,amount_paise,reference FROM billing_invoice_payments
      WHERE invoice_id=$1 ORDER BY position`,
    [id],
  );
  const link = links.rows[0];
  return {
    ...invoice.rows[0],
    items: items.rows.map(({ item_id: itemId, ...item }) => {
      const mine = units.rows.filter((unit) => unit.invoice_item_id === itemId);
      const pieces = mine.map((unit) => unit.pieces).filter((value) => value !== null);
      return {
        ...item,
        serial_codes: mine.map((unit) => unit.serial_code),
        set_pieces: pieces.length ? Math.max(...(pieces as number[])) : null,
      };
    }),
    corrections: corrections.rows,
    payments: payments.rows,
    replaced_by: parseJson(link.replaced_by),
    replaces: parseJson(link.replaces),
    cancelled: Boolean(link.cancelled),
  };
}

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/** "28 Dec 2026, 4:30 pm" in India time, for printed and downloaded invoices. */
function invoiceDate(value: unknown) {
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value ?? '');
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function invoiceHtml(invoice: Record<string, unknown>) {
  const settings = invoice.settings_snapshot as Record<string, unknown>;
  const items = invoice.items as (Record<string, unknown> & {
    quantity: number;
    discount_paise?: number;
  })[];
  const opts = billPresentation(settings, items);
  const rows = items
    .map(
      (
        item,
        index,
      ) => `<tr>${opts.showRowNumbers ? '<td>' + (index + 1) + '</td>' : ''}<td>${escapeHtml(item.name)}${opts.showSku ? '<small>' + escapeHtml(item.sku) + '</small>' : ''}</td>
        <td>${escapeHtml(item.hsn || '—')}</td><td>${escapeHtml(item.quantity)}</td>
        <td>₹${(Number(item.unit_price_paise) / 100).toFixed(2)}</td>
        ${opts.showDiscount ? `<td>${Number(item.discount_paise) ? `−₹${(Number(item.discount_paise) / 100).toFixed(2)}` : '—'}</td>` : ''}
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
<style>@page{size:A4;margin:14mm}body{font:13px Arial,sans-serif;color:#18212d;margin:0}header{display:flex;justify-content:space-between;border-bottom:2px solid;padding-bottom:16px}h1,h2,p{margin:4px 0;overflow-wrap:anywhere;white-space:pre-line}.customer{padding:20px 0}table{width:100%;border-collapse:collapse}th,td{padding:9px;border:1px solid #dbe0e6;text-align:left}th{background:#f2f4f7}small{display:block;color:#526072}.totals{width:320px;margin:20px 0 0 auto}.totals p{display:flex;justify-content:space-between}.grand{border-top:2px solid;padding-top:8px;font-size:17px}footer{text-align:center;margin-top:30px}@media print{button{display:none}}</style></head><body>
<header><div><h1>${escapeHtml(settings.legalName)}</h1><p>${escapeHtml(opts.businessAddress)}</p><p>${escapeHtml(opts.contactLine)}</p>${settings.gstin ? `<p>GSTIN: ${escapeHtml(settings.gstin)}</p>` : ''}</div>
<div><h2>${settings.gstin ? 'TAX INVOICE' : 'INVOICE'}</h2><b>${escapeHtml(invoice.invoice_number)}</b><p>${escapeHtml(invoiceDate(invoice.created_at))}</p>${opts.showChannel ? `<p>${invoice.channel === 'online' ? 'Online order' : 'Counter sale'}</p>` : ''}</div></header>
<section class="customer"><small>BILL TO</small><h2>${escapeHtml(invoice.customer_name)}</h2><p>${escapeHtml(invoice.customer_address)}</p><p>${opts.showContact ? escapeHtml([invoice.customer_phone, invoice.customer_email].filter(Boolean).join(' · ')) : ''}</p></section>
<table><thead><tr>${opts.showRowNumbers ? '<th>Sl no</th>' : ''}<th>${opts.showSku ? 'Item / SKU' : 'Item'}</th><th>HSN</th><th>Qty</th><th>Price</th>${opts.showDiscount ? '<th>Disc</th>' : ''}<th>Net price</th></tr></thead><tbody>${rows}</tbody></table>
<section class="totals">
${opts.showQuantity ? `<p><span>Items</span><b>${opts.quantity}</b></p>` : ''}
<p><span>Subtotal</span><b>${money(invoice.subtotal_paise)}</b></p>
${Number(invoice.discount_paise) ? `<p><span>Discount</span><b>−${money(invoice.discount_paise)}</b></p>` : ''}
${Number(invoice.shipping_paise) || opts.showFreeShipping ? `<p><span>Shipping</span><b>${Number(invoice.shipping_paise) ? money(invoice.shipping_paise) : 'FREE'}</b></p>` : ''}
${Number(invoice.tax_paise) ? `<p><span>Tax</span><b>${money(invoice.tax_paise)}</b></p>` : ''}
<p class="grand"><span>Total</span><b>${money(invoice.total_paise)}</b></p><p><span>Payment</span><b>${escapeHtml(payment)}</b></p></section>
<p>${escapeHtml(invoice.note)}</p><p>${escapeHtml(opts.terms)}</p><footer><p>${escapeHtml(opts.footer)}</p><small>Issued invoices are immutable.</small></footer></body></html>`;
}

/**
 * What a shop coupon takes off a bill of `amountPaise`: checked against its dates, minimum and
 * single use like on the website. D1 has no row locks, so `lock` no longer holds anything: the
 * bill's batch re-checks the coupon (couponStatements) and fails if another bill used it first.
 * `ignoreInvoiceId` is the bill being edited, whose own use of the coupon is freed by the edit.
 */
export async function priceCoupon(
  db: Pick<Db, 'query'>,
  rawCode: string,
  amountPaise: number,
  customerPhone: string,
  lock: boolean,
  ignoreInvoiceId: string | null = null,
) {
  void lock;
  const fail = (code: string, message: string) =>
    Object.assign(new Error(message), { httpStatus: 400, publicCode: code });
  const now = nowIso();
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
      WHERE code=$1 AND active=1 AND $2>=starts_at AND $2<expires_at`,
    [rawCode.trim().toUpperCase(), now],
  );
  const v = voucher.rows[0];
  if (!v) throw fail('COUPON_INVALID', 'This coupon is not valid or has expired.');
  if (amountPaise < v.minimum_subtotal_paise)
    throw fail(
      'COUPON_MINIMUM',
      `This coupon needs a bill of at least ₹${(v.minimum_subtotal_paise / 100).toFixed(2)}.`,
    );
  const used = await db.query<{ used: number }>(
    v.use_scope === 'global_once'
      ? `SELECT EXISTS(SELECT 1 FROM commerce_voucher_redemptions WHERE voucher_id=$1)
           OR EXISTS(SELECT 1 FROM billing_coupon_uses WHERE voucher_id=$1 AND invoice_id IS NOT $2) AS used`
      : `SELECT $2<>'' AND EXISTS(SELECT 1 FROM billing_coupon_uses
           WHERE voucher_id=$1 AND customer_phone=$2 AND invoice_id IS NOT $3) AS used`,
    v.use_scope === 'global_once'
      ? [v.id, ignoreInvoiceId]
      : [v.id, customerPhone, ignoreInvoiceId],
  );
  if (used.rows[0].used) throw fail('COUPON_USED', 'This coupon has already been used.');
  const raw = v.kind === 'fixed' ? v.value : Math.floor((amountPaise * v.value) / 10000);
  const discountPaise = Math.min(amountPaise, raw, v.max_discount_paise ?? Number.MAX_SAFE_INTEGER);
  return discountPaise > 0 ? { id: v.id, code: v.code, discountPaise, scope: v.use_scope } : null;
}

/**
 * Records a coupon on a bill and re-checks, inside the bill's batch, that it is still valid and
 * that this is its only use (one use, or once per customer phone), so two bills applying a
 * use-once coupon at the same moment cannot both keep it.
 */
function couponStatements(
  guards: Guards,
  invoiceId: string,
  coupon: { id: string; discountPaise: number; scope: string },
  customerPhone: string,
  now: string,
): Statement[] {
  const used = guards.rule(400, 'COUPON_USED', 'This coupon has already been used.');
  return [
    sql(
      `INSERT INTO billing_coupon_uses(invoice_id,voucher_id,customer_phone,discount_paise,created_at)
       VALUES(?1,?2,?3,?4,?5)`,
      [invoiceId, coupon.id, customerPhone, coupon.discountPaise, now],
    ),
    assertThat(
      'EXISTS (SELECT 1 FROM commerce_vouchers WHERE id=?1 AND active=1 AND starts_at<=?2 AND expires_at>?2)',
      [coupon.id, now],
      guards.rule(400, 'COUPON_INVALID', 'This coupon is not valid or has expired.'),
    ),
    coupon.scope === 'global_once'
      ? assertThat(
          `(SELECT count(*) FROM billing_coupon_uses WHERE voucher_id=?1) = 1
             AND NOT EXISTS (SELECT 1 FROM commerce_voucher_redemptions WHERE voucher_id=?1)`,
          [coupon.id],
          used,
        )
      : assertThat(
          `?2 = '' OR (SELECT count(*) FROM billing_coupon_uses WHERE voucher_id=?1 AND customer_phone=?2) = 1`,
          [coupon.id, customerPhone],
          used,
        ),
  ];
}

/** The bill as a PDF to download or send: the same rows and totals as the printed bill. */
export async function invoicePdf(invoice: Record<string, unknown>) {
  const settings = invoice.settings_snapshot as Record<string, unknown>;
  const items = invoice.items as (Record<string, unknown> & {
    quantity: number;
    discount_paise?: number;
  })[];
  const opts = billPresentation(settings, items);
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
  pdf.paragraph(String(settings.legalName ?? 'Tiny Kars'), { size: 18, bold: true });
  pdf.paragraph(opts.businessAddress);
  pdf.paragraph(opts.contactLine);
  if (opts.showChannel) pdf.text(invoice.channel === 'online' ? 'Online order' : 'Counter sale');
  // The GSTIN prints once it is added in the billing settings; nothing is printed until then.
  if (settings.gstin) pdf.text(`GSTIN: ${settings.gstin}`);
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
  if (contact && opts.showContact) pdf.paragraph(contact);
  pdf.space(8);
  pdf.table(
    [
      ...(opts.showRowNumbers ? [{ title: 'Sl no', width: 34 }] : []),
      ...(opts.showSku ? [{ title: 'SKU', width: 60 }] : []),
      { title: 'Product name', width: 190 },
      { title: 'Qty', width: 32, align: 'right' },
      { title: 'Price', width: 70, align: 'right' },
      ...(opts.showDiscount ? [{ title: 'Disc', width: 60, align: 'right' as const }] : []),
      { title: 'Net price', width: 74, align: 'right' },
    ],
    items.map((item, index) => [
      ...(opts.showRowNumbers ? [String(index + 1)] : []),
      ...(opts.showSku ? [item.sku && item.sku !== 'CUSTOM' ? String(item.sku) : '-'] : []),
      String(item.name),
      String(item.quantity),
      rupees(Number(item.unit_price_paise)),
      ...(opts.showDiscount
        ? [Number(item.discount_paise) ? `-${rupees(Number(item.discount_paise))}` : '-']
        : []),
      rupees(Number(item.line_total_paise) - Number(item.discount_paise || 0)),
    ]),
  );
  pdf.space(8);
  pdf.pairs(
    [
      ...(opts.showQuantity ? [['Items', String(opts.quantity)] as [string, string]] : []),
      ['Subtotal', rupees(Number(invoice.subtotal_paise))],
      ...(Number(invoice.discount_paise)
        ? ([
            [
              invoice.coupon_code ? `Discount (incl. coupon ${invoice.coupon_code})` : 'Discount',
              `-${rupees(Number(invoice.discount_paise))}`,
            ],
          ] as [string, string][])
        : []),
      ...(Number(invoice.shipping_paise) || opts.showFreeShipping
        ? ([
            [
              'Shipping',
              Number(invoice.shipping_paise) ? rupees(Number(invoice.shipping_paise)) : 'FREE',
            ],
          ] as [string, string][])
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
  pdf.paragraph(opts.terms);
  pdf.paragraph(opts.footer, { size: 9 });
  return pdf.save();
}

async function sellerOwnsInvoice(pool: Db, invoiceId: string, sellerId: string) {
  const result = await pool.query(
    `SELECT 1 AS found FROM billing_invoices
      WHERE id=$1 AND channel='offline' AND created_by=$2`,
    [invoiceId, sellerId],
  );
  return result.rows.length > 0;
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

/**
 * What cancelling a bill puts back. An edit cancels the original and issues the replacement in
 * the same batch, so the replacement is planned as if the cancellation had already happened:
 * it may sell the very pieces (and stock) the cancellation returns.
 */
type Restock = {
  invoiceId: string;
  /** Where returned pieces and stall stock go: the event while it is open, otherwise the store. */
  eventId: string | null;
  units: Map<string, { revive: boolean; piecesLeft: number }>;
  available: Map<string, number>;
  stall: Map<string, number>;
};

type UnitRow = {
  id: string;
  code: string;
  serial_code: string;
  state: string;
  event_id: string | null;
  sticker_price_paise: number | null;
  pieces_left: number;
  pieces_total: number;
};
const unitColumns =
  'u.id,u.code,u.serial_code,u.state,u.event_id,u.sticker_price_paise,u.pieces_left,u.pieces_total';

export async function registerBillingRoutes(
  app: FastifyInstance,
  pool: Db,
  auth: IdentityConfig,
  config: ServerConfig,
) {
  app.get(
    '/api/admin/billing-settings',
    { schema: { tags: ['Billing settings'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['super_admin']))) return reply;
      const result = await pool.query<SettingsRow>(
        'SELECT * FROM billing_settings ORDER BY active DESC, created_at DESC,id DESC LIMIT 100',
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
      printOptions?: Partial<BillOptions>;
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
            printOptions: {
              type: 'object',
              additionalProperties: false,
              properties: Object.fromEntries([
                ...Object.entries(billText).map(([name, [, maxLength]]) => [
                  name,
                  { type: 'string', maxLength },
                ]),
                ...Object.keys(billSwitches).map((name) => [name, { type: 'boolean' }]),
              ]),
            },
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
          (id,legal_name,gstin,invoice_prefix,default_tax_bps,created_by,created_at,print_options)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [
          randomUUID(),
          b.legalName.trim(),
          b.gstin?.toUpperCase() || null,
          b.invoicePrefix.toUpperCase(),
          b.defaultTaxBps,
          session.user.id,
          nowIso(),
          JSON.stringify(b.printOptions ?? {}),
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
      const found = await pool.one('SELECT id FROM billing_settings WHERE id=$1', [
        request.params.id,
      ]);
      if (!found) return fail(reply, 404, 'SETTINGS_NOT_FOUND', 'Billing settings not found.');
      // One batch: the old rules switch off and the new ones on together, so there is never a
      // moment with two (the partial unique index forbids it) or none active.
      try {
        const results = await pool.batch([
          sql('UPDATE billing_settings SET active=0 WHERE active=1 AND id<>?1', [
            request.params.id,
          ]),
          sql('UPDATE billing_settings SET active=1,activated_at=?2 WHERE id=?1 RETURNING *', [
            request.params.id,
            nowIso(),
          ]),
          assertChanges(1, 'SETTINGS_NOT_FOUND'),
        ]);
        return { settings: exposeSettings(results[1].rows[0] as SettingsRow) };
      } catch (error) {
        if (error instanceof BusinessRuleError)
          return fail(reply, 404, 'SETTINGS_NOT_FOUND', 'Billing settings not found.');
        throw error;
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
      const row = await pool.one<SettingsRow>('SELECT * FROM billing_settings WHERE active=1');
      return reply
        .header('Cache-Control', 'no-store')
        .send({ settings: row ? exposeSettings(row) : null });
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
      const result = await pool.query<Record<string, unknown>>(
        `SELECT id,sku,code,name,brand,series,price_paise,available,serial_tracking,
            (SELECT url FROM catalogue_product_images i WHERE i.product_id=p.id ORDER BY slot LIMIT 1) AS image
           FROM catalogue_products p
          WHERE published_at IS NOT NULL
            AND (sku LIKE $1 ESCAPE '\\' OR name LIKE $2 ESCAPE '\\' OR code=upper($3))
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
    const result = await pool.query<Record<string, unknown>>(
      `SELECT id,invoice_number,order_id,channel,customer_name,subtotal_paise,shipping_paise,
        discount_paise,tax_paise,total_paise,created_at,replaces_invoice_id,
        EXISTS (SELECT 1 FROM billing_invoice_corrections c WHERE c.invoice_id=billing_invoices.id
          AND c.kind='void_notice') AS cancelled,
        EXISTS (SELECT 1 FROM billing_invoices r WHERE r.replaces_invoice_id=billing_invoices.id) AS replaced
       FROM billing_invoices ${sellerFilter} ORDER BY created_at DESC,id DESC LIMIT 200`,
      values,
    );
    return reply.header('Cache-Control', 'no-store').send({
      items: result.rows.map((row) => ({
        ...row,
        cancelled: Boolean(row.cancelled),
        replaced: Boolean(row.replaced),
      })),
    });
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
      const row = await readEditRow(pool, request.params.id);
      const blocked = row ? editRule(row, session.user) : null;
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
      const repeated = await pool.one<{ invoice_id: string } & Record<string, unknown>>(
        'SELECT * FROM billing_invoice_corrections WHERE idempotency_key=$1',
        [request.body.idempotencyKey],
      );
      if (repeated) {
        if (repeated.invoice_id !== request.params.id)
          return fail(
            reply,
            409,
            'CORRECTION_KEY_USED',
            'This correction submission key has already been used.',
          );
        return reply.send({ correction: repeated });
      }
      const invoice = await pool.one<{ invoice_number: string }>(
        'SELECT invoice_number FROM billing_invoices WHERE id=$1',
        [request.params.id],
      );
      if (!invoice) return fail(reply, 404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      const invoiceId = request.params.id;
      const kind = request.body.kind;
      const amount = request.body.amountPaise ?? 0;
      try {
        // Two corrections cannot both use up the same remaining amount: the batch re-checks,
        // after inserting, that all credit notes together still fit within the bill total.
        const correction = await withRetries(async (guards) => {
          const totals = (await pool.one<{
            total_paise: number;
            credited: number;
            voided: number;
          }>(
            `SELECT i.total_paise,
               COALESCE((SELECT sum(amount_paise) FROM billing_invoice_corrections
                 WHERE invoice_id=i.id AND kind IN ('credit_note','void_notice')),0) AS credited,
               EXISTS (SELECT 1 FROM billing_invoice_corrections
                 WHERE invoice_id=i.id AND kind='void_notice') AS voided
              FROM billing_invoices i WHERE i.id=$1`,
            [invoiceId],
          ))!;
          const { total_paise: total, credited } = totals;
          if (totals.voided && kind !== 'note')
            throw failure(409, 'INVOICE_VOID', 'This bill is already void.');
          if (kind !== 'note' && amount > total - credited)
            throw failure(
              400,
              'CORRECTION_TOO_LARGE',
              `The amount can be at most ₹${((total - credited) / 100).toFixed(2)}, what is left on this bill.`,
            );
          const sequence = await nextSequence(pool, 'billing_correction_number');
          const number = `${invoice.invoice_number}-C${String(sequence).padStart(4, '0')}`;
          const statements: Statement[] = [];
          if (kind !== 'note')
            statements.push(
              assertThat(
                `NOT EXISTS (SELECT 1 FROM billing_invoice_corrections WHERE invoice_id=?1 AND kind='void_notice')`,
                [invoiceId],
                guards.rule(409, 'INVOICE_VOID', 'This bill is already void.'),
              ),
            );
          const insertAt = statements.length;
          statements.push(
            sql(
              `INSERT INTO billing_invoice_corrections
                (id,idempotency_key,invoice_id,correction_number,kind,reason,amount_paise,created_by,created_at)
               VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) RETURNING *`,
              [
                randomUUID(),
                request.body.idempotencyKey,
                invoiceId,
                number,
                kind,
                request.body.reason.trim(),
                amount,
                session.user.id,
                nowIso(),
              ],
            ),
          );
          if (kind !== 'note')
            statements.push(
              assertThat(
                `(SELECT total_paise FROM billing_invoices WHERE id=?1) >=
                   (SELECT coalesce(sum(amount_paise),0) FROM billing_invoice_corrections
                     WHERE invoice_id=?1 AND kind IN ('credit_note','void_notice'))`,
                [invoiceId],
                guards.rule(
                  400,
                  'CORRECTION_TOO_LARGE',
                  'The amount is more than what is left on this bill.',
                ),
              ),
            );
          statements.push(
            sql(
              `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
               VALUES(?1,?2,'invoice.correction_recorded',?3,?4,?5)`,
              [
                randomUUID(),
                session.user.id,
                invoiceId,
                request.id,
                JSON.stringify({ correctionNumber: number, kind, amountPaise: amount }),
              ],
            ),
          );
          const results = await runBatch(pool, statements);
          return results[insertAt].rows[0];
        });
        return reply.code(201).send({ correction });
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          const prior = await pool.one(
            'SELECT * FROM billing_invoice_corrections WHERE idempotency_key=$1',
            [request.body.idempotencyKey],
          );
          if (prior) return reply.send({ correction: prior });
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
      }
    },
  );

  type IssueSession = NonNullable<Awaited<ReturnType<typeof requireIdentityRole>>>;
  type Line = {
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
  };

  /**
   * Plans one invoice: every read and decision, then the statements that write it. The
   * statements go into one atomic batch (with the cancellation's statements first when a bill
   * is edited) and re-check each piece, the stall and store stock, the set's cars left, the
   * coupon and the order, so a concurrent sale makes the whole batch fail instead of overselling.
   * `restock` is what an edit's cancellation puts back earlier in the same batch.
   */
  async function planIssue(
    guards: Guards,
    b: IssueBody,
    session: IssueSession,
    requestId: string,
    edit?: { replacesInvoiceId: string; reason: string },
    restock?: Restock,
  ): Promise<{ invoiceId: string; statements: Statement[] }> {
    const now = nowIso();
    const catalogueItems = (b.items || []).filter((item) => item.productId);
    const customItems = (b.items || []).filter((item) => !item.productId);
    const rule = await pool.one<SettingsRow>('SELECT * FROM billing_settings WHERE active=1');
    if (!rule) throw failure(503, 'BILLING_NOT_CONFIGURED', 'Billing settings are not active.');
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
    const lines: Line[] = [];
    let coupon: Awaited<ReturnType<typeof priceCoupon>> = null;
    /** Checks and stock changes; they run before the invoice row in the batch. */
    const checks: Statement[] = [];
    /** Pieces to mark sold once each row's net price is known. */
    const unitSales: { productId: string; unitIds: string[]; scanned: boolean; codes: string[] }[] =
      [];
    const setSales: {
      unitId: string;
      code: string;
      quantity: number;
      soldOut: boolean;
      piecesLeft: number;
      line: Line;
    }[] = [];
    const via = b.eventId ? 'event' : 'counter';
    if (b.channel === 'online') {
      const row = await pool.one<Record<string, unknown>>(
        `SELECT o.*,u.name AS customer_name,u.email AS customer_email
           FROM commerce_orders o JOIN identity_users u ON u.id=o.customer_id
          WHERE o.id=$1 AND o.channel='online' AND o.status IN
            ('paid','processing','shipped','out_for_delivery','delivered','refunded')`,
        [b.orderId],
      );
      if (!row) throw failure(404, 'ORDER_NOT_FOUND', 'Paid online order not found.');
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
      const orderItems = await pool.query<{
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
      // The order must still be paid when the invoice is written.
      checks.push(
        assertThat(
          `(SELECT status FROM commerce_orders WHERE id=?1) IN
             ('paid','processing','shipped','out_for_delivery','delivered','refunded')`,
          [orderId],
          guards.rule(404, 'ORDER_NOT_FOUND', 'Paid online order not found.'),
        ),
      );
    } else {
      const fail = failure;
      const pieceItems = catalogueItems.filter((item) => item.pieceSale);
      const stockItems = catalogueItems.filter((item) => !item.pieceSale);
      const ids = [...new Set(catalogueItems.map((item) => item.productId!))];
      const products = ids.length
        ? (
            await pool.query<{
              id: string;
              sku: string;
              name: string;
              price_paise: number;
              available: number;
              serial_tracking: boolean;
              published: number;
            }>(
              `SELECT id,sku,name,price_paise,available,serial_tracking,published_at IS NOT NULL AS published
                 FROM catalogue_products WHERE id IN (SELECT value FROM json_each($1)) ORDER BY id`,
              [ids],
            )
          ).rows
        : [];
      const byId = new Map(products.map((product) => [product.id, product]));
      // A piece with its own SKU label can be sold even before its model is on the website
      // (fresh stock in); without a scanned SKU only published models are on sale.
      for (const item of catalogueItems) {
        const product = byId.get(item.productId!);
        if (!product || (!product.published && !item.unitCodes?.length))
          throw fail(409, 'PRODUCT_UNAVAILABLE', 'A product on this bill is not on sale.');
      }
      if (b.eventId) {
        const event = await pool.one<{ status: string }>('SELECT status FROM events WHERE id=$1', [
          b.eventId,
        ]);
        if (event?.status !== 'live')
          throw fail(409, 'EVENT_NOT_LIVE', 'Sales can be billed only while the event is live.');
        checks.push(
          assertThat(
            `(SELECT status FROM events WHERE id=?1) = 'live'`,
            [b.eventId],
            guards.rule(409, 'EVENT_NOT_LIVE', 'Sales can be billed only while the event is live.'),
          ),
        );
      }
      // Stock as it will be when the batch runs: what is there now plus what an edit's
      // cancellation puts back first.
      const store = new Map(
        products.map((product) => [
          product.id,
          product.available + (restock?.available.get(product.id) ?? 0),
        ]),
      );
      const stall = new Map<string, number>();
      if (b.eventId && ids.length) {
        const rows = await pool.query<{ product_id: string; quantity: number }>(
          `SELECT product_id,quantity FROM event_stock
            WHERE event_id=$1 AND product_id IN (SELECT value FROM json_each($2))`,
          [b.eventId, ids],
        );
        for (const row of rows.rows) stall.set(row.product_id, row.quantity);
        if (restock && restock.eventId === b.eventId)
          for (const [productId, quantity] of restock.stall)
            stall.set(productId, (stall.get(productId) ?? 0) + quantity);
      }
      /** A piece as it will be once an edit's cancellation has put it back. */
      const effective = (unit: UnitRow): UnitRow => {
        const back = restock?.units.get(unit.id);
        if (!back) return unit;
        const revive = back.revive && unit.state === 'sold';
        return {
          ...unit,
          state: revive ? 'available' : unit.state,
          event_id: revive ? restock!.eventId : unit.event_id,
          pieces_left: unit.pieces_left + back.piecesLeft,
        };
      };
      const restoredIds = [...(restock?.units.keys() ?? [])];
      const eventTaken = new Map<string, number>();
      /** Takes stock of a model from the event stall or the store, with its history row. */
      const take = (productId: string, quantity: number, name: string, key: string) => {
        if (b.eventId) {
          const left = stall.get(productId) ?? 0;
          const message = `Only ${left} × ${name} at this event.`;
          if (left < quantity) throw fail(409, 'INSUFFICIENT_STOCK', message);
          stall.set(productId, left - quantity);
          checks.push(
            sql(
              'UPDATE event_stock SET quantity=quantity-?3 WHERE event_id=?1 AND product_id=?2 AND quantity>=?3',
              [b.eventId, productId, quantity],
            ),
            assertChanges(1, guards.rule(409, 'INSUFFICIENT_STOCK', message)),
          );
          eventTaken.set(productId, (eventTaken.get(productId) ?? 0) + quantity);
        } else {
          const left = store.get(productId) ?? 0;
          const message = `${name} does not have enough stock.`;
          if (left < quantity) throw fail(409, 'INSUFFICIENT_STOCK', message);
          store.set(productId, left - quantity);
          checks.push(
            sql(
              `UPDATE catalogue_products SET available=available-?2,updated_at=?3
                WHERE id=?1 AND available>=?2`,
              [productId, quantity, now],
            ),
            assertChanges(1, guards.rule(409, 'INSUFFICIENT_STOCK', message)),
            sql(
              `INSERT INTO inventory_movements
                (id,product_id,delta,after_available,reason,source_key,actor_id,created_at)
               VALUES(?1,?2,?3,(SELECT available FROM catalogue_products WHERE id=?2),
                 'Offline invoice sale',?4,?5,?6)`,
              [
                randomUUID(),
                productId,
                -quantity,
                `invoice:${invoiceId}:${key}`,
                session.user.id,
                now,
              ],
            ),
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
        let scanned: UnitRow[] = [];
        if (group.codes.length) {
          // Sell exactly the pieces scanned, so the label in the customer's hand matches the
          // piece marked sold. A piece at an event sells only at that event, and vice versa.
          scanned = (
            await pool.query<UnitRow>(
              `SELECT ${unitColumns} FROM catalogue_codes c
                 JOIN inventory_units u ON u.id=c.unit_id
                WHERE c.code IN (SELECT value FROM json_each($1)) AND u.product_id=$2
                ORDER BY u.id`,
              [group.codes, product.id],
            )
          ).rows.map(effective);
          const unavailable = scanned.filter(
            (unit) => unit.state !== 'available' || (unit.event_id ?? null) !== (b.eventId ?? null),
          );
          if (scanned.length !== group.codes.length || unavailable.length)
            throw fail(
              409,
              'UNIT_NOT_AVAILABLE',
              unavailable.length
                ? `${unavailable.map((unit) => unit.code).join(', ')} is no longer available${b.eventId ? ' at this event' : ''}.`
                : `A scanned label does not belong to ${product.name}.`,
            );
        }
        take(product.id, group.quantity, product.name, product.id);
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
        // Without scanned labels the cheapest whole pieces go first, as before.
        const sold = group.codes.length
          ? [...new Map(scanned.map((unit) => [unit.id, unit])).values()]
          : (
              await pool.query<UnitRow>(
                `SELECT ${unitColumns} FROM inventory_units u
                  WHERE u.product_id=$1
                    AND ((u.state='available' AND u.event_id IS $2 AND u.pieces_left=u.pieces_total)
                      OR u.id IN (SELECT value FROM json_each($3)))
                  ORDER BY u.sticker_price_paise IS NULL,u.sticker_price_paise,u.created_at,u.id
                  LIMIT $4`,
                [product.id, b.eventId ?? null, restoredIds, group.quantity + restoredIds.length],
              )
            ).rows
              .map(effective)
              .filter(
                (unit) =>
                  unit.state === 'available' &&
                  (unit.event_id ?? null) === (b.eventId ?? null) &&
                  unit.pieces_left === unit.pieces_total,
              )
              .slice(0, group.quantity);
        if (sold.length !== group.quantity)
          throw fail(
            409,
            'SERIAL_STOCK_MISMATCH',
            `${product.name} serial inventory needs reconciliation.`,
          );
        unitSales.push({
          productId: product.id,
          unitIds: sold.map((unit) => unit.id),
          scanned: group.codes.length > 0,
          codes: sold.map((unit) => unit.code),
        });
        // Each piece is its own row of the bill at its own sticker price, in the order scanned.
        const order = (code: string) => {
          const at = group.codes.indexOf(code);
          return at < 0 ? Number.MAX_SAFE_INTEGER : at;
        };
        for (const [index, unit] of [...sold]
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
        const found = await pool.one<UnitRow>(
          `SELECT ${unitColumns} FROM catalogue_codes c JOIN inventory_units u ON u.id=c.unit_id
            WHERE c.code=$1 AND u.product_id=$2`,
          [code, product.id],
        );
        const unit = found ? effective(found) : null;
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
        if (soldOut) take(product.id, 1, product.name, `${product.id}:set:${unit.code}`);
        const line: Line = {
          productId: product.id,
          sku: unit.code,
          name: `${product.name} · ${item.quantity} car${item.quantity === 1 ? '' : 's'} from a set of ${unit.pieces_total}`,
          quantity: item.quantity,
          unitPricePaise: item.unitPricePaise!,
          discountPaise: item.discountPaise ?? 0,
          hsn: item.hsn || '',
          units: [{ id: unit.id, serialCode: unit.serial_code, pieces: item.quantity }],
        };
        lines.push(line);
        setSales.push({
          unitId: unit.id,
          code,
          quantity: item.quantity,
          soldOut,
          piecesLeft: unit.pieces_left,
          line,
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
        coupon = await priceCoupon(
          pool,
          b.couponCode,
          afterRows,
          customerPhone,
          true,
          restock?.invoiceId ?? null,
        );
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
      const biggest = lines.reduce<Line | null>(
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
        throw failure(
          400,
          'PAYMENT_TOTAL_MISMATCH',
          `The payments add up to ₹${(paid / 100).toFixed(2)} but the bill total is ₹${(totalPaise / 100).toFixed(2)}.`,
        );
      paymentMethod = b.payments.length === 1 ? b.payments[0].method : 'split';
    }

    // Everything is decided: take the number (like a PostgreSQL sequence, a failed bill skips
    // one) and write the bill.
    const sequence = await nextSequence(pool, 'billing_invoice_number');
    const invoiceNumber = `${rule.invoice_prefix}-${new Date(now).getUTCFullYear()}-${String(sequence).padStart(6, '0')}`;
    const statements: Statement[] = [...checks];
    // Each piece keeps what it really sold for after every discount; the stock sheet's profit
    // per SKU reads this. The sale is conditional on the piece still being on sale where this
    // bill is (store or this event), and the batch fails unless every piece changed.
    const netByUnit = new Map<string, number | null>();
    for (const line of lines)
      for (const unit of line.units ?? [])
        netByUnit.set(unit.id, line.units!.length === 1 ? (line.netPaise ?? null) : null);
    for (const sale of unitSales) {
      statements.push(
        sql(
          `UPDATE inventory_units SET state='sold',sold_at=?1,sale_reference=?2,sold_via=?3,
             sold_price_paise=(SELECT json_extract(value,'$[1]') FROM json_each(?4)
                                WHERE json_extract(value,'$[0]')=inventory_units.id)
            WHERE id IN (SELECT json_extract(value,'$[0]') FROM json_each(?4))
              AND product_id=?5 AND state='available' AND event_id IS ?6
              ${sale.scanned ? '' : 'AND pieces_left=pieces_total'}`,
          [
            now,
            invoiceNumber,
            via,
            sale.unitIds.map((id) => [id, netByUnit.get(id) ?? null]),
            sale.productId,
            b.eventId ?? null,
          ],
        ),
        assertChanges(
          sale.unitIds.length,
          sale.scanned
            ? guards.rule(
                409,
                'UNIT_NOT_AVAILABLE',
                `${sale.codes.join(', ')} is no longer available${b.eventId ? ' at this event' : ''}.`,
              )
            : guards.rule(
                409,
                'SERIAL_STOCK_MISMATCH',
                'A piece on this bill was just sold. Try again.',
              ),
        ),
      );
    }
    // A set collects the money for its single cars until its last one goes; its cars left can
    // never go below zero or be sold twice (the count is re-checked in the batch).
    for (const sale of setSales) {
      const net = sale.line.netPaise ?? 0;
      const changed = guards.rule(
        409,
        'PIECES_LEFT',
        `The cars left in set ${sale.code} changed at the same moment. Check the set and try again.`,
      );
      statements.push(
        sale.soldOut
          ? sql(
              `UPDATE inventory_units SET pieces_left=0,state='sold',sold_at=?2,sale_reference=?3,sold_via=?4,
                 pieces_sold_paise=pieces_sold_paise+?5,sold_price_paise=pieces_sold_paise+?5
                WHERE id=?1 AND state='available' AND event_id IS ?6 AND pieces_left=?7`,
              [sale.unitId, now, invoiceNumber, via, net, b.eventId ?? null, sale.piecesLeft],
            )
          : sql(
              `UPDATE inventory_units SET pieces_left=pieces_left-?2,
                 pieces_sold_paise=pieces_sold_paise+?3,sold_price_paise=NULL
                WHERE id=?1 AND state='available' AND event_id IS ?4 AND pieces_left>?2`,
              [sale.unitId, sale.quantity, net, b.eventId ?? null],
            ),
        assertChanges(1, changed),
      );
    }
    statements.push(
      sql(
        `INSERT INTO billing_invoices
          (id,idempotency_key,invoice_number,order_id,customer_id,channel,customer_name,customer_email,
           customer_phone,subtotal_paise,shipping_paise,discount_paise,tax_paise,total_paise,
           settings_snapshot,created_by,customer_address,payment_method,note,event_id,replaces_invoice_id,edit_reason,
           coupon_code,coupon_discount_paise,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
        [
          invoiceId,
          b.idempotencyKey,
          invoiceNumber,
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
          now,
        ],
      ),
    );
    if (coupon) statements.push(...couponStatements(guards, invoiceId, coupon, customerPhone, now));
    for (const sale of eventSales)
      statements.push(
        sql(
          `INSERT INTO event_movements(id,event_id,product_id,kind,quantity,invoice_id,source_key,actor_id,created_at)
           VALUES(?1,?2,?3,'sold',?4,?5,?6,?7,?8)`,
          [
            randomUUID(),
            b.eventId,
            sale.productId,
            sale.quantity,
            invoiceId,
            `invoice:${invoiceId}:${sale.productId}`,
            session.user.id,
            now,
          ],
        ),
      );
    for (const [position, line] of lines.entries()) {
      const invoiceItemId = randomUUID();
      statements.push(
        sql(
          `INSERT INTO billing_invoice_items
            (id,invoice_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise,hsn,discount_paise,position)
           VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`,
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
        ),
      );
      if (line.orderItemId)
        statements.push(
          sql(
            `INSERT INTO billing_invoice_item_units(invoice_item_id,unit_id,serial_code)
             SELECT ?1,unit_id,serial_code FROM commerce_order_item_units WHERE order_item_id=?2`,
            [invoiceItemId, line.orderItemId],
          ),
        );
      for (const unit of line.units || [])
        statements.push(
          sql(
            `INSERT INTO billing_invoice_item_units(invoice_item_id,unit_id,serial_code,pieces,net_paise)
             VALUES(?1,?2,?3,?4,?5)`,
            [
              invoiceItemId,
              unit.id,
              unit.serialCode,
              unit.pieces ?? null,
              line.units!.length === 1 ? (line.netPaise ?? null) : null,
            ],
          ),
        );
    }
    for (const [index, tender] of tenders.entries())
      statements.push(
        sql(
          `INSERT INTO billing_invoice_payments(id,invoice_id,method,amount_paise,reference,position,created_at)
           VALUES(?1,?2,?3,?4,?5,?6,?7)`,
          [
            randomUUID(),
            invoiceId,
            tender.method,
            tender.amountPaise,
            tender.reference?.trim() || '',
            index + 1,
            now,
          ],
        ),
      );
    statements.push(
      sql(
        'INSERT INTO billing_tally_jobs(id,invoice_id,created_at,available_at) VALUES(?1,?2,?3,?3)',
        [randomUUID(), invoiceId, now],
      ),
      sql(
        `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,created_at)
         VALUES(?1,?2,'invoice.issued',?3,?4,?5)`,
        [randomUUID(), session.user.id, invoiceId, requestId, now],
      ),
    );
    return { invoiceId, statements };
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
      const repeated = await pool.one<{ id: string; created_by: string }>(
        'SELECT id,created_by FROM billing_invoices WHERE idempotency_key=$1',
        [b.idempotencyKey],
      );
      if (repeated) {
        if (session.user.role === 'seller' && repeated.created_by !== session.user.id)
          return fail(reply, 409, 'INVOICE_EXISTS', 'This submission key has already been used.');
        return reply.send({ invoice: await invoiceDetail(pool, repeated.id) });
      }
      const invalid = checkBill(b, session.user.role);
      if (invalid) return fail(reply, invalid.status, invalid.code, invalid.message);
      try {
        const invoiceId = await withRetries(async (guards) => {
          const plan = await planIssue(guards, b, session, request.id);
          await runBatch(pool, plan.statements);
          return plan.invoiceId;
        });
        return reply.code(201).send({ invoice: await invoiceDetail(pool, invoiceId) });
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          const prior = await pool.one<{ id: string; created_by: string }>(
            'SELECT id,created_by FROM billing_invoices WHERE idempotency_key=$1 OR order_id=$2',
            [b.idempotencyKey, b.orderId || null],
          );
          if (prior && session.user.role === 'seller' && prior.created_by !== session.user.id)
            return fail(reply, 409, 'INVOICE_EXISTS', 'This submission key has already been used.');
          const existing = prior ? await invoiceDetail(pool, prior.id) : null;
          if (existing) return reply.send({ invoice: existing });
          return fail(reply, 409, 'INVOICE_EXISTS', 'This invoice was already issued.');
        }
        const known = error as Error & { httpStatus?: number; publicCode?: string };
        if (known.httpStatus)
          return fail(reply, known.httpStatus, known.publicCode || 'BILLING_FAILED', known.message);
        request.log.error({ err: error }, 'Invoice creation failed');
        return fail(reply, 503, 'BILLING_UNAVAILABLE', 'Billing is temporarily unavailable.');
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
        `UPDATE billing_tally_jobs SET status='pending',available_at=$2,last_error=NULL,
          lease_until=NULL,lease_owner=NULL WHERE id=$1 AND status='failed' RETURNING *`,
        [request.params.id, nowIso()],
      );
      return result.rows.length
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
      const now = new Date();
      // One statement picks and leases the jobs. D1 runs one write at a time, so two connectors
      // calling together can never lease the same job while its lease is live.
      const claimed = await pool.query<{
        id: string;
        invoice_id: string;
        correction_id: string | null;
      }>(
        `UPDATE billing_tally_jobs SET status='processing',attempts=attempts+1,
          lease_until=$2,lease_owner=$1
         WHERE id IN (
           SELECT id FROM billing_tally_jobs
            WHERE (status='pending' AND available_at<=$3)
               OR (status='processing' AND lease_until<$3)
            ORDER BY created_at LIMIT 20
         ) RETURNING id,invoice_id,correction_id`,
        [leaseToken, new Date(now.getTime() + 5 * 60_000).toISOString(), now.toISOString()],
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
        const row = (await pool.one<Record<string, unknown>>(
          `SELECT c.correction_number,c.kind,c.reason,c.amount_paise,c.created_at,
             (SELECT json_group_array(json_object('sku',i.sku,'name',i.name,'quantity',l.quantity,
               'unitPricePaise',i.unit_price_paise,'restockedTo',l.restocked_to))
               FROM billing_correction_lines l JOIN billing_invoice_items i ON i.id=l.invoice_item_id
              WHERE l.correction_id=c.id) AS lines
             FROM billing_invoice_corrections c WHERE c.id=$1`,
          [job.correction_id],
        ))!;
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
              lines: parseJson(row.lines) ?? [],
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
      const now = new Date();
      let result;
      try {
        // Only the current lease holder can finish a job (the WHERE re-checks the lease).
        result = await pool.query(
          `UPDATE billing_tally_jobs SET status=$3,lease_until=NULL,lease_owner=NULL,
            external_id=CASE WHEN $2 THEN $4 ELSE external_id END,
            last_error=CASE WHEN $2 THEN NULL ELSE $5 END,
            sent_at=CASE WHEN $2 THEN $7 ELSE sent_at END,
            available_at=CASE WHEN $2 THEN available_at ELSE $8 END
           WHERE id=$1 AND status='processing' AND lease_owner=$6 RETURNING *`,
          [
            request.params.id,
            b.success,
            b.success ? 'sent' : 'failed',
            b.externalId?.trim() || null,
            b.errorCode || 'tally_rejected',
            b.leaseToken,
            now.toISOString(),
            new Date(now.getTime() + 5 * 60_000).toISOString(),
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
      return result.rows.length
        ? { job: result.rows[0] }
        : fail(reply, 409, 'LEASE_INVALID', 'This job lease is no longer active.');
    },
  );

  /**
   * Plans the cancellation of an issued counter bill: a credit note for what is left on it,
   * every item put back where it came from (the event stall while that event is open,
   * otherwise the store), its units available again, and a Tally job for the note. The first
   * statement re-checks that the bill is still open, so a cancel racing an edit (or another
   * cancel) of the same bill fails as a whole.
   */
  async function planCancel(
    guards: Guards,
    invoice: EditRow,
    reason: string,
    actorId: string,
    requestId: string,
  ): Promise<{ statements: Statement[]; restock: Restock; correctionNumber: string }> {
    const now = nowIso();
    const event = invoice.event_id
      ? await pool.one<{ status: string }>('SELECT status FROM events WHERE id=$1', [
          invoice.event_id,
        ])
      : null;
    const toStall = Boolean(invoice.event_id && event?.status !== 'closed');
    const restoreTo = toStall ? invoice.event_id : null;
    const items = (
      await pool.query<{ id: string; product_id: string | null; quantity: number }>(
        `SELECT id,product_id,quantity FROM billing_invoice_items WHERE invoice_id=$1
          ORDER BY product_id IS NULL,product_id,id`,
        [invoice.id],
      )
    ).rows;
    const units = (
      await pool.query<{
        invoice_item_id: string;
        unit_id: string;
        pieces: number | null;
        net_paise: number | null;
        state: string;
      }>(
        `SELECT iu.invoice_item_id,iu.unit_id,iu.pieces,iu.net_paise,u.state
           FROM billing_invoice_item_units iu
           JOIN billing_invoice_items i ON i.id=iu.invoice_item_id
           JOIN inventory_units u ON u.id=iu.unit_id
          WHERE i.invoice_id=$1`,
        [invoice.id],
      )
    ).rows;
    const correctionId = randomUUID();
    const sequence = await nextSequence(pool, 'billing_correction_number');
    const number = `${invoice.invoice_number}-C${String(sequence).padStart(4, '0')}`;
    const restock: Restock = {
      invoiceId: invoice.id,
      eventId: restoreTo,
      units: new Map(),
      available: new Map(),
      stall: new Map(),
    };
    const add = (map: Map<string, number>, key: string, quantity: number) =>
      map.set(key, (map.get(key) ?? 0) + quantity);
    const statements: Statement[] = [
      assertThat(
        `NOT EXISTS (SELECT 1 FROM billing_invoice_corrections WHERE invoice_id=?1 AND kind='void_notice')
           AND NOT EXISTS (SELECT 1 FROM billing_invoices WHERE replaces_invoice_id=?1)`,
        [invoice.id],
        guards.rule(409, 'INVOICE_CLOSED', 'This bill was already cancelled or replaced.'),
      ),
      // The credit note is for what is left on the bill when the batch runs.
      sql(
        `INSERT INTO billing_invoice_corrections
          (id,idempotency_key,invoice_id,correction_number,kind,reason,amount_paise,created_by,created_at)
         VALUES(?1,?2,?3,?4,'void_notice',?5,
           max(0,(SELECT total_paise FROM billing_invoices WHERE id=?3)
             - coalesce((SELECT sum(amount_paise) FROM billing_invoice_corrections
                 WHERE invoice_id=?3 AND kind IN ('credit_note','void_notice')),0)),
           ?6,?7)`,
        [correctionId, randomUUID(), invoice.id, number, reason, actorId, now],
      ),
    ];
    const correctionLines: [string, number, string][] = [];
    const movementReason = `Bill ${invoice.invoice_number} cancelled: ${reason}`.slice(0, 500);
    for (const item of items) {
      let restockedTo: 'store' | 'event' | 'none' = 'none';
      if (item.product_id) {
        const mine = units.filter((unit) => unit.invoice_item_id === item.id);
        // Single cars from a set go back into the set; the set itself comes back into stock
        // only if it is sold out now (this bill or a later one sold its last car). That is
        // decided inside the batch from the set's state, so it is right even if another bill
        // changed the set in the meantime.
        const set = mine.find((unit) => unit.pieces !== null);
        if (set) {
          const soldOut = `(SELECT state FROM inventory_units WHERE id=?3)='sold'`;
          if (toStall)
            statements.push(
              sql(
                `INSERT INTO event_stock(event_id,product_id,quantity) SELECT ?1,?2,1 WHERE ${soldOut}
                 ON CONFLICT (event_id,product_id) DO UPDATE SET quantity=event_stock.quantity+1`,
                [invoice.event_id, item.product_id, set.unit_id],
              ),
            );
          else
            statements.push(
              sql(
                `UPDATE catalogue_products SET available=available+1,updated_at=?2
                  WHERE id=?1 AND ${soldOut}`,
                [item.product_id, now, set.unit_id],
              ),
              sql(
                `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id,created_at)
                 SELECT ?1,?2,1,(SELECT available FROM catalogue_products WHERE id=?2),?4,?5,?6,?7
                  WHERE (SELECT state FROM inventory_units WHERE id=?3)='sold'`,
                [
                  randomUUID(),
                  item.product_id,
                  set.unit_id,
                  movementReason,
                  `void:${correctionId}:${item.id}`,
                  actorId,
                  now,
                ],
              ),
            );
          statements.push(
            sql(
              `UPDATE inventory_units SET pieces_left=pieces_left+?2,
                  pieces_sold_paise=max(0,pieces_sold_paise-?3),
                  sold_at=CASE WHEN state='sold' THEN NULL ELSE sold_at END,
                  sale_reference=CASE WHEN state='sold' THEN NULL ELSE sale_reference END,
                  event_id=CASE WHEN state='sold' THEN ?4 ELSE event_id END,
                  state=CASE WHEN state='sold' THEN 'available' ELSE state END
                WHERE id=?1`,
              [set.unit_id, set.pieces, set.net_paise ?? 0, restoreTo],
            ),
          );
          restock.units.set(set.unit_id, { revive: true, piecesLeft: set.pieces! });
          if (set.state === 'sold')
            add(toStall ? restock.stall : restock.available, item.product_id, 1);
          restockedTo = toStall ? 'event' : 'store';
          correctionLines.push([item.id, item.quantity, restockedTo]);
          continue;
        }
        if (toStall) {
          restockedTo = 'event';
          statements.push(
            sql(
              `INSERT INTO event_stock(event_id,product_id,quantity) VALUES(?1,?2,?3)
               ON CONFLICT (event_id,product_id) DO UPDATE SET quantity=event_stock.quantity+excluded.quantity`,
              [invoice.event_id, item.product_id, item.quantity],
            ),
            sql(
              `INSERT INTO event_movements(id,event_id,product_id,kind,quantity,reason,invoice_id,source_key,actor_id,created_at)
               VALUES(?1,?2,?3,'returned',?4,?5,?6,?7,?8,?9)`,
              [
                randomUUID(),
                invoice.event_id,
                item.product_id,
                item.quantity,
                `Bill ${invoice.invoice_number} cancelled`,
                invoice.id,
                `void:${correctionId}:${item.id}`,
                actorId,
                now,
              ],
            ),
          );
          add(restock.stall, item.product_id, item.quantity);
        } else {
          restockedTo = 'store';
          statements.push(
            sql('UPDATE catalogue_products SET available=available+?2,updated_at=?3 WHERE id=?1', [
              item.product_id,
              item.quantity,
              now,
            ]),
            sql(
              `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id,created_at)
               VALUES(?1,?2,?3,(SELECT available FROM catalogue_products WHERE id=?2),?4,?5,?6,?7)`,
              [
                randomUUID(),
                item.product_id,
                item.quantity,
                movementReason,
                `void:${correctionId}:${item.id}`,
                actorId,
                now,
              ],
            ),
          );
          add(restock.available, item.product_id, item.quantity);
        }
        if (mine.length) {
          statements.push(
            sql(
              `UPDATE inventory_units SET state='available',sold_at=NULL,sale_reference=NULL,event_id=?2
                WHERE id IN (SELECT unit_id FROM billing_invoice_item_units
                              WHERE invoice_item_id=?1 AND unit_id IS NOT NULL)
                  AND state='sold'`,
              [item.id, restoreTo],
            ),
          );
          for (const unit of mine) restock.units.set(unit.unit_id, { revive: true, piecesLeft: 0 });
        }
      }
      correctionLines.push([item.id, item.quantity, restockedTo]);
    }
    if (correctionLines.length)
      statements.push(
        sql(
          `INSERT INTO billing_correction_lines(correction_id,invoice_item_id,quantity,restocked_to)
           SELECT ?1,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]')
             FROM json_each(?2)`,
          [correctionId, correctionLines],
        ),
      );
    statements.push(
      // A coupon used on a cancelled bill can be used again.
      sql('DELETE FROM billing_coupon_uses WHERE invoice_id=?1', [invoice.id]),
      sql(
        'INSERT INTO billing_tally_jobs(id,invoice_id,correction_id,created_at,available_at) VALUES(?1,?2,?3,?4,?4)',
        [randomUUID(), invoice.id, correctionId, now],
      ),
      sql(
        `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata,created_at)
         VALUES(?1,?2,'invoice.cancelled',?3,?4,?5,?6)`,
        [
          randomUUID(),
          actorId,
          invoice.id,
          requestId,
          JSON.stringify({ correctionNumber: number, reason }),
          now,
        ],
      ),
    );
    return { statements, restock, correctionNumber: number };
  }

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
      try {
        await withRetries(async (guards) => {
          const row = await readEditRow(pool, request.params.id);
          if (!row) throw failure(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
          const blocked = editRule(row, session.user);
          if (blocked) throw failure(blocked.status, blocked.code, blocked.message);
          const plan = await planCancel(
            guards,
            row,
            request.body.reason.trim(),
            session.user.id,
            request.id,
          );
          await runBatch(pool, plan.statements);
        });
      } catch (error) {
        const known = error as Error & { httpStatus?: number; publicCode?: string };
        if (known.httpStatus)
          return fail(reply, known.httpStatus, known.publicCode!, known.message);
        throw error;
      }
      return reply.code(201).send({ invoice: await invoiceDetail(pool, request.params.id) });
    },
  );

  app.post<{
    Params: { id: string };
    Body: Omit<IssueBody, 'channel' | 'orderId' | 'eventId'> & { reason: string };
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
      // number is issued, in one atomic batch, so a failed replacement leaves the original intact.
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const { reason, ...bill } = request.body;
      const findRepeat = () =>
        pool.one<{ id: string }>(
          'SELECT id FROM billing_invoices WHERE idempotency_key=$1 AND replaces_invoice_id=$2',
          [bill.idempotencyKey, request.params.id],
        );
      const repeated = await findRepeat();
      if (repeated) return reply.send({ invoice: await invoiceDetail(pool, repeated.id) });
      let replacementId: string;
      try {
        replacementId = await withRetries(async (guards) => {
          const row = await readEditRow(pool, request.params.id);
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
          const cancel = await planCancel(
            guards,
            row,
            `Edited: ${reason.trim()}`,
            session.user.id,
            request.id,
          );
          const plan = await planIssue(
            guards,
            issue,
            session,
            request.id,
            { replacesInvoiceId: row.id, reason: reason.trim() },
            cancel.restock,
          );
          await runBatch(pool, [...cancel.statements, ...plan.statements]);
          return plan.invoiceId;
        });
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          const prior = await findRepeat();
          if (prior) return reply.send({ invoice: await invoiceDetail(pool, prior.id) });
          return fail(reply, 409, 'INVOICE_CLOSED', 'This bill was already cancelled or replaced.');
        }
        const known = error as Error & { httpStatus?: number; publicCode?: string };
        if (known.httpStatus)
          return fail(reply, known.httpStatus, known.publicCode!, known.message);
        throw error;
      }
      return reply.code(201).send({ invoice: await invoiceDetail(pool, replacementId) });
    },
  );
}
