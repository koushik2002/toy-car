import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams, useParams } from 'react-router-dom';
import { ArrowDownToLine, Barcode, PackageCheck, ShoppingBasket } from 'lucide-react';
import { apiBase, money, mutate, request, send } from '../api';
import { ErrorPanel, PageLoading } from '../ui';
import { useResource } from '../useResource';
import { BillingPage } from './Billing';
import {
  dash,
  EventGrid,
  rupeeCell,
  splitCells,
  useGridState,
  type GridColumn,
  type GridRow,
} from './EventGrid';
import { newKey, PageHeading, rupeesToPaise, useRole } from './shared';

type CustomFields = Record<string, string>;
type EventRecord = {
  id: string;
  name: string | null;
  event_date: string | null;
  closed_at: string | null;
  cash_float_paise: number;
  custom_fields?: CustomFields;
  cars_taken?: number;
  sales_paise?: number;
  closing: {
    cashCounted: number;
    upiCounted: number;
    cardCounted?: number;
    cardDifference?: number;
    cashDifference: number;
    upiDifference: number;
    note: string;
    uncounted?: string[];
    countedStock: Record<string, number>;
    missingUnits?: EventUnit[];
    missingReason?: string;
  } | null;
};
type EventUnit = { product_id: string; serial_code: string };
type StockLine = {
  product_id: string;
  sku: string;
  name: string;
  taken: number;
  sold: number;
  serial_tracking: boolean;
  custom_fields?: CustomFields;
};
type EventDetail = {
  event: EventRecord;
  cashiers?: string[];
  stock: StockLine[];
  expectedUnits: EventUnit[];
  sales: {
    id: string;
    invoice_number: string;
    customer_name: string;
    payment_method: string;
    total_paise: number;
    items: { sku: string; name: string; quantity: number; line_total_paise: number }[];
  }[];
  expenses: {
    id: string;
    description: string | null;
    method: string;
    amount_paise: number;
    custom_fields?: CustomFields;
  }[];
  cashSales: number;
  upiSales: number;
  cardSales: number;
  cashExpenses: number;
  upiExpenses: number;
  cashAdjustments: { id: string; delta_paise: number; reason: string | null }[];
  cashAdjustmentPaise: number;
};
type Product = {
  id: string;
  name: string;
  sku: string;
  available: number;
  pricePaise: number;
  serialTracking?: boolean;
  scannedSerialCode?: string;
  scannedUnitState?: string;
  scannedEventId?: string | null;
};
const value = (form: FormData, field: string) => String(form.get(field) ?? '').trim();
const rupees = (paise: number) => String(paise / 100);
const day = (date: string | null) => date?.slice(0, 10) ?? '';
const optional = (text: string | undefined) => (text ?? '').trim() || null;

async function findProducts(code: string) {
  return (await request<{ items: Product[] }>(`/billing/products?q=${encodeURIComponent(code)}`))
    .items;
}
async function findUnit(code: string) {
  const items = await findProducts(code);
  const product = items.find((item) => item.scannedSerialCode?.toUpperCase() === code);
  if (!product?.scannedSerialCode)
    throw new Error(`No car matches ${code}. Check its label and try again.`);
  return { ...product, serial: product.scannedSerialCode };
}

function useEventScanner(handle: (code: string) => Promise<void>) {
  const input = useRef<HTMLInputElement>(null);
  const queue = useRef(Promise.resolve());
  const [pending, setPending] = useState(0);
  const [error, setError] = useState('');

  function scan() {
    const field = input.current;
    const code = field?.value.trim().toUpperCase();
    if (!field || !code || field.matches(':disabled')) return;
    field.value = '';
    field.focus();
    setPending((count) => count + 1);
    queue.current = queue.current.then(async () => {
      setError('');
      try {
        await handle(code);
      } catch (reason) {
        setError((reason as Error).message);
      } finally {
        setPending((count) => count - 1);
      }
    });
  }

  return { input, pending, error, scan };
}

function EntryForm({
  title,
  button,
  children,
  save,
  disabled = false,
}: {
  title: string;
  button: string;
  children: ReactNode;
  save: (fields: FormData, key: string) => Promise<unknown>;
  disabled?: boolean;
}) {
  const inFlight = useRef(false);
  const submission = useRef<{ fingerprint: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (inFlight.current || disabled) return;
    const form = e.currentTarget;
    const fields = new FormData(form);
    const fingerprint = JSON.stringify([...fields]);
    if (submission.current?.fingerprint !== fingerprint)
      submission.current = { fingerprint, key: newKey() };
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await save(fields, submission.current.key);
      submission.current = null;
      form.reset();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <form className="panel billing-form" onSubmit={(e) => void submit(e)}>
      <h2>{title}</h2>
      <fieldset className="event-entry-fields" disabled={busy}>
        {children}
      </fieldset>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <button className="btn btn-primary" disabled={busy || disabled}>
        {busy ? 'Saving…' : button}
      </button>
    </form>
  );
}

function Amount({
  name,
  label,
  minimum = 0,
  defaultValue,
}: {
  name: string;
  label: string;
  minimum?: number;
  defaultValue?: string;
}) {
  return (
    <label>
      {label}
      <input
        name={name}
        type="number"
        min={minimum}
        max={1000000}
        step="0.01"
        defaultValue={defaultValue}
      />
    </label>
  );
}

function EventScanInput({
  scanner,
  label,
}: {
  scanner: ReturnType<typeof useEventScanner>;
  label: string;
}) {
  return (
    <div className="event-scan">
      <label>
        {label}
        <input
          ref={scanner.input}
          maxLength={80}
          placeholder="Scan or type the serial"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              scanner.scan();
            }
          }}
        />
      </label>
      <button className="btn" type="button" onClick={scanner.scan}>
        <Barcode size={17} aria-hidden="true" /> Add barcode
      </button>
      <p className={scanner.error ? 'form-error' : 'muted'} role="status">
        {scanner.error ||
          (scanner.pending ? `Checking ${scanner.pending}…` : 'Press Enter after typing a serial.')}
      </p>
    </div>
  );
}

type ScannedUnit = Awaited<ReturnType<typeof findUnit>>;
type StockMeta = { productId: string; serials: string[]; serialTracking: boolean };
const stockMeta = (row: GridRow) => row.meta as StockMeta | undefined;

/** The event's stock list: saved lines plus unsaved rows being packed, in one spreadsheet. */
function EventStockSheet({
  eventId,
  event,
  stock,
  taking,
  superAdmin,
  reload,
}: {
  eventId: string;
  event: EventRecord;
  stock: StockLine[];
  taking: boolean;
  superAdmin: boolean;
  reload: () => void;
}) {
  const { csrfToken } = useRole();
  const grid = useGridState();
  const draftsRef = useRef<GridRow[]>([]);
  draftsRef.current = grid.drafts;
  const queue = useRef(Promise.resolve());
  const [message, setMessage] = useState('');
  const open = !event.closed_at;

  async function addByLookup(text: string, quantity?: number, fromKey?: string) {
    const code = text.trim();
    if (!code) return;
    const upper = code.toUpperCase();
    const duplicate = draftsRef.current.some((row) => stockMeta(row)?.serials.includes(upper));
    if (duplicate) throw new Error(`${upper} is already on this packing list.`);
    const items = await findProducts(code);
    const unit = items.find((item) => item.scannedSerialCode?.toUpperCase() === upper);
    let product: Product | undefined;
    let serial: string | undefined;
    if (unit) {
      if (unit.scannedUnitState !== 'available')
        throw new Error(
          `${unit.name} (${upper}) is ${unit.scannedUnitState || 'unavailable'} and cannot be taken.`,
        );
      product = unit;
      serial = unit.scannedSerialCode;
    } else {
      product =
        items.find((item) => item.sku.toUpperCase() === upper) ??
        (items.length === 1 ? items[0] : undefined);
      if (!product)
        throw new Error(
          items.length
            ? `Several products match “${code}”. Type the full SKU.`
            : `No product matches “${code}”.`,
        );
    }
    const others = draftsRef.current.filter((row) => row.key !== fromKey);
    const existing = others.find((row) => stockMeta(row)?.productId === product.id);
    const target = existing ?? draftsRef.current.find((row) => row.key === fromKey);
    const before = stockMeta(target ?? ({} as GridRow));
    const meta: StockMeta = {
      productId: product.id,
      serials: [...(before?.serials ?? []), ...(serial ? [serial.toUpperCase()] : [])],
      serialTracking: Boolean(product.serialTracking || serial),
    };
    const quantityText = meta.serialTracking
      ? String(meta.serials.length)
      : String((existing ? Number(existing.values.taken) || 0 : 0) + (quantity ?? 1));
    const values = { find: product.sku, name: product.name, taken: quantityText };
    if (target) {
      grid.patchDraft(target.key, values, meta);
      if (existing && fromKey) grid.removeRow({ key: fromKey, values: {}, draft: true });
    } else grid.addDraft(values, meta);
    setMessage(`${product.name} added to the packing list.`);
  }
  function lookup(text: string, quantity?: number, fromKey?: string) {
    queue.current = queue.current.then(async () => {
      setMessage('');
      try {
        await addByLookup(text, quantity, fromKey);
      } catch (reason) {
        setMessage((reason as Error).message);
      }
    });
  }
  const scanner = useEventScanner(async (code) => {
    await addByLookup(code);
  });

  const closedLabel = open ? 'Expected back' : 'Returned';
  const columns: GridColumn[] = [
    {
      id: 'find',
      label: taking ? 'SKU / scan' : 'SKU',
      kind: 'text',
      pinned: true,
      width: 170,
      editable: (row) => Boolean(row.draft && !stockMeta(row)),
    },
    { id: 'name', label: 'Product', kind: 'static', width: 200 },
    {
      id: 'taken',
      label: 'Packed',
      kind: 'number',
      width: 90,
      editable: (row) => Boolean(row.draft && !stockMeta(row)?.serialTracking),
    },
    {
      id: 'serials',
      label: 'Scanned cars',
      kind: 'static',
      width: 180,
      text: (row) => {
        const meta = stockMeta(row);
        if (!meta) return '';
        return meta.serials.length ? meta.serials.join(', ') : 'Scan each car';
      },
    },
    { id: 'sold', label: 'Sold', kind: 'static', width: 80 },
    { id: 'back', label: closedLabel, kind: 'static', width: 110 },
    { id: 'missing', label: 'Missing', kind: 'static', width: 140 },
  ];
  const rows: GridRow[] = stock.map((line) => {
    const missing =
      event.closing?.missingUnits?.filter((unit) => unit.product_id === line.product_id) ?? [];
    const back = event.closing?.countedStock?.[line.product_id] ?? line.taken - line.sold;
    return {
      key: line.product_id,
      keep: !(superAdmin && open && line.sold === 0),
      values: {
        find: line.sku,
        name: line.name,
        taken: String(line.taken),
        sold: String(line.sold),
        back: String(back),
        missing: missing.length
          ? `Missing ${missing.length} · ${missing.map((unit) => unit.serial_code).join(', ')}`
          : '0',
        ...line.custom_fields,
      },
    };
  });

  async function save() {
    const post = (fields: Record<string, unknown>) =>
      mutate(`/admin/events/${eventId}/entries`, { ...fields, entryId: newKey() }, csrfToken);
    try {
      for (const productId of grid.removed) await post({ kind: 'stock-remove', productId });
      const fieldRows = Object.entries(grid.edits)
        .map(([productId, cells]) => ({ productId, customFields: splitCells(cells).customFields }))
        .filter((row) => Object.keys(row.customFields).length);
      if (fieldRows.length)
        await send('PUT', `/admin/events/${eventId}/stock-fields`, { rows: fieldRows }, csrfToken);
      const items = grid.filledDrafts.map((row, index) => {
        const meta = stockMeta(row);
        if (!meta)
          throw new Error(
            `Row ${stock.length + index + 1}: press Enter to look up the product first.`,
          );
        const quantity = meta.serialTracking ? meta.serials.length : Number(row.values.taken);
        if (!Number.isInteger(quantity) || quantity < 1)
          throw new Error(`${row.values.name}: enter how many to take.`);
        if (meta.serialTracking && !meta.serials.length)
          throw new Error(`${row.values.name}: scan each car to take.`);
        return {
          productId: meta.productId,
          quantity,
          ...(meta.serialTracking ? { serialCodes: meta.serials } : {}),
          customFields: splitCells(row.values).customFields,
        };
      });
      const serialItems = items.filter((item) => item.serialCodes);
      if (serialItems.length) await post({ kind: 'stock-batch', items: serialItems });
      for (const item of items.filter((entry) => !entry.serialCodes))
        await post({ kind: 'stock', ...item });
      grid.clear();
      setMessage('');
    } finally {
      reload();
    }
  }

  return (
    <>
      {taking && (
        <div className="panel billing-form">
          <p>
            Scan each car as you pack it, or add a row and type a SKU or name. Check the list, then
            save to set those cars aside for this event.
          </p>
          <EventScanInput scanner={scanner} label="Scan a car to take" />
        </div>
      )}
      <EventGrid
        label="Event stock"
        scope="stock"
        columns={columns}
        rows={rows}
        grid={grid}
        csvName="event-stock"
        canAdd={taking}
        canDelete={open && superAdmin}
        addLabel="Add row"
        onAddRow={() => grid.addDraft()}
        onSave={save}
        onCellEnter={(row, column, text) => {
          if (column.id === 'find') lookup(text, undefined, row.key);
        }}
        onPasteMatrix={(matrix, at, visible) => {
          if (visible[at.col]?.id !== 'find') return false;
          for (const [code, count] of matrix) {
            const quantity = Number(count);
            if (code?.trim()) lookup(code, quantity > 0 ? quantity : undefined);
          }
          return true;
        }}
        note={[
          message,
          grid.drafts.length
            ? `${grid.drafts.length} ${grid.drafts.length === 1 ? 'row' : 'rows'} to take`
            : '',
        ]
          .filter(Boolean)
          .join(' · ')}
        empty="No stock taken yet."
      />
    </>
  );
}

type ReturnRow = {
  row: StockLine;
  expected: number;
  count: string;
  scanned: number;
  short: boolean;
  needsScans: boolean;
  effective: number;
  missing: EventUnit[];
};

/** Counting returned cars and reconciling the takings, both as small spreadsheets. */
function EventClose({
  event,
  stock,
  expectedUnits,
  superAdmin,
  totals,
  addEntry,
}: {
  event: EventRecord;
  stock: StockLine[];
  expectedUnits: EventUnit[];
  superAdmin: boolean;
  totals: { cash: number; upi: number; card: number };
  addEntry: (fields: Record<string, unknown>, key: string) => Promise<void>;
}) {
  const chosen = useRef(new Map<string, ScannedUnit>());
  const [returns, setReturns] = useState<ScannedUnit[]>([]);
  const [note, setNote] = useState('');
  const [missingReason, setMissingReason] = useState('');
  const counts = useGridState();
  const recon = useGridState();
  const scanner = useEventScanner(async (code) => {
    if (chosen.current.has(code)) throw new Error('This car has already been counted.');
    const unit = await findUnit(code);
    if (unit.scannedUnitState !== 'reserved' || unit.scannedEventId !== event.id)
      throw new Error(`${unit.name} is not an unsold car from this event.`);
    chosen.current.set(code, unit);
    setReturns([...chosen.current.values()]);
  });
  const serials: Record<string, string[]> = {};
  for (const unit of returns) (serials[unit.id] ??= []).push(unit.serial);
  const rows: ReturnRow[] = stock.map((row) => {
    const expected = row.taken - row.sold;
    const codes = serials[row.product_id] ?? [];
    const typed = counts.edits[row.product_id]?.counted;
    const count = codes.length ? String(codes.length) : (typed ?? (expected ? '' : '0'));
    const number = Number(count);
    const effective = row.serial_tracking ? codes.length : count === '' ? expected : number;
    const invalid = count !== '' && (!Number.isInteger(number) || number < 0 || number > expected);
    const short = !invalid && effective < expected;
    const needsScans = row.serial_tracking
      ? expected > 0 && (count === '' || number !== codes.length)
      : invalid || short;
    const missing =
      short && !needsScans
        ? expectedUnits.filter(
            (unit) =>
              unit.product_id === row.product_id &&
              !chosen.current.has(unit.serial_code.toUpperCase()),
          )
        : [];
    return { row, expected, count, scanned: codes.length, short, needsScans, effective, missing };
  });
  const missing = rows.flatMap((row) => row.missing);
  const blocked = rows.some((row) => row.needsScans);

  const countColumns: GridColumn[] = [
    { id: 'sku', label: 'SKU', kind: 'static', pinned: true, width: 130 },
    { id: 'name', label: 'Product', kind: 'static', width: 160 },
    { id: 'taken', label: 'Packed', kind: 'static', width: 70 },
    { id: 'sold', label: 'Sold', kind: 'static', width: 60 },
    { id: 'expected', label: 'Expected back', kind: 'static', width: 100 },
    {
      id: 'counted',
      label: 'Counted back',
      kind: 'number',
      width: 110,
      text: (row) => row.values.counted,
      editable: (row) => !(row.meta as ReturnRow).scanned,
    },
    { id: 'scanned', label: 'Scanned', kind: 'static', width: 80 },
    { id: 'status', label: 'Status', kind: 'static', width: 210 },
  ];
  const countRows: GridRow[] = rows.map((entry) => ({
    key: entry.row.product_id,
    keep: true,
    meta: entry,
    values: {
      sku: entry.row.sku,
      name: entry.row.name,
      taken: String(entry.row.taken),
      sold: String(entry.row.sold),
      expected: String(entry.expected),
      counted: entry.count,
      scanned: String(entry.scanned),
      status: entry.row.serial_tracking
        ? entry.needsScans
          ? entry.count === ''
            ? 'Scan the cars that came back, or type 0 if none did'
            : 'Scan the returned cars to match this count'
          : entry.short
            ? `${entry.missing.length} missing: ${entry.missing.map((unit) => unit.serial_code).join(', ')}`
            : 'All back'
        : entry.needsScans
          ? 'These cars have no serial labels, so they must all come back'
          : entry.count === ''
            ? 'Not counted: counted as all back'
            : 'All back',
    },
  }));

  const expected = {
    cash: totals.cash,
    upi: totals.upi,
    card: totals.card,
  };
  const reconRows: GridRow[] = [
    { key: 'cash', label: 'Cash', hint: 'Counted closing cash' },
    { key: 'upi', label: 'UPI', hint: 'Actual net UPI' },
    ...(totals.card ? [{ key: 'card', label: 'Card', hint: 'Actual card total' }] : []),
  ].map((entry) => ({
    key: entry.key,
    keep: true,
    values: {
      kind: entry.label,
      expected: money(expected[entry.key as keyof typeof expected]),
      counted: recon.edits[entry.key]?.counted ?? '',
    },
  }));
  const reconColumns: GridColumn[] = [
    { id: 'kind', label: 'Payment', kind: 'static', pinned: true, width: 130 },
    { id: 'expected', label: 'Expected', kind: 'static', width: 130 },
    { id: 'counted', label: 'Counted ₹', kind: 'number', width: 140 },
    {
      id: 'difference',
      label: 'Difference',
      kind: 'static',
      width: 150,
      render: (row) => {
        let counted: number | null;
        try {
          counted = rupeeCell(recon.edits[row.key]?.counted);
        } catch {
          return <i>{dash}</i>;
        }
        if (counted === null) return <i>{dash}</i>;
        const difference = counted - expected[row.key as keyof typeof expected];
        return (
          <span className={`esheet-pill ${difference ? 'is-warn' : 'is-open'}`}>
            {difference ? money(difference) : 'Matches'}
          </span>
        );
      },
      text: (row) => {
        try {
          const counted = rupeeCell(recon.edits[row.key]?.counted);
          return counted === null
            ? ''
            : money(counted - expected[row.key as keyof typeof expected]);
        } catch {
          return '';
        }
      },
    },
  ];

  return (
    <EntryForm
      title="Return unsold cars and close"
      button="Close and return unsold stock"
      disabled={scanner.pending > 0}
      save={(_fields, key) => {
        if (scanner.pending) throw new Error('Wait for the scanner to finish.');
        if (blocked)
          throw new Error('Scan or count the returned cars first, as shown in the Status column.');
        if (missing.length && !superAdmin)
          throw new Error('Ask the super admin to review the missing cars before closing.');
        const counted = (id: string) => {
          const paise = rupeeCell(recon.edits[id]?.counted);
          return paise === null ? {} : { [`${id}Paise`]: paise };
        };
        return addEntry(
          {
            kind: 'close',
            ...counted('cash'),
            ...counted('upi'),
            ...counted('card'),
            note: note.trim(),
            countedStock: Object.fromEntries(
              rows.map((entry) => [entry.row.product_id, entry.effective]),
            ),
            returnedSerials: serials,
            missingSerials: missing.map((unit) => unit.serial_code),
            missingReason: missingReason.trim(),
          },
          key,
        );
      }}
    >
      <p>
        Scan each numbered car that came back. Type a count for cars without serial labels. Leave a
        count empty if you did not count it.
      </p>
      {stock.some((row) => row.taken > row.sold) && (
        <EventScanInput scanner={scanner} label="Scan a car to return" />
      )}
      <EventGrid
        label="Count returns"
        columns={countColumns}
        rows={countRows}
        grid={counts}
        noBar
        csvName="event-returns"
        note={`${rows.reduce((sum, row) => sum + row.scanned, 0)} scanned`}
        empty="No stock was taken to this event."
        tools={
          returns.length > 0 && (
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                chosen.current.clear();
                setReturns([]);
              }}
            >
              Clear scans
            </button>
          )
        }
      />
      {rows.some((row) => row.short) && !superAdmin && (
        <p>Ask the super admin to review the missing cars before closing this event.</p>
      )}
      {superAdmin && missing.length > 0 && !blocked && (
        <div className="event-missing">
          <p>
            <b>
              {missing.length} {missing.length === 1 ? 'car' : 'cars'} will be marked missing:
            </b>{' '}
            {missing.map((unit) => unit.serial_code).join(', ')}. They stay out of sale stock; only
            the cars you counted as returned go back to inventory.
          </p>
          <label>
            Reason for missing cars (optional)
            <textarea
              maxLength={500}
              value={missingReason}
              onChange={(e) => setMissingReason(e.target.value)}
            />
          </label>
        </div>
      )}
      <EventGrid
        label="Reconcile payments"
        columns={reconColumns}
        rows={reconRows}
        grid={recon}
        noBar
        note="Leave a total empty if you did not count it."
      />
      <label>
        Reconciliation note (optional)
        <textarea
          name="note"
          maxLength={500}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
    </EntryForm>
  );
}

/** Expenses of an open event as an editable sheet; a closed event shows them read only. */
function EventExpenses({
  event,
  expenses,
  reload,
  visible,
}: {
  event: EventRecord;
  expenses: EventDetail['expenses'];
  reload: () => void;
  visible: boolean;
}) {
  const { csrfToken } = useRole();
  const grid = useGridState();
  const open = !event.closed_at;
  const columns: GridColumn[] = [
    { id: 'description', label: 'Description', kind: 'text', pinned: true, width: 240 },
    {
      id: 'method',
      label: 'Paid by',
      kind: 'select',
      width: 110,
      options: [
        { value: 'cash', label: 'Cash' },
        { value: 'upi', label: 'UPI' },
      ],
    },
    { id: 'amount', label: 'Amount ₹', kind: 'number', width: 120 },
  ];
  const rows: GridRow[] = expenses.map((row) => ({
    key: row.id,
    values: {
      description: row.description ?? '',
      method: row.method,
      amount: rupees(row.amount_paise),
      ...row.custom_fields,
    },
  }));
  async function save() {
    try {
      for (const id of grid.removed)
        await send('DELETE', `/admin/events/${event.id}/expenses/${id}`, undefined, csrfToken);
      for (const [id, cells] of Object.entries(grid.edits)) {
        if (grid.removed.has(id)) continue;
        const { fields, customFields } = splitCells(cells);
        const paise = 'amount' in fields ? rupeeCell(fields.amount) : undefined;
        if (paise === null) throw new Error('An expense needs an amount.');
        await send(
          'PATCH',
          `/admin/events/${event.id}/expenses/${id}`,
          {
            ...('description' in fields ? { description: optional(fields.description) } : {}),
            ...('method' in fields ? { method: fields.method } : {}),
            ...(paise === undefined ? {} : { amountPaise: paise }),
            ...(Object.keys(customFields).length ? { customFields } : {}),
          },
          csrfToken,
        );
      }
      for (const draft of grid.filledDrafts) {
        const paise = rupeeCell(draft.values.amount);
        if (!paise || paise < 1)
          throw new Error(`${draft.values.description || 'The new expense'} needs an amount.`);
        await mutate(
          `/admin/events/${event.id}/entries`,
          {
            kind: 'expense',
            entryId: newKey(),
            description: optional(draft.values.description),
            amountPaise: paise,
            method: draft.values.method || 'cash',
            customFields: splitCells(draft.values).customFields,
          },
          csrfToken,
        );
      }
      grid.clear();
    } finally {
      reload();
    }
  }
  return (
    <div hidden={!visible}>
      <EventGrid
        label="Recorded expenses"
        scope="expenses"
        columns={columns}
        rows={rows}
        grid={grid}
        readOnly={!open}
        canAdd={open}
        canDelete={open}
        onAddRow={() => grid.addDraft({ method: 'cash' }, 'new')}
        onSave={save}
        csvName="event-expenses"
        empty="No expenses yet."
      />
    </div>
  );
}

/** Money put into or taken out of the cash box. Existing entries are a ledger and stay as written. */
function EventCashMoves({
  event,
  entries,
  addEntry,
}: {
  event: EventRecord;
  entries: EventDetail['cashAdjustments'];
  addEntry: (fields: Record<string, unknown>, key: string) => Promise<void>;
}) {
  const grid = useGridState();
  const columns: GridColumn[] = [
    {
      id: 'direction',
      label: 'Movement',
      kind: 'select',
      pinned: true,
      width: 140,
      options: [
        { value: 'in', label: 'Cash added' },
        { value: 'out', label: 'Cash removed' },
      ],
      render: (row) => row.values.directionText,
    },
    { id: 'amount', label: 'Amount ₹', kind: 'number', width: 120 },
    { id: 'reason', label: 'Reason', kind: 'text', width: 260 },
  ];
  const rows: GridRow[] = entries.map((entry) => ({
    key: entry.id,
    keep: true,
    locked: true,
    values: {
      direction: entry.delta_paise > 0 ? 'in' : 'out',
      directionText: entry.delta_paise > 0 ? 'Cash added' : 'Cash removed',
      amount: rupees(Math.abs(entry.delta_paise)),
      reason: entry.reason ?? '',
    },
  }));
  async function save() {
    for (const draft of grid.filledDrafts) {
      const paise = rupeeCell(draft.values.amount);
      if (!paise || paise < 1) throw new Error('A cash movement needs an amount.');
      await addEntry(
        {
          kind: 'cash-adjustment',
          direction: draft.values.direction || 'in',
          amountPaise: paise,
          reason: optional(draft.values.reason),
        },
        newKey(),
      );
    }
    grid.clear();
  }
  return (
    <EventGrid
      label="Cash added or removed"
      columns={columns}
      rows={rows}
      grid={grid}
      canAdd={!event.closed_at}
      onAddRow={() => grid.addDraft({ direction: 'in' }, 'new')}
      onSave={save}
      empty="No cash movements yet."
      note="Money put in or taken out of the cash box outside a sale or expense."
    />
  );
}

function EventList({ seller, superAdmin }: { seller: boolean; superAdmin: boolean }) {
  const navigate = useNavigate();
  const { csrfToken } = useRole();
  const grid = useGridState();
  const created = useRef(new Map<string, string>());
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const list = useResource<{ items: EventRecord[] }>('/admin/events');
  if (list.error) return <ErrorPanel error={list.error} retry={list.reload} />;
  if (list.loading || !list.data) return <PageLoading label="Opening events…" />;
  const filtered = list.data.items.filter(
    (event) =>
      (status === 'all' || Boolean(event.closed_at) === (status === 'closed')) &&
      [event.name, event.event_date].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
  );
  const columns: GridColumn[] = [
    { id: 'name', label: 'Event', kind: 'text', pinned: true, width: 220 },
    { id: 'date', label: 'Date', kind: 'date', width: 150 },
    ...(seller
      ? []
      : ([
          { id: 'float', label: 'Starting cash ₹', kind: 'number', width: 140 },
          { id: 'cars', label: 'Cars taken', kind: 'static', width: 100 },
          { id: 'sales', label: 'Sales', kind: 'static', width: 110 },
        ] as GridColumn[])),
    {
      id: 'status',
      label: 'Status',
      kind: 'static',
      width: 100,
      render: (row) =>
        row.values.status ? (
          <span className={`esheet-pill ${row.values.status === 'Open' ? 'is-open' : 'is-closed'}`}>
            {row.values.status}
          </span>
        ) : (
          <i>{dash}</i>
        ),
      text: (row) => row.values.status,
    },
    {
      id: 'open',
      label: 'Open',
      kind: 'static',
      width: 140,
      render: (row) =>
        row.draft ? (
          <i>{dash}</i>
        ) : (
          <Link
            className="btn btn-small"
            to={`/admin/events/${row.key}`}
            aria-label={`Open event · ${row.values.name || dash}`}
          >
            Open event
          </Link>
        ),
      text: () => '',
    },
  ];
  const rows: GridRow[] = filtered.map((event) => ({
    key: event.id,
    locked: !superAdmin,
    keep: !superAdmin,
    values: {
      name: event.name ?? '',
      date: day(event.event_date),
      float: rupees(event.cash_float_paise ?? 0),
      cars: String(event.cars_taken ?? 0),
      sales: money(event.sales_paise ?? 0),
      status: event.closed_at ? 'Closed' : 'Open',
      ...event.custom_fields,
    },
  }));
  async function save() {
    const made: string[] = [];
    try {
      for (const id of grid.removed) {
        try {
          await send('DELETE', `/admin/events/${id}`, undefined, csrfToken);
        } catch (reason) {
          throw new Error(
            `${filtered.find((event) => event.id === id)?.name || 'This event'}: ${(reason as Error).message}`,
            { cause: reason },
          );
        }
      }
      for (const [id, cells] of Object.entries(grid.edits)) {
        if (grid.removed.has(id)) continue;
        const { fields, customFields } = splitCells(cells);
        const paise = 'float' in fields ? (rupeeCell(fields.float) ?? 0) : undefined;
        await send(
          'PATCH',
          `/admin/events/${id}`,
          {
            ...('name' in fields ? { name: optional(fields.name) } : {}),
            ...('date' in fields ? { eventDate: optional(fields.date) } : {}),
            ...(paise === undefined ? {} : { cashFloatPaise: paise }),
            ...(Object.keys(customFields).length ? { customFields } : {}),
          },
          csrfToken,
        );
      }
      for (const draft of grid.filledDrafts) {
        const id = created.current.get(draft.key) ?? newKey();
        created.current.set(draft.key, id);
        const paise = rupeeCell(draft.values.float);
        const customFields = splitCells(draft.values).customFields;
        await mutate(
          '/admin/events',
          {
            id,
            ...(optional(draft.values.name) ? { name: draft.values.name.trim() } : {}),
            ...(optional(draft.values.date) ? { eventDate: draft.values.date } : {}),
            ...(paise ? { cashFloatPaise: paise } : {}),
            ...(Object.keys(customFields).length ? { customFields } : {}),
          },
          csrfToken,
        );
        made.push(id);
      }
    } finally {
      list.reload();
    }
    const onlyNew = made.length === 1 && !grid.removed.size && !Object.keys(grid.edits).length;
    grid.clear();
    if (onlyNew) navigate(`/admin/events/${made[0]}`);
  }
  return (
    <>
      <PageHeading title="EVENTS" />
      <EventGrid
        label="Event list"
        scope={seller ? undefined : 'events'}
        columns={columns}
        rows={rows}
        grid={grid}
        readOnly={seller}
        canAdd={!seller}
        canDelete={!seller}
        addLabel="Add row"
        onAddRow={() => grid.addDraft({}, 'new')}
        onSave={save}
        csvName="events"
        empty={
          list.data.items.length
            ? 'No matching events. Try another search or clear the status filter.'
            : seller
              ? 'No event assigned. Ask your Super Admin to add you.'
              : 'No events yet. Use Add row to create one.'
        }
        note={
          seller
            ? 'Your assigned events'
            : 'Click a cell and type, or paste a block copied from Excel.'
        }
        tools={
          <>
            <input
              className="esheet-filter"
              aria-label="Search events"
              placeholder="Event name or date"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              className="esheet-filter"
              aria-label="Event status"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="all">All events</option>
              <option value="open">Open</option>
              <option value="closed">Closed</option>
            </select>
          </>
        }
      />
    </>
  );
}

export function EventsPage() {
  const { id } = useParams();
  const [query] = useSearchParams();
  const { csrfToken, superAdmin, seller } = useRole();
  const [editing, setEditing] = useState(false);
  const [task, setTask] = useState<'take' | 'sell' | 'return' | 'bills' | 'money'>(
    query.get('sell') === '1' ? 'sell' : 'take',
  );
  const detail = useResource<EventDetail>(id ? `/admin/events/${id}` : null);
  const billsGrid = useGridState();
  const summaryGrid = useGridState();
  if (!id) return <EventList seller={seller} superAdmin={superAdmin} />;
  if (detail.error) return <ErrorPanel error={detail.error} retry={detail.reload} />;
  if (detail.loading || !detail.data) return <PageLoading label="Opening events…" />;

  const data = detail.data;
  const {
    event,
    stock,
    sales,
    expenses,
    cashSales,
    upiSales,
    cardSales,
    cashExpenses,
    upiExpenses,
    cashAdjustments,
    cashAdjustmentPaise,
    expectedUnits,
  } = data;
  const title = event.name || 'Untitled event';
  const addEntry = async (fields: Record<string, unknown>, key: string) => {
    await mutate(`/admin/events/${id}/entries`, { ...fields, entryId: key }, csrfToken);
    detail.reload();
  };
  const sale = !event.closed_at ? (
    <BillingPage
      key={event.id}
      event={{
        id: event.id,
        name: event.name || 'Event',
        stock,
        active: seller || task === 'sell',
      }}
    />
  ) : (
    <div className="panel">
      <h2>Make a sale</h2>
      <p>This event is closed.</p>
    </div>
  );
  if (seller)
    return (
      <>
        <PageHeading title={title}>
          <Link className="btn" to="/admin/events">
            Your events
          </Link>
        </PageHeading>
        <div className="event-workspace">{sale}</div>
      </>
    );

  const expectedCash = event.cash_float_paise + cashSales - cashExpenses + cashAdjustmentPaise;
  const closing = event.closing;
  const summaryColumns: GridColumn[] = [
    { id: 'line', label: 'Payment summary', kind: 'static', pinned: true, width: 220 },
    { id: 'cash', label: 'Cash', kind: 'static', width: 120 },
    { id: 'upi', label: 'UPI', kind: 'static', width: 120 },
    { id: 'card', label: 'Card', kind: 'static', width: 120 },
  ];
  const line = (key: string, label: string, cash?: number, upi?: number, card?: number) => ({
    key,
    keep: true,
    values: {
      line: label,
      cash: cash === undefined ? '' : money(cash),
      upi: upi === undefined ? '' : money(upi),
      card: card === undefined ? '' : money(card),
    },
  });
  const summaryRows: GridRow[] = [
    line('float', 'Starting cash', event.cash_float_paise),
    line('sales', 'Sales', cashSales, upiSales, cardSales),
    line('expenses', 'Expenses', 0 - cashExpenses || 0, 0 - upiExpenses || 0),
    ...cashAdjustments.map((adjustment) => ({
      key: adjustment.id,
      keep: true,
      values: {
        line: `${adjustment.delta_paise > 0 ? 'Cash added' : 'Cash removed'}${adjustment.reason ? ` · ${adjustment.reason}` : ''}`,
        cash: money(adjustment.delta_paise),
        upi: '',
        card: '',
      },
    })),
    line('expected', 'Expected', expectedCash, upiSales - upiExpenses, cardSales),
    ...(closing
      ? [
          line(
            'counted',
            'Counted',
            closing.uncounted?.includes('cash') ? undefined : closing.cashCounted,
            closing.uncounted?.includes('upi') ? undefined : closing.upiCounted,
            closing.cardCounted !== undefined && closing.cardCounted > 0
              ? closing.cardCounted
              : undefined,
          ),
          line(
            'difference',
            'Difference',
            closing.cashDifference,
            closing.upiDifference,
            closing.cardCounted !== undefined && closing.cardCounted > 0
              ? (closing.cardDifference ?? 0)
              : undefined,
          ),
        ]
      : []),
  ];
  const billColumns: GridColumn[] = [
    {
      id: 'bill',
      label: 'Bill',
      kind: 'static',
      pinned: true,
      width: 150,
      render: (row) => (
        <Link className="text-link" to={`/admin/billing/invoices/${row.key}`}>
          {row.values.bill}
        </Link>
      ),
      text: (row) => row.values.bill,
    },
    { id: 'customer', label: 'Customer', kind: 'static', width: 170 },
    { id: 'payment', label: 'Payment', kind: 'static', width: 100 },
    { id: 'total', label: 'Total', kind: 'static', width: 110 },
    {
      id: 'items',
      label: 'Items',
      kind: 'static',
      width: 320,
      render: (row) => (
        <>
          {row.values.items
            .split('\n')
            .filter(Boolean)
            .map((item) => (
              <div key={item}>{item}</div>
            ))}
        </>
      ),
      text: (row) => row.values.items.replace(/\n/g, '; '),
    },
  ];
  const billRows: GridRow[] = sales.map((entry) => ({
    key: entry.id,
    keep: true,
    values: {
      bill: entry.invoice_number,
      customer: entry.customer_name,
      payment: entry.payment_method.toUpperCase(),
      total: money(entry.total_paise),
      items: (entry.items ?? [])
        .map(
          (item) =>
            `${item.quantity} × ${item.name} (${item.sku}) · ${money(item.line_total_paise)}`,
        )
        .join('\n'),
    },
  }));

  return (
    <>
      <PageHeading title={title}>
        <a className="btn btn-primary" href={`${apiBase}/admin/events/${event.id}/report.pdf`}>
          Download event PDF
        </a>
        <Link className="btn btn-ghost" to="/admin/events">
          All events
        </Link>
        {superAdmin && (
          <button className="btn btn-ghost" onClick={() => setEditing((value) => !value)}>
            Edit event
          </button>
        )}
      </PageHeading>
      <div className="billing-page event-workspace" key={event.id}>
        <div className="event-overview" aria-label="Event totals">
          <div>
            <small>Stock taken</small>
            <strong>{stock.reduce((sum, row) => sum + row.taken, 0)}</strong>
          </div>
          <div>
            <small>Sold</small>
            <strong>{stock.reduce((sum, row) => sum + row.sold, 0)}</strong>
          </div>
          <div>
            <small>{event.closed_at ? 'Returned' : 'Remaining'}</small>
            <strong>
              {event.closed_at
                ? Object.values(event.closing?.countedStock ?? {}).reduce(
                    (sum, count) => sum + count,
                    0,
                  )
                : stock.reduce((sum, row) => sum + row.taken - row.sold, 0)}
            </strong>
          </div>
          <div>
            <small>Missing</small>
            <strong>{event.closing?.missingUnits?.length ?? 0}</strong>
          </div>
          <div>
            <small>Sales</small>
            <strong>{money(cashSales + upiSales + cardSales)}</strong>
          </div>
        </div>
        {!event.closed_at && (
          <div className="event-steps" role="group" aria-label="Event tasks">
            <button
              type="button"
              aria-label="Take stock"
              aria-pressed={task === 'take'}
              aria-controls="event-take"
              onClick={() => setTask('take')}
            >
              <PackageCheck size={21} aria-hidden="true" />
              <span>
                <strong>Take stock</strong>
                <small>Scan cars as you pack them</small>
              </span>
            </button>
            <button
              type="button"
              aria-label="Make a sale"
              aria-pressed={task === 'sell'}
              aria-controls="event-sell"
              onClick={() => setTask('sell')}
            >
              <ShoppingBasket size={21} aria-hidden="true" />
              <span>
                <strong>Make a sale</strong>
                <small>Scan cars and issue a bill</small>
              </span>
            </button>
            <button type="button" aria-pressed={task === 'bills'} onClick={() => setTask('bills')}>
              <span>
                <strong>Bill history</strong>
                <small>View and edit bills</small>
              </span>
            </button>
            <button type="button" aria-pressed={task === 'money'} onClick={() => setTask('money')}>
              <span>
                <strong>Cash & expenses</strong>
                <small>Review payments and costs</small>
              </span>
            </button>
            <button
              type="button"
              aria-label="Return unsold cars"
              aria-pressed={task === 'return'}
              aria-controls="event-return"
              onClick={() => setTask('return')}
            >
              <ArrowDownToLine size={21} aria-hidden="true" />
              <span>
                <strong>Return unsold cars</strong>
                <small>Count what came back and close</small>
              </span>
            </button>
          </div>
        )}
        {!event.closed_at && (
          <details className="event-manual">
            <summary>Using a barcode scanner</summary>
            <p>
              Plug in the USB cable or pair the scanner in your laptop’s Bluetooth settings. Set it
              to keyboard mode with Enter after each scan. Click the scan box, then aim at the car’s
              Tiny Kars label.
            </p>
          </details>
        )}
        {superAdmin && !event.closed_at && (
          <details className="event-manual">
            <summary>Manage event cashiers</summary>
            <p>
              {data.cashiers?.length
                ? `Assigned sellers · ${data.cashiers.join(', ')}`
                : 'No sellers assigned yet.'}
            </p>
            <EntryForm
              title="Assign a seller to this event"
              button="Save cashier access"
              save={async (fields) => {
                await send(
                  'PUT',
                  `/admin/events/${event.id}/cashier`,
                  {
                    email: value(fields, 'cashier'),
                    assigned: value(fields, 'access') === 'grant',
                  },
                  csrfToken,
                );
                detail.reload();
              }}
            >
              <label>
                Seller email
                <input name="cashier" type="email" required maxLength={320} />
              </label>
              <label>
                Event access
                <select name="access">
                  <option value="grant">Allow event billing</option>
                  <option value="revoke">Remove access</option>
                </select>
              </label>
            </EntryForm>
          </details>
        )}
        {editing && (
          <EntryForm
            title="Edit event settings"
            button="Save audited changes"
            save={async (fields) => {
              await send(
                'PATCH',
                `/admin/events/${event.id}`,
                {
                  name: optional(value(fields, 'name')),
                  eventDate: optional(value(fields, 'date')),
                  cashFloatPaise: rupeesToPaise(fields.get('float')),
                },
                csrfToken,
              );
              setEditing(false);
              detail.reload();
            }}
          >
            <label>
              Event name
              <input name="name" maxLength={120} defaultValue={event.name ?? ''} />
            </label>
            <label>
              Event date
              <input name="date" type="date" defaultValue={day(event.event_date)} />
            </label>
            <Amount
              name="float"
              label="Starting cash (₹)"
              defaultValue={(event.cash_float_paise / 100).toFixed(2)}
            />
            <p className="muted">
              Every change is retained in the audit log. Issued invoices remain unchanged.
            </p>
          </EntryForm>
        )}
        <section id="event-money" hidden={!event.closed_at && task !== 'money'}>
          <EventGrid
            label="Payment summary"
            columns={summaryColumns}
            rows={summaryRows}
            grid={summaryGrid}
            readOnly
            csvName="event-payments"
            note={`${day(event.event_date) || dash} · ${event.closed_at ? 'Closed' : 'Open'}`}
          />
          {closing?.note && (
            <p className="panel esheet-hint">Reconciliation note · {closing.note}</p>
          )}
        </section>
        <section hidden={!event.closed_at && task !== 'take' && task !== 'return'}>
          <EventStockSheet
            eventId={event.id}
            event={event}
            stock={stock}
            taking={!event.closed_at && task === 'take'}
            superAdmin={superAdmin}
            reload={detail.reload}
          />
          {event.closing?.missingReason && (
            <p className="panel esheet-hint">
              Reason for missing cars · {event.closing.missingReason}
            </p>
          )}
        </section>
        {!event.closed_at && (
          <>
            <section id="event-take" hidden={task !== 'take'}>
              {superAdmin && (
                <details className="event-manual">
                  <summary>Correct event stock</summary>
                  <EntryForm
                    title="Return a car to shop stock"
                    button="Remove car from event"
                    save={(fields, key) =>
                      addEntry(
                        {
                          kind: 'stock-release',
                          serialCode: value(fields, 'serialCode'),
                          reason: optional(value(fields, 'reason')),
                        },
                        key,
                      )
                    }
                  >
                    <p>
                      Use this for an unsold car that was added to the event by mistake. You can
                      also delete a whole line in the stock sheet above.
                    </p>
                    <label>
                      Scan serial to remove from event
                      <input
                        name="serialCode"
                        maxLength={80}
                        required
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.preventDefault();
                        }}
                      />
                    </label>
                    <label>
                      Reason for stock correction (optional)
                      <input name="reason" maxLength={500} />
                    </label>
                  </EntryForm>
                </details>
              )}
            </section>
            <section id="event-sell" hidden={task !== 'sell'}>
              {sale}
            </section>
          </>
        )}
        <section id="event-bills" hidden={!event.closed_at && task !== 'bills'}>
          <EventGrid
            label="Issued event bills"
            columns={billColumns}
            rows={billRows}
            grid={billsGrid}
            readOnly
            csvName="event-bills"
            empty="No bills yet."
          />
        </section>
        <EventExpenses
          key={`${event.id}-expenses-${expenses.length}`}
          event={event}
          expenses={expenses}
          reload={detail.reload}
          visible={Boolean(event.closed_at) || task === 'money'}
        />
        {(superAdmin || cashAdjustments.length > 0) && (
          <div hidden={!event.closed_at && task !== 'money'}>
            <EventCashMoves
              event={event}
              entries={cashAdjustments}
              addEntry={superAdmin ? addEntry : () => Promise.resolve()}
            />
          </div>
        )}
        {!event.closed_at && (
          <section id="event-return" hidden={task !== 'return'}>
            <EventClose
              event={event}
              stock={stock}
              expectedUnits={expectedUnits}
              superAdmin={superAdmin}
              totals={{ cash: expectedCash, upi: upiSales - upiExpenses, card: cardSales }}
              addEntry={addEntry}
            />
          </section>
        )}
      </div>
    </>
  );
}
