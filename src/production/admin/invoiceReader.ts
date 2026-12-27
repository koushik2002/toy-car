/**
 * Reads a supplier's invoice into stock-in rows. Computer-made PDFs keep their table as text,
 * so each item line can be found by the table's column headings (Qty, Rate, GST, Amount). Every
 * number read here is shown to a person to check before anything is saved.
 */
export type Cell = { x: number; text: string };
export type Line = Cell[];

export type InvoiceItem = {
  description: string;
  quantity: number;
  /** What the shop pays for the line after the supplier's discount, before GST. */
  amountPaise: number;
  /** GST % printed on the line, when the invoice has a GST column. */
  gstPercent: number | null;
  piecesInSet: number;
  scale: string;
};
export type ReadInvoice = {
  supplierName: string;
  invoiceNo: string;
  invoiceDate: string;
  items: InvoiceItem[];
  shippingPaise: number;
  /** GST printed only as totals (CGST/SGST/IGST lines), shared out by value. */
  taxTotalPaise: number;
  pricesIncludeTax: boolean;
  invoiceTotalPaise: number | null;
};

const moneyPattern = /^(?:₹|rs\.?|inr)?\s*\(?-?[\d,]+(?:\.\d{1,2})?\)?$/i;
export function toPaise(text: string): number | null {
  const clean = text.replace(/₹|rs\.?|inr|\s/gi, '').replace(/[()]/g, '');
  if (!/^-?[\d,]+(?:\.\d{1,2})?$/.test(clean)) return null;
  const value = Number(clean.replace(/,/g, ''));
  return Number.isFinite(value) ? Math.round(value * 100) : null;
}
const isMoney = (text: string) => moneyPattern.test(text.trim()) && /\d/.test(text);
const quantityOf = (text: string) => {
  const match = /^(\d+(?:\.\d+)?)\s*(?:nos?|pcs?|pieces?|units?|qty)?\.?$/i.exec(text.trim());
  const value = match ? Number(match[1]) : NaN;
  return Number.isInteger(value) && value > 0 && value <= 10000 ? value : null;
};
const percentOf = (text: string) => {
  const match = /^(\d+(?:\.\d+)?)\s*%$/.exec(text.trim());
  return match ? Number(match[1]) : null;
};
const lineText = (line: Line) => line.map((cell) => cell.text).join(' ');

type Column = 'description' | 'quantity' | 'gst' | 'amount' | 'discount' | 'rate';
/** A cell only counts for a column if it looks right for it (an HSN code is not a GST rate). */
const fits: Record<Column, (text: string) => boolean> = {
  description: () => true,
  quantity: (text) => quantityOf(text) !== null,
  gst: (text) => percentOf(text) !== null,
  discount: (text) => percentOf(text) !== null,
  amount: isMoney,
  rate: isMoney,
};
const headings: [Column, RegExp][] = [
  ['description', /^(description|item|items|particulars|product|goods|description of goods)/i],
  ['quantity', /^(qty|quantity|qnty)\b/i],
  ['gst', /^(gst|tax|igst)\b(?!.*amount)/i],
  ['discount', /^disc/i],
  ['amount', /^(amount|total|line total|net amount|value)\b/i],
  ['rate', /^(rate|price|your price|unit price|mrp)\b/i],
];

function findHeader(lines: Line[]) {
  for (const [index, line] of lines.entries()) {
    const columns = new Map<Column, number>();
    for (const cell of line)
      for (const [column, pattern] of headings)
        if (!columns.has(column) && pattern.test(cell.text.trim())) {
          columns.set(column, cell.x);
          break;
        }
    if (columns.has('quantity') && columns.has('amount') && columns.has('description'))
      return { index, columns };
  }
  return null;
}

const stopWords =
  /^(sub\s*total|total|items \(after|shipping|freight|courier|delivery|out\s*put|output|cgst|sgst|igst|round|less|amount|balance|grand|taxable|you saved|tax amount)/i;
const shippingWords = /^(shipping|freight|courier|delivery charges?|packing)/i;
const taxWords = /^(out\s*put\s*)?(cgst|sgst|igst|utgst)/i;

/** "Set of 6", "6 pack", "2 PACK", "6 pcs" — a boxed set that may be sold car by car. */
export function piecesInSet(text: string): number {
  const match = /set of (\d{1,3})|(\d{1,3})\s*-?\s*(?:pack|pcs|pieces|cars)\b/i.exec(text);
  const value = Number(match?.[1] ?? match?.[2] ?? 1);
  return value >= 2 && value <= 100 ? value : 1;
}

const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
/** Dates as suppliers print them: 11-Dec-26, 24 December 2026, 24/12/2026, 2026-12-24. */
export function readDate(text: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
  let m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  m = /(\d{1,2})[\s-]+([a-z]{3,9})[\s,-]+(\d{2,4})/i.exec(text);
  if (m && months.includes(m[2].slice(0, 3).toLowerCase()))
    return `${year(m[3])}-${pad(months.indexOf(m[2].slice(0, 3).toLowerCase()) + 1)}-${pad(+m[1])}`;
  m = /(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})/.exec(text);
  if (m) return `${year(m[3])}-${pad(+m[2])}-${pad(+m[1])}`;
  return '';
}

/** A labelled value either in the same cell ("Invoice no: 12"), the next cell, or the cell below. */
function labelled(lines: Line[], label: RegExp): string {
  for (const [index, line] of lines.entries())
    for (const [position, cell] of line.entries()) {
      const match = label.exec(cell.text);
      if (!match) continue;
      const rest = cell.text.slice(match.index + match[0].length).replace(/^[\s.:#-]+/, '');
      if (rest) return rest.split(/\s+·|\s{2,}/)[0].trim();
      const next = line[position + 1];
      if (next && !/^[a-z ]+$/i.test(next.text)) return next.text.trim();
      const below = lines[index + 1]?.reduce<Cell | null>(
        (best, candidate) =>
          !best || Math.abs(candidate.x - cell.x) < Math.abs(best.x - cell.x) ? candidate : best,
        null,
      );
      if (below && Math.abs(below.x - cell.x) < 40) return below.text.trim();
    }
  return '';
}

function supplierOf(lines: Line[]): string {
  for (const [index, line] of lines.entries()) {
    const from = line.find((cell) =>
      /^(from|sold by|supplier|seller)\s*:?$/i.test(cell.text.trim()),
    );
    if (from) {
      const below = lines[index + 1]?.find((cell) => Math.abs(cell.x - from.x) < 40);
      if (below) return below.text.trim();
    }
  }
  // Tally-style invoices print the supplier's name first, under the title.
  const first = lines.find(
    (line) => /[a-z]/i.test(line[0]?.text ?? '') && !/invoice|bill|receipt/i.test(line[0].text),
  );
  return first?.[0].text.trim() ?? '';
}

export function readInvoice(lines: Line[]): ReadInvoice {
  const all = lines.map(lineText).join('\n');
  const header = findHeader(lines);
  const items: InvoiceItem[] = [];
  let shippingPaise = 0;
  let taxTotalPaise = 0;
  let invoiceTotalPaise: number | null = null;
  const nearest = (x: number) => {
    let best: Column | null = null;
    let distance = Infinity;
    for (const [column, at] of header!.columns)
      if (Math.abs(at - x) < distance) {
        best = column;
        distance = Math.abs(at - x);
      }
    return best;
  };

  let inItems = Boolean(header);
  for (const line of header ? lines.slice(header.index + 1) : lines) {
    const first = line[0]?.text.trim() ?? '';
    const lastMoney = [...line].reverse().find((cell) => isMoney(cell.text));
    if (shippingWords.test(first) && lastMoney) shippingPaise += toPaise(lastMoney.text) ?? 0;
    else if (taxWords.test(first) && lastMoney) taxTotalPaise += toPaise(lastMoney.text) ?? 0;
    else if (/^(grand )?total\b/i.test(first) && lastMoney && invoiceTotalPaise === null)
      // The first total is the invoice's; Tally repeats "Total:" in its tax summary below.
      invoiceTotalPaise = toPaise(lastMoney.text);
    if (!inItems || !header) continue;
    if (stopWords.test(first)) {
      inItems = false;
      continue;
    }
    const row: Partial<Record<Column, string>> = {};
    for (const cell of line) {
      const column = nearest(cell.x);
      if (!column) continue;
      // Serial numbers and HSN codes sit near the description; keep the wordy cell.
      if (column === 'description') {
        if (/[a-z]/i.test(cell.text) && cell.text.length > (row.description?.length ?? 0))
          row.description = cell.text.trim();
      } else if (fits[column](cell.text) && (column === 'amount' || !row[column]))
        // The amount is the right-most money cell: a "your price" column sits just before it.
        row[column] = cell.text.trim();
    }
    const quantity = row.quantity ? quantityOf(row.quantity) : null;
    const amount = row.amount && isMoney(row.amount) ? toPaise(row.amount) : null;
    if (row.description && quantity && amount !== null && amount > 0) {
      items.push({
        description: row.description,
        quantity,
        amountPaise: amount,
        gstPercent: row.gst ? percentOf(row.gst) : null,
        piecesInSet: piecesInSet(row.description),
        scale: /\b1\s*:\s*(\d{1,3})\b/.exec(row.description)?.[0].replace(/\s/g, '') ?? '',
      });
    } else if (items.length && line.length === 1 && /[a-z]/i.test(first) && !isMoney(first)) {
      // A second line under an item ("Set of 6 with collector cards") belongs to it.
      const item = items[items.length - 1];
      if (item.piecesInSet === 1) item.piecesInSet = piecesInSet(first);
    }
  }
  return {
    supplierName: supplierOf(lines),
    invoiceNo: labelled(lines, /invoice\s*(no|number|#)\.?/i),
    invoiceDate: readDate(labelled(lines, /^(dated?|invoice date)\b/i)),
    items,
    shippingPaise,
    taxTotalPaise,
    pricesIncludeTax:
      /(prices?|rates?|amounts?)\s+(are\s+)?inclusive|include[sd]?\s+(applicable\s+|all\s+)?tax/i.test(
        all,
      ),
    invoiceTotalPaise,
  };
}

/**
 * What one piece really cost: the line's amount after discount, plus its GST, plus its share of
 * shipping (and of GST printed only as totals), shared out by value, divided by the quantity.
 */
export function purchasePricePerPiece(
  item: InvoiceItem,
  kept: InvoiceItem[],
  invoice: Pick<ReadInvoice, 'shippingPaise' | 'taxTotalPaise' | 'pricesIncludeTax'>,
): number {
  const keptValue = kept.reduce((sum, line) => sum + line.amountPaise, 0) || 1;
  const share = item.amountPaise / keptValue;
  const linesHaveGst = kept.some((line) => line.gstPercent !== null);
  const gst = invoice.pricesIncludeTax
    ? 0
    : item.gstPercent !== null
      ? (item.amountPaise * item.gstPercent) / 100
      : linesHaveGst
        ? 0
        : invoice.taxTotalPaise * share;
  return Math.round((item.amountPaise + gst + invoice.shippingPaise * share) / item.quantity);
}

/** Text lines of a PDF, cells in reading order. Runs in the browser; nothing is uploaded. */
export async function pdfLines(data: ArrayBuffer): Promise<Line[]> {
  const pdfjs = await import('pdfjs-dist');
  const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  // pdf.js 6 never evaluates code from the file (the fix for GHSA-hq66-cqwq-w95j).
  const task = pdfjs.getDocument({ data, enableXfa: false });
  const doc = await task.promise;
  const lines: Line[] = [];
  for (let number = 1; number <= Math.min(doc.numPages, 20); number += 1) {
    const page = await doc.getPage(number);
    const content = await page.getTextContent();
    const rows = new Map<number, Cell[]>();
    for (const item of content.items) {
      if (!('str' in item) || !item.str.trim()) continue;
      const y = Math.round(item.transform[5]);
      const key = [...rows.keys()].find((existing) => Math.abs(existing - y) <= 2) ?? y;
      rows.set(key, [...(rows.get(key) ?? []), { x: item.transform[4], text: item.str }]);
    }
    for (const [, cells] of [...rows].sort((a, b) => b[0] - a[0]))
      lines.push(cells.sort((a, b) => a.x - b.x));
  }
  await task.destroy();
  return lines;
}
