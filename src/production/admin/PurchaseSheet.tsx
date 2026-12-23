import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { money, mutate, request } from '../api';
import { rupeesToPaise, useRole } from './shared';
import { Columns3, Plus } from 'lucide-react';
import { ColumnsPanel, customProblem, isCustom, usePurchaseColumns } from './purchaseColumns';
import './purchases.css';

type StockType = 'Regular' | 'Custom';
type StockSource = 'Vendor' | 'Other' | 'Unknown';
type Row = {
  id: string;
  date: string;
  supplier: string;
  invoice: string;
  sku: string;
  name: string;
  brand: string;
  series: string;
  quantity: string;
  cost: string;
  sticker: string;
  price: string;
  stockType: StockType;
  stockSource: StockSource;
  custom: Record<string, string>;
};
type Model = {
  sku: string;
  name: string;
  brand: string;
  series: string;
  pricePaise: number;
  mrpPaise?: number;
  serialTracking: boolean;
};
type TextField = Exclude<keyof Row, 'id' | 'custom' | 'stockType' | 'stockSource'>;
/** What one saved purchase (one receipt) reports back. */
export type SavedPurchase = {
  receiptId?: string;
  alreadyReceived: boolean;
  units?: number;
  recordOnly?: boolean;
  name: string;
};

const maxRows = 50;
const skuPattern = /^[A-Z0-9._-]{3,80}$/;
const textFields: TextField[] = [
  'date',
  'supplier',
  'invoice',
  'sku',
  'name',
  'brand',
  'series',
  'quantity',
  'cost',
  'sticker',
  'price',
];
const newRow = (): Row => ({
  id: crypto.randomUUID(),
  date: '',
  supplier: '',
  invoice: '',
  sku: '',
  name: '',
  brand: '',
  series: '',
  quantity: '',
  cost: '',
  sticker: '',
  price: '',
  stockType: 'Regular',
  stockSource: 'Vendor',
  custom: {},
});
const blankRows = () => [newRow(), newRow(), newRow(), newRow(), newRow()];
const norm = (sku: string) => sku.trim().toUpperCase();
const isBlank = (row: Row) =>
  textFields.every((key) => !row[key].trim()) &&
  !Object.values(row.custom).some((value) => value.trim());
const numeric = (value: string) => value.replace(/[₹,\s]/g, '');
const isAmount = (value: string) => /^\d{1,8}(\.\d{1,2})?$/.test(numeric(value));
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });

/** Reads 2026-12-19, 19/12/2026, 19-12-26 or 19.12.2026 as an ISO date; '' when unreadable. */
export function toIsoDate(text: string) {
  const value = text.trim();
  let y: number, m: number, d: number;
  let match = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else {
    match = value.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
    if (!match) return '';
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (y < 100) y += 2000;
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return '';
  return date.toISOString().slice(0, 10);
}

/** The sample name a purchase gets when nobody types one, e.g. "Purchase · 19 Dec 2026 · Acme". */
export function suggestName(date: string, vendor?: string | null, firstModel?: string | null) {
  const when = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const who = vendor?.trim() || firstModel?.trim();
  return `Purchase · ${when}${who ? ` · ${who}` : ''}`.slice(0, 160);
}

async function readInvoice(bytes: ArrayBuffer) {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
  const task = pdfjs.getDocument({ data: bytes });
  try {
    const document = await task.promise;
    if (document.numPages > 30) throw new Error('Choose an invoice with up to 30 pages.');
    const rows: string[] = [];
    for (let page = 1; page <= document.numPages; page += 1) {
      const content = await (await document.getPage(page)).getTextContent();
      const byRow = new Map<number, { x: number; text: string }[]>();
      for (const item of content.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const position = Math.round(item.transform[5] / 3) * 3;
        const row = byRow.get(position) || [];
        row.push({ x: item.transform[4], text: item.str.trim() });
        byRow.set(position, row);
      }
      rows.push(
        ...[...byRow]
          .sort(([a], [b]) => b - a)
          .map(([, row]) =>
            row
              .sort((a, b) => a.x - b.x)
              .map((cell) => cell.text)
              .join('  '),
          ),
      );
    }
    return rows;
  } finally {
    await task.destroy();
  }
}

/** Turns invoice text rows into draft lines, exactly as the stacked form used to. */
function suggestLines(rows: string[]) {
  let quantityLast = false;
  return rows
    .flatMap((row) => {
      if (/^\s*(?:sku|(?:item|model)\s+code)\s{2,}.+?\s{2,}(?:qty|quantity)\s*$/i.test(row)) {
        quantityLast = true;
        return [];
      }
      const match = row.match(
        quantityLast
          ? /^([\w.-]{3,80})\s{2,}([^\d].+?)\s{2,}(\d{1,4})$/i
          : /^([\w.-]{3,80})\s+(.+?)\s+(?:qty|quantity)\s*:?\s*(\d{1,4})$/i,
      );
      if (!match || /^(?:total|subtotal|invoice|amount)$/i.test(match[1])) return [];
      return [{ ...newRow(), sku: match[1].toUpperCase(), name: match[2], quantity: match[3] }];
    })
    .slice(0, maxRows);
}

/**
 * The purchase entry sheet: a header strip whose values fill blank cells, then one row per
 * purchase line. Rows are grouped into purchases by date, vendor and invoice when saved.
 */
export function PurchaseSheet({ onSaved }: { onSaved: (saved: SavedPurchase[]) => void }) {
  const { csrfToken } = useRole();
  const columnState = usePurchaseColumns();
  const customColumns = columnState.visible.filter((column) => isCustom(column.id));
  const [configure, setConfigure] = useState(false);
  const [popup, setPopup] = useState<CSSProperties>();
  const modeName = useId();
  const [rows, setRows] = useState<Row[]>(blankRows);
  const [purchaseName, setPurchaseName] = useState('');
  const [purchaseDate, setPurchaseDate] = useState(today);
  const [supplier, setSupplier] = useState('');
  const [invoiceReference, setInvoiceReference] = useState('');
  const [recordOnly, setRecordOnly] = useState(false);
  const [pdf, setPdf] = useState<{ hash: string; rows: string[]; name: string }>();
  const [busy, setBusy] = useState<'' | 'reading' | 'saving'>('');
  const [message, setMessage] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [models, setModels] = useState<Record<string, Model | null>>({});
  const [suggest, setSuggest] = useState<{
    rowId: string;
    items: Model[];
    active: number;
  }>();
  const [focusedSku, setFocusedSku] = useState<string>();
  const grid = useRef<HTMLTableElement>(null);
  const pendingFocus = useRef<{ row: number; col: number }>(undefined);

  // Visible columns in the saved order; SKU and product name are always among them.
  const keys: string[] = columnState.visible.map((column) => column.id);
  const labelOf = (key: string) => columnState.columns.find((c) => c.id === key)?.label ?? key;

  // Confirm each typed SKU against the catalogue once it looks like a code.
  const unknownSkus = [
    ...new Set(rows.map((row) => norm(row.sku)).filter((sku) => skuPattern.test(sku))),
  ].filter((sku) => !(sku in models));
  const lookupKey = unknownSkus.join('|');
  useEffect(() => {
    if (!lookupKey) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void Promise.all(
        lookupKey.split('|').map((sku) =>
          request<{ items: Model[] }>(`/admin/products?limit=6&q=${encodeURIComponent(sku)}`, {
            signal: controller.signal,
          }).then(
            (r) => [sku, r.items.find((item) => item.sku.toUpperCase() === sku) ?? null] as const,
            () => null,
          ),
        ),
      ).then((found) => {
        if (controller.signal.aborted) return;
        setModels((old) => {
          const next = { ...old };
          for (const entry of found) if (entry) next[entry[0]] = entry[1];
          return next;
        });
      });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [lookupKey]);

  // Type-ahead list for the SKU cell that has focus: search by name or code.
  const focusedRow = rows.find((row) => row.id === focusedSku);
  const searchText = focusedRow?.sku.trim() ?? '';
  useEffect(() => {
    if (!focusedSku || searchText.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void request<{ items: Model[] }>(
        `/admin/products?limit=6&q=${encodeURIComponent(searchText)}`,
        { signal: controller.signal },
      ).then(
        (r) => {
          if (controller.signal.aborted) return;
          setSuggest({ rowId: focusedSku, items: r.items, active: -1 });
          setModels((old) => {
            const next = { ...old };
            for (const item of r.items) next[item.sku.toUpperCase()] = item;
            return next;
          });
        },
        () => {},
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [focusedSku, searchText]);
  // The suggestion list floats above the sheet (position: fixed) so the sheet's scroll box
  // cannot clip it on phones. It follows its SKU cell while anything scrolls or resizes and is
  // kept inside the screen.
  const anchorRow = suggest?.items.length ? suggest.rowId : undefined;
  const optionCount = suggest?.items.length ?? 0;
  useLayoutEffect(() => {
    if (!anchorRow) return;
    const place = () => {
      const anchor = grid.current?.querySelector(`[data-sku-anchor="${anchorRow}"]`);
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(420, window.innerWidth - 16);
      const height = Math.min(optionCount * 38 + 10, 260);
      const below = window.innerHeight - rect.bottom;
      setPopup({
        width,
        maxHeight: height,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        top:
          below >= height + 4 || below >= rect.top
            ? rect.bottom + 2
            : Math.max(8, rect.top - height - 2),
      });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [anchorRow, optionCount]);
  const dirty = rows.some((row) => !isBlank(row));
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = undefined;
    focusNear(target.row, target.col);
  });

  function cellAt(row: number, col: number) {
    const element = grid.current?.querySelector<HTMLElement>(`[data-cell="${row}:${col}"]`);
    return element && !(element as HTMLInputElement).disabled ? element : null;
  }
  function focusElement(element: HTMLElement) {
    element.focus();
    if (element instanceof HTMLInputElement) element.select();
  }
  /** Focuses the cell, or the nearest editable one in that row (right first, then left). */
  function focusNear(row: number, col: number) {
    for (let offset = 0; offset < keys.length; offset += 1) {
      const element = cellAt(row, col + offset) ?? cellAt(row, col - offset);
      if (element) {
        focusElement(element);
        return true;
      }
    }
    return false;
  }
  function step(row: number, col: number, direction: 1 | -1) {
    let r = row;
    let c = col + direction;
    while (r >= 0 && r < rows.length) {
      while (c >= 0 && c < keys.length) {
        const element = cellAt(r, c);
        if (element) {
          focusElement(element);
          return true;
        }
        c += direction;
      }
      r += direction;
      c = direction === 1 ? 0 : keys.length - 1;
    }
    return false;
  }
  function moveDown(row: number, col: number) {
    if (row + 1 < rows.length) {
      focusNear(row + 1, col);
    } else if (rows.length < maxRows) {
      edit(() => setRows((old) => [...old, newRow()]));
      pendingFocus.current = { row: row + 1, col };
    }
  }

  function edit(change: () => void) {
    change();
    setMessage('');
  }
  function update(id: string, changes: Partial<Row>) {
    edit(() => setRows((old) => old.map((row) => (row.id === id ? { ...row, ...changes } : row))));
  }
  function setCell(row: Row, key: string, raw: string): Row {
    const value = raw.trim();
    if (key === 'costTotal') return row;
    if (key === 'stockType') return { ...row, stockType: /^c/i.test(value) ? 'Custom' : 'Regular' };
    if (key === 'stockSource') {
      const source = (['Vendor', 'Other', 'Unknown'] as const).find(
        (option) => option.toLowerCase() === value.toLowerCase(),
      );
      return { ...row, stockSource: source ?? 'Unknown' };
    }
    if (key === 'sku') return { ...row, sku: value.toUpperCase() };
    if (key === 'date') return { ...row, date: toIsoDate(value) || value };
    if (['quantity', 'cost', 'sticker', 'price'].includes(key))
      return { ...row, [key]: numeric(value) };
    if ((textFields as string[]).includes(key)) return { ...row, [key]: value };
    return { ...row, custom: { ...row.custom, [key]: value } };
  }

  function paste(event: ClipboardEvent<HTMLElement>, rowIndex: number, col: number) {
    const text = event.clipboardData.getData('text');
    if (!text.includes('\t') && !text.includes('\n')) return;
    event.preventDefault();
    const block = text
      .replace(/\r/g, '')
      .replace(/\n+$/, '')
      .split('\n')
      .map((line) => line.split('\t'));
    edit(() =>
      setRows((old) => {
        const next = [...old];
        block.forEach((cells, r) => {
          const at = rowIndex + r;
          if (at >= maxRows) return;
          while (next.length <= at) next.push(newRow());
          next[at] = cells.reduce(
            (row, value, c) => (keys[col + c] ? setCell(row, keys[col + c], value) : row),
            next[at],
          );
        });
        return next;
      }),
    );
  }

  function keyDown(event: KeyboardEvent<HTMLElement>, rowIndex: number, col: number) {
    const row = rows[rowIndex];
    const list = keys[col] === 'sku' && suggest?.rowId === row.id ? suggest.items : [];
    if (list.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setSuggest({ ...suggest!, active: (suggest!.active + delta + list.length) % list.length });
      return;
    }
    if (list.length && event.key === 'Escape') {
      event.stopPropagation();
      setSuggest(undefined);
      return;
    }
    if (event.key === 'Tab') {
      if (step(rowIndex, col, event.shiftKey ? -1 : 1)) event.preventDefault();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (list.length && suggest!.active >= 0) {
        pick(row.id, list[suggest!.active]);
        return;
      }
      setSuggest(undefined);
      if (event.shiftKey) focusNear(Math.max(0, rowIndex - 1), col);
      else moveDown(rowIndex, col);
      return;
    }
    if (event.target instanceof HTMLSelectElement) return;
    if (event.key === 'ArrowDown' && rowIndex + 1 < rows.length) {
      event.preventDefault();
      focusNear(rowIndex + 1, col);
    } else if (event.key === 'ArrowUp' && rowIndex > 0) {
      event.preventDefault();
      focusNear(rowIndex - 1, col);
    }
  }

  function pick(rowId: string, model: Model) {
    setModels((old) => ({ ...old, [model.sku.toUpperCase()]: model }));
    update(rowId, { sku: model.sku.toUpperCase() });
    setSuggest(undefined);
  }

  async function importPdf(file: File) {
    setMessage('');
    if (file.size > 10 * 1024 * 1024) {
      setMessage('Choose a PDF under 10 MB.');
      return;
    }
    setBusy('reading');
    try {
      const bytes = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hash = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      const text = await readInvoice(bytes);
      const lines = suggestLines(text);
      setPdf({ hash, rows: text, name: file.name });
      edit(() => setRows(lines.length ? [...lines, newRow()] : blankRows()));
      setShowAll(false);
      setTouched(new Set());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not read this PDF.');
    } finally {
      setBusy('');
    }
  }

  // ---- Checks: only what is really needed -------------------------------------------------
  type Kind = 'existing' | 'new' | 'checking';
  const kindOf = (row: Row): Kind => {
    const sku = norm(row.sku);
    if (sku && models[sku]) return 'existing';
    if (skuPattern.test(sku) && !(sku in models)) return 'checking';
    return 'new';
  };
  const headerDate = toIsoDate(purchaseDate) || today();
  const effective = (row: Row) => ({
    date: (row.date.trim() ? toIsoDate(row.date) : '') || headerDate,
    supplier: row.supplier.trim() || supplier.trim(),
    invoice: row.invoice.trim() || invoiceReference.trim(),
  });
  function problems(row: Row): Record<string, string> {
    const bad: Record<string, string> = {};
    if (isBlank(row)) return bad;
    const kind = kindOf(row);
    if (row.date.trim() && !toIsoDate(row.date)) bad.date = 'Use a date like 19/12/2026';
    if (kind === 'checking') bad.sku = 'Checking…';
    else if (kind === 'new' && !row.name.trim())
      bad[row.sku.trim() ? 'sku' : 'name'] = row.sku.trim()
        ? 'Not found · type a product name to add it'
        : 'Enter an SKU or product name';
    if (kind === 'existing' && !recordOnly && !models[norm(row.sku)]!.serialTracking)
      bad.sku = 'Turn on serial tracking for this model, or choose Record only';
    const qty = Number(row.quantity);
    if (row.quantity.trim()) {
      if (!Number.isInteger(qty) || qty < 1 || qty > 1000) bad.quantity = '1 to 1000';
    } else if (!recordOnly) bad.quantity = 'Qty to receive';
    for (const key of ['cost', 'sticker', 'price'] as const)
      if (row[key].trim() && !isAmount(row[key])) bad[key] = 'Enter an amount';
    if (
      kind === 'new' &&
      !bad.sticker &&
      !bad.price &&
      row.sticker.trim() &&
      row.price.trim() &&
      rupeesToPaise(numeric(row.sticker)) < rupeesToPaise(numeric(row.price))
    )
      bad.sticker = 'Below selling price';
    for (const column of customColumns) {
      const problem = customProblem(column, row.custom[column.id] ?? '');
      if (problem) bad[column.id] = problem;
    }
    return bad;
  }
  const filled = rows.filter((row) => !isBlank(row));
  const rowProblems = new Map(rows.map((row) => [row.id, problems(row)]));
  const qtyOf = (row: Row) => Number(row.quantity) || 0;
  const costOf = (row: Row) => (row.cost.trim() ? rupeesToPaise(numeric(row.cost)) : null);
  const totalQty = filled.reduce((sum, row) => sum + qtyOf(row), 0);
  const totalCost = filled.reduce((sum, row) => sum + qtyOf(row) * (costOf(row) ?? 0), 0);
  const groupKey = (row: Row) => {
    const e = effective(row);
    return `${e.date}\u001f${e.supplier.toLowerCase()}\u001f${e.invoice.toLowerCase()}`;
  };
  const groupCount = new Set(filled.map(groupKey)).size;
  const badCount = [...rowProblems.values()].filter((bad) => Object.keys(bad).length).length;
  const shown = (rowId: string, key: string) =>
    showAll || touched.has(`${rowId}:${key}`) ? rowProblems.get(rowId)?.[key] : undefined;
  const blur = (rowId: string, key: string) =>
    setTouched((old) => (old.has(`${rowId}:${key}`) ? old : new Set(old).add(`${rowId}:${key}`)));
  const firstModel = (row: Row | undefined) =>
    row ? (models[norm(row.sku)]?.name ?? row.name.trim()) : '';
  const placeholderName = suggestName(
    headerDate,
    supplier || filled[0]?.supplier,
    firstModel(filled[0]),
  );

  function itemFor(row: Row) {
    const custom = Object.fromEntries(
      customColumns
        .map((column) => [column.id, (row.custom[column.id] ?? '').trim()] as const)
        .filter(([, value]) => value),
    );
    const amount = (value: string) => (value.trim() ? rupeesToPaise(numeric(value)) : undefined);
    return {
      ...(row.quantity.trim() ? { quantity: Number(row.quantity) } : {}),
      stockType: row.stockType,
      stockSource: row.stockSource,
      ...(costOf(row) !== null ? { purchasePricePaise: costOf(row) } : {}),
      ...(Object.keys(custom).length ? { customFields: custom } : {}),
      ...(kindOf(row) === 'existing'
        ? { sku: models[norm(row.sku)]!.sku.toUpperCase() }
        : {
            name: row.name.trim(),
            ...(row.brand.trim() ? { brand: row.brand.trim() } : {}),
            ...(row.series.trim() ? { series: row.series.trim() } : {}),
            ...(amount(row.price) !== undefined ? { pricePaise: amount(row.price) } : {}),
            ...(amount(row.sticker) !== undefined ? { mrpPaise: amount(row.sticker) } : {}),
          }),
    };
  }

  async function save() {
    if (busy) return;
    setShowAll(true);
    if (!filled.length) return setMessage('Type or paste at least one line.');
    if (badCount) {
      setMessage(`Check the highlighted ${badCount === 1 ? 'line' : 'lines'}.`);
      grid.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    const groups = new Map<string, Row[]>();
    for (const row of filled)
      groups.set(groupKey(row), [...(groups.get(groupKey(row)) ?? []), row]);
    for (const group of groups.values())
      if (group.reduce((sum, row) => sum + qtyOf(row), 0) > 1000)
        return setMessage('Receive up to 1,000 cars in one purchase.');
    setBusy('saving');
    setMessage('');
    const saved: SavedPurchase[] = [];
    const savedRows = new Set<string>();
    try {
      for (const group of groups.values()) {
        const where = effective(group[0]);
        const name =
          purchaseName.trim() || suggestName(where.date, where.supplier, firstModel(group[0]));
        const result = await mutate<Omit<SavedPurchase, 'name'>>(
          '/admin/supplier-receipts',
          {
            // The PDF identifies the purchase only when everything on the sheet is one purchase.
            ...(pdf?.hash && groups.size === 1 ? { fileHash: pdf.hash } : {}),
            name,
            purchaseDate: where.date,
            recordOnly,
            supplier: where.supplier,
            invoiceReference: where.invoice,
            items: group.map(itemFor),
          },
          csrfToken,
        );
        saved.push({ ...result, name });
        group.forEach((row) => savedRows.add(row.id));
      }
    } catch (error) {
      setMessage(
        (saved.length
          ? `${saved.length} ${saved.length === 1 ? 'purchase was' : 'purchases were'} saved; the lines still shown were not. `
          : '') + (error as Error).message,
      );
    } finally {
      setBusy('');
    }
    if (!saved.length) return;
    const left = rows.filter((row) => !savedRows.has(row.id) && !isBlank(row));
    setRows(left.length ? [...left, newRow()] : blankRows());
    if (!left.length) {
      setPurchaseName('');
      setInvoiceReference('');
      setPdf(undefined);
      setShowAll(false);
      setTouched(new Set());
    }
    onSaved(saved);
  }

  function discard() {
    setRows(blankRows());
    setPurchaseName('');
    setInvoiceReference('');
    setPdf(undefined);
    setShowAll(false);
    setTouched(new Set());
    setMessage('');
  }

  // ---- Rendering --------------------------------------------------------------------------
  function cell(
    row: Row,
    rowIndex: number,
    key: string,
    control: (common: Record<string, unknown>) => ReactNode,
    extra = '',
  ) {
    const col = keys.indexOf(key);
    const problem = shown(row.id, key);
    const common = {
      'data-cell': `${rowIndex}:${col}`,
      'aria-label': `${labelOf(key).replace(/ ₹$/, '')} row ${rowIndex + 1}`,
      'aria-invalid': problem ? true : undefined,
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => keyDown(event, rowIndex, col),
      onPaste: (event: ClipboardEvent<HTMLElement>) => paste(event, rowIndex, col),
      onBlur: () => blur(row.id, key),
    };
    return (
      <td key={key} className={`${problem ? 'pg-bad' : ''} ${extra}`}>
        {control(common)}
        {problem && <small className="pg-cellmsg">{problem}</small>}
      </td>
    );
  }
  const readOnly = (key: string, content: ReactNode, extra = '') => (
    <td key={key} className={`pg-ro ${extra}`}>
      {content}
    </td>
  );
  const dash = <span className="pg-muted">—</span>;
  const disabled = busy !== '';
  const numeric_ = new Set(['quantity', 'cost', 'sticker', 'price', 'costTotal']);
  const headClass = (key: string) =>
    numeric_.has(key) || columnState.columns.find((c) => c.id === key)?.type === 'number'
      ? 'pg-num'
      : key === 'sku'
        ? 'pg-sku-col'
        : key === 'name'
          ? 'pg-name-col'
          : '';

  function renderCell(key: string, row: Row, index: number) {
    const kind = kindOf(row);
    const model = kind === 'existing' ? models[norm(row.sku)]! : null;
    const text = (field: TextField, extra = '', numberLike = false, placeholder = '') =>
      cell(
        row,
        index,
        field,
        (common) => (
          <input
            {...common}
            value={row[field]}
            placeholder={placeholder}
            inputMode={numberLike ? 'decimal' : undefined}
            onChange={(e) => update(row.id, { [field]: e.target.value })}
          />
        ),
        extra,
      );
    switch (key) {
      case 'date':
        return text('date', 'pg-date-col', false, headerDate);
      case 'supplier':
        return text('supplier', 'pg-vendor-col', false, supplier);
      case 'invoice':
        return text('invoice', '', false, invoiceReference);
      case 'sku': {
        const options = suggest?.rowId === row.id && focusedSku === row.id ? suggest.items : [];
        return cell(
          row,
          index,
          'sku',
          (common) => (
            <div className="pg-lookup">
              <input
                {...common}
                data-sku-anchor={row.id}
                value={row.sku}
                placeholder={index === 0 ? 'Code or name' : ''}
                autoComplete="off"
                role="combobox"
                aria-expanded={options.length > 0}
                aria-controls={`pg-options-${row.id}`}
                onFocus={(e) => {
                  setFocusedSku(row.id);
                  e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                }}
                onBlur={() => {
                  blur(row.id, 'sku');
                  // Let a click on an option land before the list closes.
                  setTimeout(() => setFocusedSku((id) => (id === row.id ? undefined : id)), 150);
                }}
                onChange={(e) => update(row.id, { sku: e.target.value })}
              />
              {options.length > 0 && popup && (
                <ul className="pg-options" id={`pg-options-${row.id}`} role="listbox" style={popup}>
                  {options.map((item, option) => (
                    <li key={item.sku} role="option" aria-selected={option === suggest!.active}>
                      <button
                        type="button"
                        tabIndex={-1}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pick(row.id, item)}
                      >
                        {item.name} · {item.sku}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {kind === 'new' && row.sku.trim() && row.name.trim() && !shown(row.id, 'sku') && (
                <small className="pg-tag">New model</small>
              )}
            </div>
          ),
          'pg-sku-col',
        );
      }
      case 'name':
        return model
          ? readOnly(
              'name',
              <span title={row.name ? `Invoice text: ${row.name}` : undefined}>{model.name}</span>,
              'pg-name-col',
            )
          : text('name', 'pg-name-col');
      case 'brand':
        return model ? readOnly('brand', model.brand || dash) : text('brand');
      case 'series':
        return model ? readOnly('series', model.series || dash) : text('series');
      case 'quantity':
        return text('quantity', 'pg-num pg-narrow', true);
      case 'cost':
        return text('cost', 'pg-num pg-narrow', true);
      case 'sticker':
        return model
          ? readOnly('sticker', model.mrpPaise ? money(model.mrpPaise) : dash, 'pg-num')
          : text('sticker', 'pg-num pg-narrow', true);
      case 'price':
        return model
          ? readOnly('price', model.pricePaise ? money(model.pricePaise) : dash, 'pg-num')
          : text('price', 'pg-num pg-narrow', true);
      case 'costTotal': {
        const qty = qtyOf(row);
        const cost = costOf(row);
        return readOnly(
          'costTotal',
          qty && cost !== null ? money(qty * cost) : dash,
          'pg-num pg-calc',
        );
      }
      case 'stockType':
        return cell(row, index, 'stockType', (common) => (
          <select
            {...common}
            value={row.stockType}
            onChange={(e) => update(row.id, { stockType: e.target.value as StockType })}
          >
            <option>Regular</option>
            <option>Custom</option>
          </select>
        ));
      case 'stockSource':
        return row.stockType === 'Custom'
          ? cell(row, index, 'stockSource', (common) => (
              <select
                {...common}
                value={row.stockSource}
                onChange={(e) => update(row.id, { stockSource: e.target.value as StockSource })}
              >
                <option>Vendor</option>
                <option>Other</option>
                <option>Unknown</option>
              </select>
            ))
          : readOnly('stockSource', dash);
      default: {
        const column = customColumns.find((c) => c.id === key);
        if (!column) return readOnly(key, dash);
        return cell(
          row,
          index,
          column.id,
          (common) => (
            <input
              {...common}
              type={column.type === 'date' ? 'date' : 'text'}
              inputMode={column.type === 'number' ? 'decimal' : undefined}
              maxLength={500}
              value={row.custom[column.id] ?? ''}
              onChange={(e) =>
                update(row.id, { custom: { ...row.custom, [column.id]: e.target.value } })
              }
            />
          ),
          column.type === 'number' ? 'pg-num' : '',
        );
      }
    }
  }

  const unsaved = filled.length;
  return (
    <section className="panel table-panel psheet pg-sheet" aria-label="New purchase sheet">
      <div className="psheet-bar">
        <p>
          <b>New purchase.</b> Type or paste from Excel. Only an SKU or product name is needed (plus
          Qty to receive stock).
        </p>
        <div className="psheet-actions">
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={configure}
            onClick={() => setConfigure(!configure)}
          >
            <Columns3 size={15} /> Columns
          </button>
          <div className="pg-mode" role="radiogroup" aria-label="When saved">
            <div>
              <label>
                <input
                  type="radio"
                  name={modeName}
                  checked={!recordOnly}
                  onChange={() => edit(() => setRecordOnly(false))}
                />
                Receive stock
              </label>
              <label>
                <input
                  type="radio"
                  name={modeName}
                  checked={recordOnly}
                  onChange={() => edit(() => setRecordOnly(true))}
                />
                Record only
              </label>
            </div>
          </div>
          {unsaved > 0 && (
            <span className="psheet-count" role="status">
              {unsaved} unsaved
            </span>
          )}
          <button
            type="button"
            className="btn btn-small"
            disabled={!dirty || disabled}
            onClick={discard}
          >
            Discard
          </button>
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={!unsaved || disabled}
            onClick={() => void save()}
          >
            {busy === 'saving' ? 'Saving…' : `Save ${unsaved} ${unsaved === 1 ? 'line' : 'lines'}`}
          </button>
        </div>
      </div>
      {configure && (
        <ColumnsPanel
          columns={columnState.columns}
          save={columnState.save}
          onClose={() => setConfigure(false)}
        />
      )}
      <fieldset className="pg-entry" disabled={busy === 'saving'}>
        <div className="pg-head">
          <label className="pg-grow">
            Purchase name
            <input
              value={purchaseName}
              maxLength={160}
              placeholder={placeholderName}
              onChange={(e) => edit(() => setPurchaseName(e.target.value))}
            />
          </label>
          <label>
            Purchase date
            <input
              type="date"
              value={purchaseDate}
              onChange={(e) => edit(() => setPurchaseDate(e.target.value))}
            />
          </label>
          <label className="pg-grow-sm">
            Supplier
            <input
              value={supplier}
              maxLength={160}
              placeholder="Optional"
              onChange={(e) => edit(() => setSupplier(e.target.value))}
            />
          </label>
          <label>
            Invoice no.
            <input
              value={invoiceReference}
              maxLength={120}
              placeholder="Optional"
              onChange={(e) => edit(() => setInvoiceReference(e.target.value))}
            />
          </label>
          <label className="btn btn-small pg-upload">
            {busy === 'reading' ? 'Reading PDF…' : pdf ? 'Replace PDF' : 'Import supplier PDF'}
            <input
              type="file"
              accept=".pdf,application/pdf"
              aria-label="Supplier invoice PDF"
              disabled={disabled}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void importPdf(file);
              }}
            />
          </label>
        </div>
        {pdf && (
          <div className="pg-pdfnote">
            Lines pre-filled from <b>{pdf.name}</b>.{' '}
            {pdf.rows.length ? (
              <details>
                <summary>Show the PDF text</summary>
                <pre className="supplier-pdf-text">{pdf.rows.join('\n')}</pre>
              </details>
            ) : (
              'No selectable text was found — enter the lines below.'
            )}
          </div>
        )}
        {(message || columnState.error) && (
          <p className="form-error pg-message" role="alert">
            {message || columnState.error}
          </p>
        )}
        <div className="pg-scroll pg-entry-scroll">
          <table className="pg-table pg-entry-table" ref={grid}>
            <thead>
              <tr>
                <th className="pg-rownum">#</th>
                {keys.map((key) => (
                  <th key={key} className={headClass(key)}>
                    {labelOf(key)}
                  </th>
                ))}
                <th aria-label="Delete row" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr
                  key={row.id}
                  className={kindOf(row) === 'new' && row.name.trim() ? 'pg-newrow' : ''}
                >
                  <td className="pg-rownum">{index + 1}</td>
                  {keys.map((key) => renderCell(key, row, index))}
                  <td className="pg-remove">
                    <button
                      type="button"
                      className="pg-iconbtn"
                      aria-label={`Delete row ${index + 1}`}
                      title="Delete row"
                      onClick={() =>
                        edit(() =>
                          setRows((old) =>
                            old.length === 1 ? [newRow()] : old.filter((r) => r.id !== row.id),
                          ),
                        )
                      }
                    >
                      ×
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td className="pg-rownum" />
                {keys.map((key, i) => (
                  <td key={key} className={numeric_.has(key) ? 'pg-num pg-total' : ''}>
                    {key === 'quantity'
                      ? totalQty
                      : key === 'costTotal'
                        ? money(totalCost)
                        : i === 0
                          ? `${unsaved} ${unsaved === 1 ? 'line' : 'lines'}`
                          : ''}
                  </td>
                ))}
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        <div className="pg-sheetfoot">
          <button
            type="button"
            className="btn btn-small"
            disabled={rows.length >= maxRows}
            onClick={() => {
              edit(() => setRows((old) => [...old, newRow()]));
              pendingFocus.current = { row: rows.length, col: 0 };
            }}
          >
            <Plus size={15} /> Add row
          </button>
          <span className="pg-muted">
            {unsaved} {unsaved === 1 ? 'line' : 'lines'} · {totalQty}{' '}
            {totalQty === 1 ? 'car' : 'cars'} · {money(totalCost)}
            {groupCount > 1 && ` · ${groupCount} purchases`} ·{' '}
            {recordOnly ? 'record only, stock unchanged' : 'receives stock and creates barcodes'}.
            Blank date, vendor or invoice cells use the values above. Tab moves right · Enter moves
            down.
          </span>
        </div>
      </fieldset>
    </section>
  );
}
