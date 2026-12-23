import type { Invoice } from '../api';

/** A catalogue hit from /billing/products (a model, or one scanned numbered car). */
export type BillingProduct = {
  id: string;
  sku: string;
  barcode: string;
  name: string;
  brand: string;
  series: string;
  pricePaise: number;
  available: number;
  serialTracking: boolean;
  scannedUnitId?: string;
  scannedSerialCode?: string;
  scannedUnitState?: string;
  scannedEventId?: string | null;
};

export type SheetColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};

/** Everything the sheet needs from a saved invoice, beyond the shared Invoice type. */
export type SavedItem = Invoice['items'][number] & {
  custom_fields?: Record<string, string>;
  serial_tracking?: boolean;
};
export type SavedInvoice = Omit<Invoice, 'items' | 'revisions'> & {
  bill_date: string;
  coupon_code: string;
  coupon_discount_paise: number;
  items: SavedItem[];
  revisions?: RevisionEntry[];
};
export type RevisionEntry = {
  revision: number;
  reason: string;
  settled_delta_paise: number;
  accounting_review: boolean;
  created_at: string;
  created_by_name: string | null;
  previous?: {
    invoice_number: string | null;
    bill_date: string | null;
    customer_name: string | null;
    customer_phone: string | null;
    coupon_code: string | null;
    payment_method: string | null;
    payment_breakdown: { cash: number; upi: number; card: number } | null;
    total_paise: number | null;
    items: {
      sku: string;
      name: string;
      quantity: number;
      unit_price_paise: number;
      line_discount_paise: number;
    }[];
  };
};

export type Row = {
  key: string;
  productId: string | null;
  sku: string;
  name: string;
  qty: string;
  price: string;
  disc: string;
  hsn: string;
  serials: string[];
  tracked: boolean;
  stock: number | null;
  custom: Record<string, string>;
};
export type Head = {
  invoiceNumber: string;
  date: string;
  name: string;
  phone: string;
  email: string;
  address: string;
  note: string;
  shipping: string;
};
export type Pay = { cash: string; upi: string; card: string };
export type SheetState = {
  head: Head;
  rows: Row[];
  coupon: string;
  couponAmount: string;
  pay: Pay;
  bank: boolean;
  /** Which payment box follows the grand total (a single-mode bill), if any. */
  follow: keyof Pay | null;
};

export const newKey = () => crypto.randomUUID();
export const blankRow = (): Row => ({
  key: newKey(),
  productId: null,
  sku: '',
  name: '',
  qty: '',
  price: '',
  disc: '',
  hsn: '',
  serials: [],
  tracked: false,
  stock: null,
  custom: {},
});
export const blankRows = (count = 5) => Array.from({ length: count }, blankRow);
export const todayIst = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });
export const emptyHead = (): Head => ({
  invoiceNumber: '',
  date: todayIst(),
  name: '',
  phone: '',
  email: '',
  address: '',
  note: '',
  shipping: '',
});
export const emptyState = (): SheetState => ({
  head: emptyHead(),
  rows: blankRows(),
  coupon: '',
  couponAmount: '',
  pay: { cash: '', upi: '', card: '' },
  bank: false,
  follow: null,
});

const cleanMoney = (value: string) => value.replace(/[₹,\s]|rs\.?/gi, '');
export const moneyOk = (value: string) =>
  value.trim() === '' || /^\d*\.?\d{0,2}$/.test(cleanMoney(value));
export const toPaise = (value: string) => {
  const n = Number(cleanMoney(value) || 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
export const rupees = (paise: number) => (paise ? String(paise / 100) : '');
export const hasItem = (row: Row) => Boolean(row.productId || row.name.trim() || row.sku.trim());
export const rowTouched = (row: Row) =>
  hasItem(row) ||
  Boolean(row.qty.trim() || row.price.trim() || row.disc.trim() || row.hsn.trim()) ||
  row.serials.length > 0 ||
  Object.values(row.custom).some((v) => v.trim());
/** A blank quantity on a row with a product means one piece. */
export const rowQty = (row: Row) => {
  const text = row.qty.trim();
  if (!text) return hasItem(row) ? 1 : 0;
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 ? n : 0;
};

export function rowAmounts(row: Row) {
  const qty = rowQty(row);
  const price = toPaise(row.price);
  const disc = toPaise(row.disc);
  const gross = price * qty;
  return { qty, price, disc, gross, net: Math.max(0, gross - disc) };
}

export function totals(state: SheetState, taxBps: number) {
  const rows = state.rows.filter(rowTouched).map(rowAmounts);
  const subtotal = rows.reduce((sum, r) => sum + r.gross, 0);
  const rowDiscount = rows.reduce((sum, r) => sum + r.disc, 0);
  const coupon = toPaise(state.couponAmount);
  const discount = rowDiscount + coupon;
  const shipping = toPaise(state.head.shipping);
  const tax = Math.max(0, Math.floor(((subtotal - discount) * taxBps) / 10000));
  return {
    subtotal,
    rowDiscount,
    coupon,
    discount,
    shipping,
    tax,
    total: subtotal - discount + tax + shipping,
    pieces: rows.reduce((sum, r) => sum + r.qty, 0),
  };
}

export type PaymentChoice = {
  method: '' | 'cash' | 'upi' | 'card' | 'bank_transfer' | 'split';
  breakdown?: { cash: number; upi: number; card: number };
  paid: number;
  /** total - paid when amounts were entered; null when nothing was entered. */
  diff: number | null;
};
export function resolvePayment(state: SheetState, total: number): PaymentChoice {
  const amounts = {
    cash: toPaise(state.pay.cash),
    upi: toPaise(state.pay.upi),
    card: toPaise(state.pay.card),
  };
  const used = (Object.keys(amounts) as (keyof Pay)[]).filter((m) => amounts[m] > 0);
  const paid = amounts.cash + amounts.upi + amounts.card;
  if (!used.length) return { method: state.bank ? 'bank_transfer' : '', paid: 0, diff: null };
  if (used.length === 1) return { method: used[0], paid, diff: total - paid };
  return { method: 'split', breakdown: amounts, paid, diff: total - paid };
}

export type Problem = { row?: number; message: string };
export type Built = {
  items: Record<string, unknown>[];
  problems: Problem[];
  needsScan: { row: number; need: number }[];
};

/** Turns the filled rows into API items and says what is wrong with them, row by row. */
export function buildItems(
  state: SheetState,
  options: { manager: boolean; event: boolean; columns: SheetColumn[] },
): Built {
  const problems: Problem[] = [];
  const needsScan: Built['needsScan'] = [];
  const merged = new Map<string, Row & { at: number }>();
  const ordered: (Row & { at: number })[] = [];
  state.rows.forEach((row, index) => {
    if (!rowTouched(row)) return;
    const at = index + 1;
    if (row.productId && merged.has(row.productId)) {
      const first = merged.get(row.productId)!;
      if (toPaise(first.price) !== toPaise(row.price))
        problems.push({
          row: at,
          message: `Rows ${first.at} and ${at} are the same product with different prices. Use one row.`,
        });
      first.qty = String(rowQty(first) + rowQty(row));
      first.disc = rupees(toPaise(first.disc) + toPaise(row.disc));
      first.serials = [...first.serials, ...row.serials];
      return;
    }
    const copy = { ...row, at };
    ordered.push(copy);
    if (row.productId) merged.set(row.productId, copy);
  });
  const items = ordered.map((row) => {
    const at = row.at;
    const qty = rowQty(row);
    if (!hasItem(row)) problems.push({ row: at, message: `Row ${at}: add a SKU or product name.` });
    else if (!row.productId && !options.manager)
      problems.push({
        row: at,
        message: `Row ${at}: “${row.sku || row.name}” is not in the catalogue.`,
      });
    else if (!row.productId && options.event)
      problems.push({ row: at, message: `Row ${at}: event bills use catalogue products only.` });
    if (!qty)
      problems.push({ row: at, message: `Row ${at}: quantity must be a whole number, 1 or more.` });
    if (qty > 100) problems.push({ row: at, message: `Row ${at}: at most 100 pieces on a row.` });
    if (!moneyOk(row.price) || !moneyOk(row.disc))
      problems.push({
        row: at,
        message: `Row ${at}: price and discount must be amounts like 250 or 99.50.`,
      });
    if (!row.productId && !row.price.trim())
      problems.push({
        row: at,
        message: `Row ${at}: give a price for an item that is not in the catalogue.`,
      });
    if (toPaise(row.disc) > toPaise(row.price) * qty)
      problems.push({ row: at, message: `Row ${at}: the discount is more than the price.` });
    if (row.tracked && row.serials.length !== qty) {
      problems.push({
        row: at,
        message: `Row ${at}: ${row.name || row.sku} needs ${qty} numbered car${qty === 1 ? '' : 's'}; ${row.serials.length} chosen.`,
      });
      needsScan.push({ row: at, need: qty - row.serials.length });
    }
    const custom = Object.fromEntries(
      options.columns
        .map((c) => [c.id, (row.custom[c.id] ?? '').trim()] as const)
        .filter(([, v]) => v),
    );
    const base: Record<string, unknown> = {
      quantity: qty || 1,
      ...(row.hsn.trim() ? { hsn: row.hsn.trim() } : {}),
      ...(Object.keys(custom).length ? { customFields: custom } : {}),
      ...(row.serials.length ? { serialCodes: row.serials } : {}),
    };
    if (options.manager && toPaise(row.disc)) base.lineDiscountPaise = toPaise(row.disc);
    if (row.productId) {
      base.productId = row.productId;
      if (options.manager && row.price.trim()) base.unitPricePaise = toPaise(row.price);
    } else {
      if (row.name.trim()) base.name = row.name.trim();
      if (row.sku.trim()) base.sku = row.sku.trim();
      base.unitPricePaise = toPaise(row.price);
    }
    return base;
  });
  if (!items.length)
    problems.push({ message: 'Add at least one product (a SKU or name) to the bill.' });
  return { items, problems, needsScan };
}

/** Builds the sheet from a saved invoice. */
export function stateFromInvoice(invoice: SavedInvoice, extraRows = 2): SheetState {
  const pay: Pay = { cash: '', upi: '', card: '' };
  let follow: keyof Pay | null = null;
  if (invoice.payment_breakdown) {
    pay.cash = rupees(invoice.payment_breakdown.cash);
    pay.upi = rupees(invoice.payment_breakdown.upi);
    pay.card = rupees(invoice.payment_breakdown.card);
  } else if (['cash', 'upi', 'card'].includes(invoice.payment_method)) {
    follow = invoice.payment_method as keyof Pay;
    pay[follow] = rupees(invoice.total_paise);
  }
  const rows: Row[] = invoice.items.map((item) => ({
    key: newKey(),
    productId: item.product_id,
    sku: item.sku === 'CUSTOM' ? '' : item.sku,
    name: item.name,
    qty: String(item.quantity),
    price: rupees(item.unit_price_paise) || '0',
    disc: rupees(item.line_discount_paise ?? 0),
    hsn: item.hsn ?? '',
    serials: item.serial_codes ?? [],
    tracked: Boolean(item.product_id && (item.serial_tracking || item.serial_codes?.length)),
    stock: null,
    custom: item.custom_fields ?? {},
  }));
  return {
    head: {
      invoiceNumber: invoice.invoice_number,
      date: invoice.bill_date,
      name: invoice.customer_name,
      phone: invoice.customer_phone,
      email: invoice.customer_email,
      address: invoice.customer_address,
      note: invoice.note,
      shipping: rupees(invoice.shipping_paise),
    },
    rows: [...rows, ...blankRows(extraRows)],
    coupon: invoice.coupon_code,
    couponAmount: rupees(invoice.coupon_discount_paise),
    pay,
    bank: invoice.payment_method === 'bank_transfer',
    follow,
  };
}

/** A stable text form of the editable state, used to count and detect unsaved edits. */
export function fingerprint(state: SheetState) {
  return JSON.stringify({
    head: state.head,
    coupon: state.coupon,
    couponAmount: state.couponAmount,
    pay: state.pay,
    bank: state.bank,
    rows: state.rows.filter(rowTouched).map(({ key: _key, stock: _stock, ...row }) => row),
  });
}

/** Parses text copied from Excel or Sheets: rows split by newline, cells by tab. */
export function parseGrid(text: string) {
  const lines = text.replace(/\r/g, '').split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => line.split('\t').map((cell) => cell.trim()));
}

export const paymentWords: Record<string, string> = {
  '': 'Not specified',
  cash: 'Cash',
  upi: 'UPI',
  card: 'Card',
  bank_transfer: 'Bank transfer',
  online: 'Paid online',
  test: 'Local test payment',
  split: 'Split payment',
};

const headLabels: Record<keyof Head, string> = {
  invoiceNumber: 'Invoice number',
  date: 'Date',
  name: 'Name',
  phone: 'Mobile number',
  email: 'Email',
  address: 'Address',
  note: 'Note',
  shipping: 'Shipping',
};
const rowFields: [keyof Row, string][] = [
  ['sku', 'SKU'],
  ['name', 'product'],
  ['qty', 'qty'],
  ['price', 'price'],
  ['disc', 'discount'],
  ['hsn', 'HSN'],
];
const show = (value: string) => (value.trim() ? value.trim() : '(blank)');

/** Plain-language list of what differs between the saved sheet and the edited one. */
export function describeChanges(base: SheetState, current: SheetState, columns: SheetColumn[]) {
  const out: string[] = [];
  for (const key of Object.keys(headLabels) as (keyof Head)[])
    if (base.head[key] !== current.head[key])
      out.push(`${headLabels[key]}: ${show(base.head[key])} → ${show(current.head[key])}`);
  if (base.coupon !== current.coupon)
    out.push(`Coupon: ${show(base.coupon)} → ${show(current.coupon)}`);
  if (base.couponAmount !== current.couponAmount)
    out.push(`Coupon amount: ${show(base.couponAmount)} → ${show(current.couponAmount)}`);
  if (JSON.stringify(base.pay) !== JSON.stringify(current.pay) || base.bank !== current.bank) {
    const text = (s: SheetState) =>
      (['cash', 'upi', 'card'] as const)
        .filter((m) => s.pay[m].trim())
        .map((m) => `${m.toUpperCase()} ${s.pay[m]}`)
        .join(', ') || (s.bank ? 'Bank transfer' : 'not specified');
    out.push(`Payment: ${text(base)} → ${text(current)}`);
  }
  const before = new Map(base.rows.filter(rowTouched).map((row) => [row.key, row]));
  const now = current.rows.filter(rowTouched);
  now.forEach((row, index) => {
    const old = before.get(row.key);
    const label = `Row ${index + 1} (${row.name || row.sku || 'item'})`;
    if (!old) {
      out.push(`${label}: added`);
      return;
    }
    for (const [field, name] of rowFields)
      if (old[field] !== row[field])
        out.push(`${label} ${name}: ${show(String(old[field]))} → ${show(String(row[field]))}`);
    if (old.serials.join() !== row.serials.join()) out.push(`${label}: numbered cars changed`);
    for (const column of columns)
      if ((old.custom[column.id] ?? '') !== (row.custom[column.id] ?? ''))
        out.push(
          `${label} ${column.label}: ${show(old.custom[column.id] ?? '')} → ${show(row.custom[column.id] ?? '')}`,
        );
  });
  const keep = new Set(now.map((row) => row.key));
  for (const [key, row] of before)
    if (!keep.has(key)) out.push(`Row removed: ${row.name || row.sku || 'item'}`);
  return out;
}
