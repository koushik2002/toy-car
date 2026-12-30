import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Eye,
  FileUp,
  Paperclip,
  Plus,
  Printer,
  Search,
  Trash2,
  Undo2,
} from 'lucide-react';
import { apiBase, dateTime, money, mutate, request } from '../api';
import { Badge, Empty, ErrorPanel, Modal, PageLoading, useUI } from '../ui';
import { useResource } from '../useResource';
import { PageHeading, rupeesToPaise, useRole } from './shared';
import { StockActions } from './StockActions';
import {
  pdfLines,
  purchasePricePerPiece,
  readInvoice,
  type InvoiceItem,
  type ReadInvoice,
} from './invoiceReader';

type ReceiptSummary = {
  id: string;
  receiptNumber: string;
  supplierName: string;
  supplierInvoiceNo: string;
  supplierInvoiceDate: string | null;
  status: 'draft' | 'posted' | 'reversed';
  units: number;
  totalCostPaise: number;
  createdAt: string;
  reverseReason: string;
  shippingPaise: number;
  attachment: { fileName: string } | null;
};
type Piece = {
  code: string;
  name: string;
  brand: string;
  scale: string;
  purchasePricePaise: number | null;
  stickerPricePaise: number | null;
  piecesTotal: number;
  piecesLeft: number;
  state: 'available' | 'reserved' | 'sold' | 'quarantine' | 'at_event';
};
type Receipt = ReceiptSummary & { note: string; pieces: Piece[] };

const statusWords = { draft: 'Draft', posted: 'In stock', reversed: 'Undone' } as const;
const statusBadge = { draft: 'pending', posted: 'live', reversed: 'draft' } as const;
const pieceWords: Record<Piece['state'], string> = {
  available: 'In stock',
  reserved: 'Ordered online',
  sold: 'Sold',
  quarantine: 'Removed',
  at_event: 'At event',
};
const rupees = (paise: number | null) => (paise === null ? '' : (paise / 100).toFixed(2));

export function PurchasesPage() {
  const ui = useUI();
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const id = setTimeout(() => setSearch(q.trim()), 300);
    return () => clearTimeout(id);
  }, [q]);
  const query = new URLSearchParams();
  if (search) query.set('q', search);
  const list = useResource<{ items: ReceiptSummary[] }>(`/admin/purchases?${query}`);
  const exportDisabled = !list.data?.items.length || search !== q.trim();

  async function exportPdf() {
    const { stockReport } = await import('./stockPdf');
    const receipts = list.data?.items ?? [];
    await stockReport(
      'Stock in',
      [
        ['Receipt', 98],
        ['Supplier', 112],
        ['Invoice', 80],
        ['Date', 65],
        ['Status', 52],
        ['Pieces', 38],
        ['Total (INR)', 72],
      ],
      receipts.map((row) => [
        row.receiptNumber,
        row.supplierName,
        row.supplierInvoiceNo,
        row.supplierInvoiceDate ?? '',
        statusWords[row.status],
        String(row.units),
        rupees(row.totalCostPaise),
      ]),
      `${receipts.length} receipts shown${search ? ' · Search ' + search : ''}`,
    );
  }

  async function exportList() {
    const { default: writeXlsxFile } = await import('write-excel-file/browser');
    const header = [
      'Stock in',
      'Supplier',
      'Supplier invoice',
      'Invoice date',
      'Status',
      'Pieces',
      'Purchase total ₹',
      'Invoice file',
      'Saved',
    ].map((value) => ({ value, fontWeight: 'bold' as const }));
    await writeXlsxFile(
      [
        header,
        ...(list.data?.items ?? []).map((row) =>
          [
            row.receiptNumber,
            row.supplierName,
            row.supplierInvoiceNo,
            row.supplierInvoiceDate ?? '',
            statusWords[row.status],
            row.units,
            row.totalCostPaise / 100,
            row.attachment?.fileName ?? '',
            new Date(row.createdAt).toLocaleDateString('en-IN'),
          ].map((value) => ({ value })),
        ),
      ],
      { stickyRowsCount: 1 },
    ).toFile(`tiny-kars-stock-in-${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  return (
    <>
      <PageHeading title="STOCK IN.">
        <StockActions disabled={exportDisabled} exportPdf={exportPdf} />
      </PageHeading>
      <p className="muted">
        Every delivery from a supplier. Upload the supplier&rsquo;s invoice, check the prices, and
        each piece gets its own 7-digit SKU to print on its label.
      </p>
      <div className="admin-toolbar">
        <div className="search-input">
          <Search size={17} />
          <input
            aria-label="Search stock in"
            placeholder="Stock in number, supplier or supplier invoice"
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
        <button
          className="btn btn-small"
          onClick={() => void ui.run(exportList)}
          disabled={exportDisabled}
        >
          <Download size={15} /> Export Excel
        </button>
      </div>
      {list.error ? (
        <ErrorPanel error={list.error} retry={list.reload} />
      ) : !list.data ? (
        <PageLoading label="Loading stock in…" />
      ) : list.data.items.length ? (
        <div className="panel table-panel">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Stock in</th>
                  <th>Supplier</th>
                  <th>Supplier invoice</th>
                  <th>Pieces</th>
                  <th>Purchase total</th>
                  <th>Invoice file</th>
                  <th>Saved</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link to={`/admin/purchases/${row.id}`}>
                        <b>{row.receiptNumber}</b>
                      </Link>
                      {row.status !== 'posted' && (
                        <small>
                          <Badge status={statusBadge[row.status]} label={statusWords[row.status]} />
                        </small>
                      )}
                    </td>
                    <td>{row.supplierName}</td>
                    <td>
                      {row.supplierInvoiceNo || '—'}
                      {row.supplierInvoiceDate && <small>{row.supplierInvoiceDate}</small>}
                    </td>
                    <td>{row.units}</td>
                    <td>{money(row.totalCostPaise)}</td>
                    <td>{row.attachment ? <Paperclip size={15} aria-label="Attached" /> : '—'}</td>
                    <td>{dateTime(row.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <Empty title="No stock in yet" detail="Upload a supplier invoice to add its pieces." />
      )}
    </>
  );
}

export function PurchaseEditorPage() {
  const { id = 'new' } = useParams();
  return id === 'new' ? <StockInPage /> : <PurchaseDetailPage id={id} />;
}

/** One row per physical piece, as on the shop's own sheet. */
type Row = {
  key: string;
  /** The invoice line the piece came from, so its purchase price follows shipping and GST. */
  line: number | null;
  name: string;
  brand: string;
  scale: string;
  pieces: string;
  /** Typed by hand; when blank the price worked out from the invoice is used. */
  purchase: string;
  sticker: string;
  /** A SKU already printed on the piece; blank gives the next 7-digit number. */
  sku: string;
};
let rowCounter = 0;
const rowKey = () => `row-${++rowCounter}`;
const blankRow = (): Row => ({
  key: rowKey(),
  line: null,
  name: '',
  brand: '',
  scale: '',
  pieces: '1',
  purchase: '',
  sticker: '',
  sku: '',
});

const knownBrands = [
  'Hot Wheels',
  'Hotwheels',
  'Majorette',
  'Mini GT',
  'Bburago',
  'Burago',
  'Matchbox',
  'Maisto',
  'Jada',
  'Tomica',
  'Kaido House',
  'Pop Race',
  'Poprace',
  'Inno64',
  'Greenlight',
  'Tarmac',
  'Para64',
  'Para 64',
];
function brandOf(text: string) {
  const found = knownBrands.find((brand) => text.toLowerCase().includes(brand.toLowerCase()));
  if (!found) return '';
  return (
    { hotwheels: 'Hot Wheels', burago: 'Bburago', poprace: 'Pop Race', 'para 64': 'Para64' }[
      found.toLowerCase()
    ] ?? found
  );
}
/** "58019N - 1:64 MCLAREN F1 2 PACK PREMI / 2075" → "MCLAREN F1 2 PACK PREMI". */
function cleanName(description: string) {
  return (
    description
      .replace(/^[A-Z0-9]{3,}(?:\s[A-Z]{1,2})?\s*-\s*/i, '')
      .replace(/\b1\s*:\s*\d{1,3}\b\s*-?\s*/, '')
      .replace(/\s*\/\s*\d+(?:\.\d+)?\s*$/, '')
      .trim() || description
  );
}

/** The shop's own sheet layout: one row per piece, any column order. */
async function excelRows(file: File): Promise<Row[]> {
  const { readSheet } = await import('read-excel-file/browser');
  const sheet: unknown[][] = await readSheet(file);
  const text = (value: unknown) =>
    value === null || value === undefined ? '' : String(value).trim();
  const headerIndex = sheet.findIndex((cells) =>
    cells.some((cell) => /name|description|item/i.test(text(cell))),
  );
  if (headerIndex < 0) throw new Error('Put a heading row with a “Product name” column first.');
  const headings = sheet[headerIndex].map((cell) => text(cell).toLowerCase());
  const column = (...patterns: RegExp[]) => {
    for (const pattern of patterns) {
      const index = headings.findIndex((heading) => pattern.test(heading));
      if (index >= 0) return index;
    }
    return -1;
  };
  const at = {
    name: column(/product name/, /^name$/, /description|item|model/),
    brand: column(/product brand/, /^brand$/, /brand(?!.*vehicle)/),
    scale: column(/scale/),
    cost: column(/cost price/, /purchase price/, /cost|purchase/),
    sticker: column(/sticker/, /mrp|selling price/, /^price$/),
    quantity: column(/^qty|quantity/),
    pieces: column(/pieces|set of/),
    sku: column(/^sku$|barcode/),
  };
  const rows: Row[] = [];
  for (const cells of sheet.slice(headerIndex + 1)) {
    const get = (index: number) => (index >= 0 ? text(cells[index]) : '');
    const name = get(at.name);
    if (!name) continue;
    const count = Number(get(at.quantity) || 1);
    if (!Number.isInteger(count) || count < 1)
      throw new Error(`Check Qty for ${name}. Enter a positive whole number.`);
    if (rows.length + count > 500)
      throw new Error('This sheet exceeds 500 units. Split it into smaller files.');
    for (let n = 0; n < count; n += 1)
      rows.push({
        key: rowKey(),
        line: null,
        name,
        brand: get(at.brand) || brandOf(name),
        scale: get(at.scale),
        pieces: get(at.pieces) || '1',
        purchase: get(at.cost),
        sticker: get(at.sticker),
        // One SKU belongs to one piece, so a repeated row gets new numbers.
        sku: count === 1 ? get(at.sku) : '',
      });
  }
  return rows;
}

const excelHeaders = [
  'PRODUCT NAME',
  'PRODUCT BRAND',
  'SCALE',
  'QTY',
  'PIECES IN SET',
  'COST PRICE',
  'STICKER PRICE',
  'SKU',
];
const excelExamples = [
  ['Roadster', 'Hot Wheels', '1:64', 2, 1, 165, 199, ''],
  ['Rally Car', 'Matchbox', '1:64', 1, 1, 330, 399, ''],
];
const pdfExamples = [
  ['Hot Wheels Roadster 1:64', '2', '150.00', '5%', '300.00'],
  ['Matchbox Rally Car 1:64', '1', '300.00', '5%', '300.00'],
];

async function downloadTemplate() {
  const { default: writeXlsxFile } = await import('write-excel-file/browser');
  await writeXlsxFile(
    [
      excelHeaders.map((value) => ({
        value,
        fontWeight: 'bold' as const,
        backgroundColor: '#233249',
        color: '#FFFFFF',
      })),
      ...excelExamples.map((line) =>
        line.map((value) => (typeof value === 'string' && value ? { value, format: '@' } : value)),
      ),
    ],
    {
      sheet: 'Stock in',
      stickyRowsCount: 1,
      columns: [30, 22, 12, 9, 18, 16, 19, 18].map((width) => ({ width })),
    },
  ).toFile('tiny-kars-stock-template.xlsx');
}

function StockSamples() {
  const [format, setFormat] = useState<'excel' | 'pdf' | null>(null);
  const ui = useUI();
  const excel = format === 'excel';
  async function download() {
    if (excel) return downloadTemplate();
    const { sampleInvoice } = await import('./stockPdf');
    await sampleInvoice(pdfExamples);
  }
  return (
    <div className="stock-sample-tools">
      <button className="btn btn-small" type="button" onClick={() => setFormat('excel')}>
        <Eye size={16} /> Preview sample formats
      </button>
      {format && (
        <Modal
          title="Stock upload formats"
          className="stock-sample"
          onClose={() => setFormat(null)}
        >
          <div className="stock-sample-header">
            <div className="stock-format-options" role="group" aria-label="Sample format">
              <button type="button" aria-pressed={excel} onClick={() => setFormat('excel')}>
                Excel (.xlsx)
              </button>
              <button type="button" aria-pressed={!excel} onClick={() => setFormat('pdf')}>
                PDF invoice
              </button>
            </div>
            <button
              className="btn btn-primary btn-small"
              type="button"
              onClick={() => void ui.run(download)}
            >
              <Download size={16} /> {excel ? 'Download Excel template' : 'Download sample PDF'}
            </button>
          </div>
          {excel ? (
            <p>
              Keep the headers in row 1 of the first sheet. Replace the examples with your products.
              Enter prices in rupees per unit.
            </p>
          ) : (
            <p>
              Use selectable text with one line per product. Amount is the line total after
              discounts, before GST and shipping.
            </p>
          )}
          <div
            key={format}
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Sample columns"
          >
            <table className={excel ? 'stock-excel-preview' : undefined}>
              <thead>
                <tr>
                  {(excel ? excelHeaders : ['Description', 'Qty', 'Rate', 'GST', 'Amount']).map(
                    (heading) => (
                      <th scope="col" key={heading}>
                        {heading}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {(excel ? excelExamples : pdfExamples).map((line) => (
                  <tr key={line[0]}>
                    {line.map((value, index) => (
                      <td key={index}>{value}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {excel ? (
            <>
              <p className="stock-scroll-hint">Swipe across the table to see all eight columns.</p>
              <ul>
                <li>
                  <b>Product name</b> is required to import. Fill in brand, cost and sticker price
                  before saving. Scale is optional.
                </li>
                <li>
                  <b>Qty</b> counts units to label, up to 500 per upload. <b>Pieces in set</b>{' '}
                  counts cars inside one pack. Both default to 1.
                </li>
                <li>
                  <b>SKU</b> can stay blank for automatic barcodes. For existing barcodes, use one
                  row per code with Qty 1.
                </li>
              </ul>
              <p>Enter the supplier and invoice details on the form after uploading.</p>
            </>
          ) : (
            <p>
              ₹600 subtotal + ₹30 IGST + ₹30 shipping = <b>₹660 total</b>. Enter sticker prices
              after uploading.
            </p>
          )}
          <p>
            <b>2 lines → 3 barcodes.</b> Two Roadsters and one Rally Car get separate labels. For a
            real delivery, choose <b>Save and give SKUs</b>, then <b>Print labels</b>.
          </p>
          <p className="muted">
            JPG, PNG and scanned PDFs can be attached for manual entry. Files up to 5 MB. Stock
            changes only when you save.
          </p>
        </Modal>
      )}
    </div>
  );
}

function StockSheet({ children }: { children: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ position: 0, max: 0 });

  useEffect(() => {
    const box = viewport.current!;
    const sync = () => {
      const max = box.scrollWidth - box.clientWidth;
      const position = Math.min(max, Math.max(0, Math.round(box.scrollLeft)));
      setScroll((prev) =>
        prev.position === position && prev.max === max ? prev : { position, max },
      );
    };
    const observer = new ResizeObserver(sync);
    observer.observe(box);
    observer.observe(box.querySelector('table')!);
    box.addEventListener('scroll', sync);
    return () => {
      observer.disconnect();
      box.removeEventListener('scroll', sync);
    };
  }, []);

  function move(direction: number) {
    const box = viewport.current!;
    box.scrollBy({ left: direction * box.clientWidth * 0.8 });
  }

  return (
    <>
      {scroll.max > 0 && (
        <div className="stock-column-controls">
          <button
            type="button"
            className="btn btn-small"
            aria-label="Scroll columns left"
            disabled={scroll.position === 0}
            onClick={() => move(-1)}
          >
            <ChevronLeft size={18} /> Left
          </button>
          <input
            type="range"
            aria-label="Scroll stock columns"
            max={scroll.max}
            value={scroll.position}
            onChange={(event) => {
              viewport.current!.scrollLeft = event.currentTarget.valueAsNumber;
            }}
          />
          <button
            type="button"
            className="btn btn-small"
            aria-label="Scroll columns right"
            disabled={scroll.position === scroll.max}
            onClick={() => move(1)}
          >
            Right <ChevronRight size={18} />
          </button>
        </div>
      )}
      <div className="table-wrap stock-in-viewport" ref={viewport}>
        {children}
      </div>
    </>
  );
}

function StockInPage() {
  const navigate = useNavigate();
  const ui = useUI();
  const { csrfToken } = useRole();
  const [file, setFile] = useState<File | null>(null);
  const [reading, setReading] = useState(false);
  const [invoice, setInvoice] = useState<ReadInvoice | null>(null);
  const [supplierName, setSupplierName] = useState('');
  const [invoiceNo, setInvoiceNo] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [shipping, setShipping] = useState('');
  const [rows, setRows] = useState<Row[]>([blankRow()]);
  const [brandForAll, setBrandForAll] = useState('');
  const [margin, setMargin] = useState('10');
  const [message, setMessage] = useState<{ ok: boolean; text: string; field?: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!message?.field) return;
    const field = document.getElementById(message.field);
    field?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: 'center', inline: 'center' });
  }, [message]);

  // Shipping and GST are shared only over the invoice lines that still have a piece.
  const keptItems = useMemo(() => {
    if (!invoice) return [] as InvoiceItem[];
    const used = new Set(rows.map((row) => row.line).filter((line) => line !== null));
    return invoice.items.filter((_, index) => used.has(index));
  }, [invoice, rows]);
  const invoiceForPrices = useMemo(
    () =>
      invoice && {
        ...invoice,
        shippingPaise: shipping.trim() ? rupeesToPaise(shipping) : 0,
      },
    [invoice, shipping],
  );
  function purchaseOf(row: Row): number | null {
    if (row.purchase.trim()) return rupeesToPaise(row.purchase);
    if (row.line === null || !invoice || !invoiceForPrices) return null;
    return purchasePricePerPiece(invoice.items[row.line], keptItems, invoiceForPrices);
  }
  const totalPurchase = rows.reduce((sum, row) => sum + (purchaseOf(row) ?? 0), 0);

  async function chooseFile(chosen: File | null) {
    setMessage(null);
    if (!chosen) return;
    const name = chosen.name.toLowerCase();
    setReading(true);
    try {
      if (name.endsWith('.pdf')) {
        const read = readInvoice(await pdfLines(await chosen.arrayBuffer()));
        setFile(chosen);
        if (!read.items.length) {
          setInvoice(null);
          setMessage({
            ok: false,
            text: 'This PDF could not be read (it may be a scan or photo). It will still be attached: type the pieces below.',
          });
          return;
        }
        setInvoice(read);
        setSupplierName(read.supplierName);
        setInvoiceNo(read.invoiceNo);
        setInvoiceDate(read.invoiceDate);
        setShipping(read.shippingPaise ? rupees(read.shippingPaise) : '');
        setRows(
          read.items.flatMap((item, line) =>
            Array.from({ length: item.quantity }, () => ({
              key: rowKey(),
              line,
              name: cleanName(item.description),
              brand: brandOf(item.description),
              scale: item.scale,
              pieces: String(item.piecesInSet),
              purchase: '',
              sticker: '',
              sku: '',
            })),
          ),
        );
        const pieces = read.items.reduce((sum, item) => sum + item.quantity, 0);
        setMessage({
          ok: true,
          text: `Read ${read.items.length} line${read.items.length === 1 ? '' : 's'} (${pieces} piece${pieces === 1 ? '' : 's'}). Check every row, delete anything that is not stock (like a display box), and type the sticker prices.`,
        });
      } else if (name.endsWith('.xlsx')) {
        const read = await excelRows(chosen);
        if (!read.length) throw new Error('No rows with a product name were found.');
        if (invoice) {
          setSupplierName('');
          setInvoiceNo('');
          setInvoiceDate('');
          setShipping('');
        }
        setFile(chosen);
        setInvoice(null);
        setRows(read);
        setMessage({
          ok: true,
          text: `${read.length} pieces read from the sheet. Check them below.`,
        });
      } else if (/\.(jpe?g|png)$/.test(name)) {
        setFile(chosen);
        setInvoice(null);
        setMessage({
          ok: true,
          text: 'Photos cannot be read automatically. The photo will be attached: type the pieces below.',
        });
      } else {
        setMessage({ ok: false, text: 'Choose a PDF, an Excel (.xlsx) file or a JPG/PNG photo.' });
      }
    } catch (reason) {
      setMessage({ ok: false, text: `This file could not be read: ${(reason as Error).message}` });
    } finally {
      setReading(false);
    }
  }

  const update = (key: string, change: Partial<Row>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change } : row)));
  function fillBrands() {
    if (!brandForAll.trim()) return;
    setRows((current) =>
      current.map((row) => (row.brand.trim() ? row : { ...row, brand: brandForAll.trim() })),
    );
  }
  function fillStickers() {
    const add = rupeesToPaise(margin);
    setRows((current) =>
      current.map((row) => {
        const purchase = purchaseOf(row);
        return row.sticker.trim() || purchase === null
          ? row
          : { ...row, sticker: rupees(purchase + add) };
      }),
    );
  }

  function check() {
    if (supplierName.trim().length < 2)
      return { field: 'stock-supplier', text: 'Type the supplier’s name.' };
    if (!rows.length) return { field: 'stock-add-row', text: 'Add at least one piece.' };
    for (const [index, row] of rows.entries()) {
      const issue = (field: keyof Row, detail: string) => ({
        field: `${row.key}-${field}`,
        text: `Row ${index + 1}: ${detail}`,
      });
      if (!row.name.trim()) return issue('name', 'type the product name.');
      if (!row.brand.trim()) return issue('brand', 'type the brand.');
      const pieces = Number(row.pieces);
      if (!Number.isInteger(pieces) || pieces < 1 || pieces > 100)
        return issue('pieces', 'pieces in set must be a whole number from 1 to 100.');
      const purchase = purchaseOf(row);
      if (purchase === null || !Number.isFinite(purchase) || purchase < 0 || purchase > 100000000)
        return issue('purchase', 'enter a purchase price from ₹0 to ₹10,00,000.');
      const sticker = rupeesToPaise(row.sticker);
      if (!row.sticker.trim() || !Number.isFinite(sticker) || sticker < 0 || sticker > 100000000)
        return issue('sticker', 'enter a sticker price from ₹0 to ₹10,00,000.');
    }
  }
  async function save() {
    const problem = check();
    if (problem) return setMessage({ ok: false, ...problem });
    setBusy(true);
    try {
      const { receipt } = await mutate<{ receipt: Receipt }>(
        '/admin/stock-in',
        {
          supplierName: supplierName.trim(),
          supplierInvoiceNo: invoiceNo.trim(),
          supplierInvoiceDate: invoiceDate || null,
          shippingPaise: shipping.trim() ? rupeesToPaise(shipping) : 0,
          rows: rows.map((row) => ({
            name: row.name.trim(),
            brand: row.brand.trim(),
            scale: row.scale.trim(),
            piecesInSet: Number(row.pieces),
            purchasePricePaise: purchaseOf(row)!,
            stickerPricePaise: rupeesToPaise(row.sticker),
            ...(row.sku.trim() ? { sku: row.sku.trim() } : {}),
          })),
        },
        csrfToken,
      );
      if (file) {
        const data = new FormData();
        data.append('file', file);
        try {
          await request(`/admin/purchases/${receipt.id}/attachment`, {
            method: 'PUT',
            headers: { 'X-CSRF-Token': csrfToken || '' },
            body: data,
          });
        } catch (reason) {
          ui.toast(
            `Stock saved, but the invoice file was not attached: ${(reason as Error).message}`,
            true,
          );
        }
      }
      ui.toast(`${receipt.receiptNumber} saved. ${receipt.pieces.length} pieces got their SKUs.`);
      navigate(`/admin/purchases/${receipt.id}`, { replace: true });
    } catch (reason) {
      setMessage({ ok: false, text: (reason as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Link className="back-link" to="/admin/purchases">
        <ArrowLeft size={15} /> All stock in
      </Link>
      <PageHeading title="ADD STOCK." />
      <div className="panel stock-in-upload">
        <label className="stock-in-file">
          <FileUp size={22} />
          <span>
            <b>{file ? file.name : 'Upload a stock sheet or invoice'}</b>
            <small>Excel (.xlsx), PDF, JPG or PNG · up to 5 MB</small>
          </span>
          <input
            type="file"
            accept=".pdf,.xlsx,.jpg,.jpeg,.png"
            aria-label="Supplier invoice file"
            disabled={reading || busy}
            onChange={(event) => void chooseFile(event.target.files?.[0] ?? null)}
          />
        </label>
        <StockSamples />
        {reading && <p className="muted">Reading the invoice…</p>}
        <div className="stock-in-details">
          <label>
            Supplier
            <input
              id="stock-supplier"
              value={supplierName}
              onChange={(event) => setSupplierName(event.target.value)}
              maxLength={120}
            />
          </label>
          <label>
            Supplier invoice no.
            <input
              value={invoiceNo}
              onChange={(event) => setInvoiceNo(event.target.value)}
              maxLength={60}
            />
          </label>
          <label>
            Invoice date
            <input
              type="date"
              value={invoiceDate}
              onChange={(event) => setInvoiceDate(event.target.value)}
            />
          </label>
          <label>
            Shipping ₹
            <input
              inputMode="decimal"
              value={shipping}
              onChange={(event) => setShipping(event.target.value)}
              placeholder="0"
            />
          </label>
        </div>
      </div>

      {message && (
        <p className={message.ok ? 'form-success' : 'form-error'} role="status">
          {message.text}
        </p>
      )}

      <div className="panel table-panel">
        <div className="stock-in-tools">
          <label>
            Brand for blank rows
            <span>
              <input value={brandForAll} onChange={(event) => setBrandForAll(event.target.value)} />
              <button type="button" className="btn btn-small" onClick={fillBrands}>
                Fill
              </button>
            </span>
          </label>
          <label>
            Sticker price = purchase price + ₹
            <span>
              <input
                inputMode="decimal"
                value={margin}
                onChange={(event) => setMargin(event.target.value)}
              />
              <button type="button" className="btn btn-small" onClick={fillStickers}>
                Fill blank sticker prices
              </button>
            </span>
          </label>
        </div>
        <StockSheet>
          <table className="sheet">
            <thead>
              <tr>
                <th>#</th>
                <th>SKU</th>
                <th>Product name</th>
                <th>Brand</th>
                <th>Scale</th>
                <th>Pieces in set</th>
                <th>Purchase price ₹</th>
                <th>Sticker price ₹</th>
                <th>Margin ₹</th>
                <th>
                  <span className="sr-only">Row actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const purchase = purchaseOf(row);
                const sticker = row.sticker.trim() ? rupeesToPaise(row.sticker) : null;
                return (
                  <tr key={row.key}>
                    <td>{index + 1}</td>
                    <td>
                      <input
                        className="sheet-sku"
                        aria-label={`Row ${index + 1} SKU`}
                        value={row.sku}
                        placeholder="New"
                        maxLength={30}
                        onChange={(event) => update(row.key, { sku: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        id={`${row.key}-name`}
                        aria-label={`Row ${index + 1} product name`}
                        value={row.name}
                        maxLength={200}
                        onChange={(event) => update(row.key, { name: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        id={`${row.key}-brand`}
                        aria-label={`Row ${index + 1} brand`}
                        required
                        value={row.brand}
                        maxLength={100}
                        onChange={(event) => update(row.key, { brand: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        className="sheet-narrow"
                        aria-label={`Row ${index + 1} scale`}
                        value={row.scale}
                        maxLength={20}
                        onChange={(event) => update(row.key, { scale: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        className="sheet-narrow"
                        id={`${row.key}-pieces`}
                        aria-label={`Row ${index + 1} pieces in set`}
                        inputMode="numeric"
                        value={row.pieces}
                        onChange={(event) => update(row.key, { pieces: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        className="sheet-money"
                        id={`${row.key}-purchase`}
                        aria-label={`Row ${index + 1} purchase price`}
                        inputMode="decimal"
                        value={row.purchase}
                        placeholder={row.purchase ? '' : rupees(purchase)}
                        onChange={(event) => update(row.key, { purchase: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        className="sheet-money"
                        id={`${row.key}-sticker`}
                        aria-label={`Row ${index + 1} sticker price`}
                        inputMode="decimal"
                        value={row.sticker}
                        onChange={(event) => update(row.key, { sticker: event.target.value })}
                      />
                    </td>
                    <td
                      className={
                        sticker !== null && purchase !== null && sticker < purchase
                          ? 'sheet-loss'
                          : ''
                      }
                    >
                      {sticker !== null && purchase !== null ? rupees(sticker - purchase) : ''}
                    </td>
                    <td className="sheet-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Copy row ${index + 1}`}
                        title="Copy this row (one more piece)"
                        onClick={() =>
                          setRows((current) => [
                            ...current.slice(0, index + 1),
                            { ...row, key: rowKey(), sku: '' },
                            ...current.slice(index + 1),
                          ])
                        }
                      >
                        <Copy size={15} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Delete row ${index + 1}`}
                        onClick={() =>
                          setRows((current) => current.filter((item) => item.key !== row.key))
                        }
                      >
                        <Trash2 size={15} />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </StockSheet>
        <div className="stock-in-footer">
          <button
            id="stock-add-row"
            type="button"
            className="btn btn-small"
            onClick={() => {
              const row = blankRow();
              setRows((r) => [...r, row]);
              requestAnimationFrame(() => document.getElementById(`${row.key}-name`)?.focus());
            }}
          >
            <Plus size={15} /> Add row
          </button>
          <p>
            <b>{rows.length}</b> piece{rows.length === 1 ? '' : 's'} · purchase total{' '}
            <b>{money(totalPurchase)}</b>
            {invoice?.invoiceTotalPaise != null && (
              <> · invoice total {money(invoice.invoiceTotalPaise)}</>
            )}
          </p>
        </div>
        <p className="muted stock-in-hint">
          Leave SKU as &ldquo;New&rdquo; to get the next 7-digit number, or type the number already
          printed on the piece. Purchase price is worked out from the invoice: the price after the
          supplier&rsquo;s discount, plus GST, plus a share of shipping by value. Type over it to
          change it.
        </p>
      </div>
      <div className="cr-editor-actions">
        <Link className="btn" to="/admin/purchases">
          Cancel
        </Link>
        <button className="btn btn-primary" disabled={busy || reading} onClick={() => void save()}>
          Save and give SKUs
        </button>
      </div>
    </>
  );
}

function PurchaseDetailPage({ id }: { id: string }) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void request<{ receipt: Receipt }>(`/admin/purchases/${id}`).then(
      (result) => setReceipt(result.receipt),
      (reason: Error) => setLoadError(reason),
    );
  }, [id]);

  async function downloadFile() {
    const response = await fetch(`${apiBase}/admin/purchases/${id}/attachment`, {
      credentials: 'include',
    });
    if (!response.ok) return ui.toast('The invoice file could not be downloaded.', true);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = receipt?.attachment?.fileName || 'invoice';
    link.click();
    URL.revokeObjectURL(url);
  }
  async function undo(reason: string) {
    setBusy(true);
    try {
      const result = await mutate<{ receipt: Receipt }>(
        `/admin/purchases/${id}/reverse`,
        { reason },
        csrfToken,
      );
      setReceipt(result.receipt);
      setUndoing(false);
      ui.toast(`${result.receipt.receiptNumber} undone. Its pieces were taken out of stock.`);
    } catch (reason) {
      ui.toast((reason as Error).message, true);
    } finally {
      setBusy(false);
    }
  }

  if (loadError) return <ErrorPanel error={loadError} retry={() => window.location.reload()} />;
  if (!receipt) return <PageLoading label="Opening the stock in…" />;
  const codes = receipt.pieces.filter((piece) => piece.state !== 'quarantine').map((p) => p.code);
  return (
    <>
      <Link className="back-link" to="/admin/purchases">
        <ArrowLeft size={15} /> All stock in
      </Link>
      <PageHeading title={receipt.receiptNumber}>
        <Badge status={statusBadge[receipt.status]} label={statusWords[receipt.status]} />
      </PageHeading>
      <div className="panel stock-in-summary">
        <dl>
          <div>
            <dt>Supplier</dt>
            <dd>{receipt.supplierName}</dd>
          </div>
          <div>
            <dt>Supplier invoice</dt>
            <dd>
              {receipt.supplierInvoiceNo || '—'}
              {receipt.supplierInvoiceDate ? ` · ${receipt.supplierInvoiceDate}` : ''}
            </dd>
          </div>
          <div>
            <dt>Pieces</dt>
            <dd>{receipt.units}</dd>
          </div>
          <div>
            <dt>Purchase total</dt>
            <dd>{money(receipt.totalCostPaise)}</dd>
          </div>
        </dl>
        <div className="purchase-actions cr-actions">
          {receipt.attachment && (
            <button className="btn btn-small" onClick={() => void downloadFile()}>
              <Paperclip size={15} /> {receipt.attachment.fileName}
            </button>
          )}
          {codes.length > 0 && (
            <Link
              className="btn btn-primary btn-small"
              to={`/admin/labels?codes=${codes.join(',')}`}
            >
              <Printer size={15} /> Print labels
            </Link>
          )}
          {receipt.status === 'posted' && (
            <button className="btn btn-small" onClick={() => setUndoing(true)}>
              <Undo2 size={15} /> Undo this stock in
            </button>
          )}
        </div>
        {receipt.status === 'reversed' && (
          <p className="muted">
            Undone{receipt.reverseReason ? `: ${receipt.reverseReason}` : ''}.
          </p>
        )}
      </div>
      {receipt.pieces.length ? (
        <div className="panel table-panel">
          <div className="table-wrap">
            <table className="sheet">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Product name</th>
                  <th>Brand</th>
                  <th>Pieces in set</th>
                  <th>Purchase price</th>
                  <th>Sticker price</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {receipt.pieces.map((piece) => (
                  <tr key={piece.code}>
                    <td>
                      <b className="mono">{piece.code}</b>
                    </td>
                    <td>{piece.name}</td>
                    <td>{piece.brand}</td>
                    <td>
                      {piece.piecesTotal > 1
                        ? `${piece.piecesLeft} of ${piece.piecesTotal} left`
                        : '1'}
                    </td>
                    <td>
                      {piece.purchasePricePaise === null ? '—' : money(piece.purchasePricePaise)}
                    </td>
                    <td>
                      {piece.stickerPricePaise === null ? '—' : money(piece.stickerPricePaise)}
                    </td>
                    <td>{pieceWords[piece.state]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <Empty
          title="No SKUs on this purchase"
          detail="It was recorded before every piece had its own SKU."
        />
      )}
      {undoing && (
        <Modal title="Undo this stock in?" onClose={() => setUndoing(false)}>
          <form
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              void undo(String(new FormData(event.currentTarget).get('reason') || '').trim());
            }}
          >
            <p className="muted">
              Takes all {receipt.units} pieces back out of stock and off the website. Only possible
              while none of them is sold or at an event.
            </p>
            <label>
              Reason
              <input name="reason" required minLength={3} maxLength={500} />
            </label>
            <div className="cr-editor-actions">
              <button type="button" className="btn" onClick={() => setUndoing(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" disabled={busy}>
                Undo stock in
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
