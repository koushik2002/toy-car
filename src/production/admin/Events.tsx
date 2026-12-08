import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowDownToLine, Barcode, PackageCheck, ShoppingBasket, X } from 'lucide-react';
import { apiBase, money, mutate, request, send } from '../api';
import { ErrorPanel, PageLoading } from '../ui';
import { useResource } from '../useResource';
import { newKey, PageHeading, rupeesToPaise, useRole } from './shared';

type EventRecord = {
  id: string;
  name: string;
  event_date: string;
  closed_at: string | null;
  cash_float_paise: number;
  closing: {
    cashCounted: number;
    upiCounted: number;
    cashDifference: number;
    upiDifference: number;
    note: string;
    countedStock: Record<string, number>;
    missingUnits?: EventUnit[];
    missingReason?: string;
  } | null;
};
type EventUnit = { product_id: string; serial_code: string };
type EventDetail = {
  event: EventRecord;
  cashiers?: string[];
  stock: {
    product_id: string;
    sku: string;
    name: string;
    taken: number;
    sold: number;
    serial_tracking: boolean;
  }[];
  expectedUnits: EventUnit[];
  sales: {
    id: string;
    invoice_number: string;
    customer_name: string;
    payment_method: string;
    total_paise: number;
    items: { sku: string; name: string; quantity: number; line_total_paise: number }[];
  }[];
  expenses: { id: string; description: string; method: string; amount_paise: number }[];
  cashSales: number;
  upiSales: number;
  cashExpenses: number;
  upiExpenses: number;
  cashAdjustments: { id: string; delta_paise: number; reason: string }[];
  cashAdjustmentPaise: number;
};
type Product = {
  id: string;
  name: string;
  sku: string;
  available: number;
  pricePaise: number;
  scannedSerialCode?: string;
  scannedUnitState?: string;
  scannedEventId?: string | null;
};
const value = (form: FormData, field: string) => String(form.get(field) ?? '').trim();

async function findUnit(code: string) {
  const result = await request<{ items: Product[] }>(
    `/billing/products?q=${encodeURIComponent(code)}`,
  );
  const product = result.items.find((item) => item.scannedSerialCode?.toUpperCase() === code);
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

function Amount({ name, label, minimum = 0 }: { name: string; label: string; minimum?: number }) {
  return (
    <label>
      {label}
      <input name={name} type="number" min={minimum} max={1000000} step="0.01" required />
    </label>
  );
}

function Payment() {
  return (
    <label>
      Payment method
      <select name="method">
        <option value="cash">Cash</option>
        <option value="upi">UPI</option>
      </select>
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

function EventStockBatch({
  save,
}: {
  save: (fields: Record<string, unknown>, key: string) => Promise<void>;
}) {
  const selected = useRef(new Map<string, ScannedUnit>());
  const [units, setUnits] = useState<ScannedUnit[]>([]);
  const scanner = useEventScanner(async (code) => {
    if (selected.current.has(code)) throw new Error(`${code} is already on this packing list.`);
    const unit = await findUnit(code);
    if (unit.scannedUnitState !== 'available')
      throw new Error(
        `${unit.name} (${code}) is ${unit.scannedUnitState || 'unavailable'} and cannot be taken.`,
      );
    selected.current.set(code, unit);
    setUnits([...selected.current.values()]);
  });
  const groups = new Map<string, { name: string; serialCodes: string[] }>();
  for (const unit of units) {
    const group = groups.get(unit.id) || { name: unit.name, serialCodes: [] };
    group.serialCodes.push(unit.serial);
    groups.set(unit.id, group);
  }
  const items = [...groups].map(([productId, group]) => ({
    productId,
    quantity: group.serialCodes.length,
    serialCodes: group.serialCodes,
  }));

  return (
    <EntryForm
      title="Take stock"
      button="Confirm stock"
      disabled={!units.length || scanner.pending > 0}
      save={(fields, key) =>
        save({ kind: 'stock-batch', items: JSON.parse(value(fields, 'batch')) as unknown }, key)
      }
    >
      <p>
        Scan each car as you pack it. Check the list, then confirm to set those cars aside for this
        event.
      </p>
      <EventScanInput scanner={scanner} label="Scan a car to take" />
      <h3>
        {units.length
          ? `${units.length} ${units.length === 1 ? 'car' : 'cars'} to take`
          : 'No cars scanned yet'}
      </h3>
      {[...groups].map(([id, group]) => (
        <div className="event-stock-group" key={id}>
          <strong>
            {group.name} · {group.serialCodes.length}
          </strong>
          <ul>
            {group.serialCodes.map((serial) => (
              <li key={serial}>
                <span>{serial}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove ${serial}`}
                  onClick={() => {
                    selected.current.delete(serial.toUpperCase());
                    setUnits([...selected.current.values()]);
                  }}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <input type="hidden" name="batch" value={JSON.stringify(items)} />
    </EntryForm>
  );
}

function StockPicker() {
  const [query, setQuery] = useState('');
  const [products, setProducts] = useState<Product[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const [serialCodes, setSerialCodes] = useState<string[]>([]);
  async function search() {
    if (!query.trim()) return;
    setBusy(true);
    setMessage('');
    setProducts([]);
    setSelected('');
    setSerialCodes([]);
    try {
      const response = await request<{ items: Product[] }>(
        `/billing/products?q=${encodeURIComponent(query.trim())}`,
      );
      setProducts(response.items);
      const scanned = response.items.find(
        (item) => item.scannedSerialCode?.toUpperCase() === query.trim().toUpperCase(),
      );
      if (scanned) {
        if (scanned.scannedUnitState !== 'available') {
          setMessage(`This physical unit is ${scanned.scannedUnitState || 'unavailable'}.`);
          return;
        }
        setSelected(scanned.id);
        setSerialCodes([scanned.scannedSerialCode!]);
        setMessage(`${scanned.name} · exact unit ${scanned.scannedSerialCode}`);
      }
      if (!response.items.length) setMessage('No matching products.');
    } catch (reason) {
      setMessage((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <label>
        Product name or SKU
        <input
          value={query}
          maxLength={100}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (!busy) void search();
            }
          }}
        />
      </label>
      <button
        type="button"
        className="btn btn-ghost"
        disabled={busy || !query.trim()}
        onClick={() => void search()}
      >
        {busy ? 'Searching…' : 'Find product'}
      </button>
      {message && <p role="status">{message}</p>}
      <label>
        Product to take
        <select
          name="productId"
          required
          value={selected}
          onChange={(event) => {
            setSelected(event.target.value);
            setSerialCodes([]);
          }}
        >
          <option value="">Choose a product</option>
          {products.map((item) => (
            <option key={item.id} value={item.id} disabled={item.available < 1}>
              {item.name} · {item.sku} · {item.available} available
            </option>
          ))}
        </select>
      </label>
      <label>
        Quantity to take
        <input
          key={serialCodes.join(',') || 'manual'}
          name="quantity"
          type="number"
          min={Math.max(1, serialCodes.length)}
          max="10000"
          defaultValue={serialCodes.length || undefined}
          required
        />
      </label>
      <input type="hidden" name="serialCodes" value={JSON.stringify(serialCodes)} />
    </>
  );
}

function EventSaleItems({
  products,
  eventId,
}: {
  products: EventDetail['stock'];
  eventId: string;
}) {
  const [feedback, setFeedback] = useState('');
  const [serials, setSerials] = useState<Record<string, string[]>>({});
  const scanned = useRef(new Map<string, string>());
  const scanner = useEventScanner(async (code) => {
    setFeedback('');
    if (scanned.current.has(code)) throw new Error('This car is already on the bill.');
    let model = products.find((product) => product.sku.toUpperCase() === code);
    let serialCode = '';
    if (!model) {
      const unit = await findUnit(code);
      if (unit.scannedUnitState !== 'reserved' || unit.scannedEventId !== eventId)
        throw new Error(`${unit.name} is not in this event’s available stock.`);
      model = products.find((product) => product.product_id === unit.id);
      serialCode = unit.serial;
    }
    if (!model) throw new Error('This car is not in the event’s available stock.');
    const productId = model.product_id;
    const quantity = scanner.input.current?.form?.elements.namedItem(productId);
    if (!(quantity instanceof HTMLInputElement)) return;
    const matched = [...scanned.current.values()].filter((id) => id === productId).length;
    const fillsExisting = !!serialCode && Number(quantity.value) > matched;
    if (!fillsExisting && Number(quantity.value) >= Number(quantity.max))
      throw new Error(`All available ${model.name} cars are already on this bill.`);
    if (!fillsExisting) quantity.stepUp();
    if (serialCode) {
      scanned.current.set(code, productId);
      setSerials((current) => ({
        ...current,
        [productId]: [...(current[productId] || []), serialCode],
      }));
    }
    setFeedback(`${model.name} · ${quantity.value} on this bill`);
  });

  return (
    <>
      <EventScanInput scanner={scanner} label="Scan a car to sell" />
      <input type="hidden" name="pendingScans" value={scanner.pending} />
      {feedback && <p role="status">{feedback}</p>}
      <div className="billing-field-grid">
        {products.map((row) => (
          <label key={row.product_id}>
            {row.name} ({row.sku})
            <input
              name={row.product_id}
              type="number"
              min={serials[row.product_id]?.length || 0}
              max={Math.min(100, row.taken - row.sold)}
              placeholder="0"
            />
            <input
              type="hidden"
              name={`serialCodes:${row.product_id}`}
              value={JSON.stringify(serials[row.product_id] || [])}
            />
            {!!serials[row.product_id]?.length && (
              <small>{serials[row.product_id].length} exact serial(s) scanned</small>
            )}
          </label>
        ))}
      </div>
    </>
  );
}

function EventReturns({
  stock,
  eventId,
  expectedUnits,
  superAdmin,
}: {
  stock: EventDetail['stock'];
  eventId: string;
  expectedUnits: EventUnit[];
  superAdmin: boolean;
}) {
  const chosen = useRef(new Map<string, ScannedUnit>());
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [returns, setReturns] = useState<ScannedUnit[]>([]);
  const scanner = useEventScanner(async (code) => {
    if (chosen.current.has(code)) throw new Error('This car has already been counted.');
    const unit = await findUnit(code);
    if (unit.scannedUnitState !== 'reserved' || unit.scannedEventId !== eventId)
      throw new Error(`${unit.name} is not an unsold car from this event.`);
    chosen.current.set(code, unit);
    setReturns([...chosen.current.values()]);
  });
  const serials: Record<string, string[]> = {};
  for (const unit of returns) (serials[unit.id] ??= []).push(unit.serial);
  const rows = stock.map((row) => {
    const expected = row.taken - row.sold;
    const codes = serials[row.product_id] ?? [];
    const count = codes.length || (counts[row.product_id] ?? (expected ? '' : '0'));
    const short = count !== '' && Number(count) < expected;
    const needsScans = short && (!row.serial_tracking || Number(count) !== codes.length);
    const missing =
      short && !needsScans
        ? expectedUnits.filter(
            (unit) =>
              unit.product_id === row.product_id &&
              !chosen.current.has(unit.serial_code.toUpperCase()),
          )
        : [];
    return { row, expected, count, scanned: codes.length, short, needsScans, missing };
  });
  const missing = rows.flatMap((row) => row.missing);
  const missingJson = JSON.stringify(missing.map((unit) => unit.serial_code));

  return (
    <>
      <p>
        Scan each numbered car that came back. Enter a count for cars without serial labels, or
        enter 0 if none came back.
      </p>
      {stock.some((row) => row.taken > row.sold) && (
        <EventScanInput scanner={scanner} label="Scan a car to return" />
      )}
      <input type="hidden" name="pendingScans" value={scanner.pending} />
      <input type="hidden" name="returnedSerials" value={JSON.stringify(serials)} />
      <div className="billing-field-grid">
        {rows.map(({ row, expected, scanned, count, needsScans, missing: missingForModel }) => (
          <div key={row.product_id} className="event-return-item">
            <label>
              Counted returns · {row.name} ({row.sku})
              <input
                name={row.product_id}
                type="number"
                min="0"
                step="1"
                max={expected}
                required
                readOnly={scanned > 0}
                value={count}
                onChange={(event) => setCounts({ ...counts, [row.product_id]: event.target.value })}
              />
            </label>
            <p>
              Expected {expected} · Scanned {scanned} · Left to count{' '}
              {Math.max(0, expected - Number(count))}
            </p>
            {needsScans && <p>Scan the returned cars to identify which serials are missing.</p>}
            {missingForModel.length > 0 && (
              <details>
                <summary>Serials still missing for {row.name}</summary>
                <ul>
                  {missingForModel.map((unit) => (
                    <li key={unit.serial_code}>{unit.serial_code}</li>
                  ))}
                </ul>
              </details>
            )}
            {scanned > 0 && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  for (const serial of serials[row.product_id])
                    chosen.current.delete(serial.toUpperCase());
                  setReturns([...chosen.current.values()]);
                }}
              >
                Clear scans for {row.name}
              </button>
            )}
          </div>
        ))}
      </div>
      {rows.some((row) => row.short) && !superAdmin && (
        <p>Ask the super admin to review the missing cars before closing this event.</p>
      )}
      {superAdmin && missing.length > 0 && !rows.some((row) => row.needsScans) && (
        <div className="event-missing" key={missingJson}>
          <label className="check-row">
            <input type="checkbox" name="confirmedMissing" value={missingJson} required />
            Mark {missing.length} {missing.length === 1 ? 'car' : 'cars'} as missing
          </label>
          <label>
            Reason for missing cars
            <textarea name="missingReason" minLength={2} maxLength={500} required />
          </label>
          <p>
            Missing cars will stay out of sale stock. Only the cars you counted as returned will go
            back to inventory.
          </p>
        </div>
      )}
    </>
  );
}

export function EventsPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { csrfToken, superAdmin, seller } = useRole();
  const [editing, setEditing] = useState(false);
  const [task, setTask] = useState<'take' | 'sell' | 'return'>('take');
  const list = useResource<{ items: EventRecord[] }>(id ? null : '/admin/events');
  const detail = useResource<EventDetail>(id ? `/admin/events/${id}` : null);
  const resource = id ? detail : list;
  if (resource.error) return <ErrorPanel error={resource.error} retry={resource.reload} />;
  if (resource.loading || !resource.data) return <PageLoading label="Opening events…" />;

  if (!id)
    return (
      <>
        <PageHeading title="EVENTS" />
        {!seller && (
          <EntryForm
            title="Create an event"
            button="Create event"
            save={async (fields, key) => {
              await mutate(
                '/admin/events',
                {
                  id: key,
                  name: value(fields, 'name'),
                  eventDate: value(fields, 'date'),
                  cashFloatPaise: rupeesToPaise(fields.get('float')),
                },
                csrfToken,
              );
              navigate(`/admin/events/${key}`);
            }}
          >
            <label>
              Event name
              <input name="name" required minLength={2} maxLength={120} />
            </label>
            <label>
              Event date
              <input name="date" type="date" required />
            </label>
            <Amount name="float" label="Opening cash float (₹)" />
          </EntryForm>
        )}
        <section className="panel billing-form">
          <h2>{seller ? 'Your assigned events' : 'Event history'}</h2>
          {list.data?.items.length ? (
            <ul>
              {list.data.items.map((event) => (
                <li key={event.id}>
                  <Link className="text-link" to={`/admin/events/${event.id}`}>
                    {event.name}
                  </Link>{' '}
                  · {event.event_date.slice(0, 10)} · {event.closed_at ? 'Closed' : 'Open'}
                </li>
              ))}
            </ul>
          ) : (
            <p>No events yet.</p>
          )}
        </section>
      </>
    );

  const data = detail.data!;
  const {
    event,
    stock,
    sales,
    expenses,
    cashSales,
    upiSales,
    cashExpenses,
    upiExpenses,
    cashAdjustments,
    cashAdjustmentPaise,
    expectedUnits,
  } = data;
  const addEntry = async (fields: Record<string, unknown>, key: string) => {
    await mutate(`/admin/events/${id}/entries`, { ...fields, entryId: key }, csrfToken);
    detail.reload();
  };
  const available = stock.filter((row) => row.taken > row.sold);
  const sale =
    !event.closed_at && available.length > 0 ? (
      <EntryForm
        title="Make a sale"
        button="Issue event invoice"
        save={async (fields, key) => {
          if (Number(fields.get('pendingScans')))
            throw new Error('Wait for the scanner to finish.');
          const items = available
            .map((row) => ({
              productId: row.product_id,
              quantity: Number(fields.get(row.product_id)),
              serialCodes: JSON.parse(
                value(fields, `serialCodes:${row.product_id}`) || '[]',
              ) as string[],
              tracked: row.serial_tracking,
              name: row.name,
            }))
            .filter((row) => row.quantity > 0);
          if (!items.length) throw new Error('Add at least one car to the bill.');
          const unscanned = items.find(
            (row) => row.tracked && row.quantity !== row.serialCodes.length,
          );
          if (unscanned) throw new Error(`Scan each ${unscanned.name} on this bill.`);
          const result = await mutate<{ invoice: { id: string } }>(
            '/billing/invoices',
            {
              channel: 'offline',
              eventId: id,
              customerName: value(fields, 'customer') || 'Walk-in customer',
              paymentMethod: value(fields, 'method'),
              items: items.map(({ productId, quantity, serialCodes }) => ({
                productId,
                quantity,
                serialCodes,
              })),
              idempotencyKey: key,
            },
            csrfToken,
          );
          if (seller) navigate(`/admin/billing/invoices/${result.invoice.id}`);
          else detail.reload();
        }}
      >
        <p>
          Scan each numbered car the customer is buying. You can enter a quantity first, then scan
          those cars.
        </p>
        <EventSaleItems key={id} products={available} eventId={id} />
        <label>
          Customer name (optional)
          <input name="customer" minLength={2} maxLength={200} />
        </label>
        <Payment />
      </EntryForm>
    ) : (
      <div className="panel">
        <h2>Make a sale</h2>
        <p>
          {event.closed_at
            ? 'This event is closed.'
            : 'Add cars to this event before making a sale.'}
        </p>
      </div>
    );
  if (seller)
    return (
      <>
        <PageHeading title={event.name}>
          <Link className="btn" to="/admin/events">
            Your events
          </Link>
        </PageHeading>
        <div className="event-workspace">{sale}</div>
      </>
    );
  return (
    <>
      <PageHeading title={event.name}>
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
                  name: value(fields, 'name'),
                  eventDate: value(fields, 'date'),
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
              <input name="name" required minLength={2} maxLength={120} defaultValue={event.name} />
            </label>
            <label>
              Event date
              <input
                name="date"
                type="date"
                required
                defaultValue={event.event_date.slice(0, 10)}
              />
            </label>
            <label>
              Opening cash float (₹)
              <input
                name="float"
                type="number"
                min="0"
                max="1000000"
                step="0.01"
                required
                defaultValue={(event.cash_float_paise / 100).toFixed(2)}
              />
            </label>
            <p className="muted">
              Every change is retained in the audit log. Issued invoices remain unchanged.
            </p>
          </EntryForm>
        )}
        <details className="panel billing-form event-money" open={!!event.closed_at || undefined}>
          <summary>Cash and UPI summary</summary>
          <p>
            {event.event_date.slice(0, 10)} · {event.closed_at ? 'Closed' : 'Open'}
          </p>
          <ul>
            <li>Opening cash float {money(event.cash_float_paise)}</li>
            <li>
              Cash sales {money(cashSales)} · Cash expenses {money(cashExpenses)}
            </li>
            <li>
              UPI sales {money(upiSales)} · UPI expenses {money(upiExpenses)}
            </li>
            <li>
              Expected closing cash{' '}
              {money(event.cash_float_paise + cashSales - cashExpenses + cashAdjustmentPaise)}
            </li>
            {cashAdjustments.map((adjustment) => (
              <li key={adjustment.id}>
                {adjustment.delta_paise > 0 ? 'Cash added' : 'Cash removed'}{' '}
                {money(Math.abs(adjustment.delta_paise))} · {adjustment.reason}
              </li>
            ))}
            <li>Expected net UPI {money(upiSales - upiExpenses)}</li>
            <li>
              Sales less event expenses {money(cashSales + upiSales - cashExpenses - upiExpenses)}
            </li>
          </ul>
          {event.closing && (
            <p>
              Counted cash {money(event.closing.cashCounted)} · Cash difference{' '}
              {money(event.closing.cashDifference)} · Actual net UPI{' '}
              {money(event.closing.upiCounted)} · UPI difference{' '}
              {money(event.closing.upiDifference)}
              {event.closing.note && ` · ${event.closing.note}`}
            </p>
          )}
        </details>
        <section className="panel billing-form">
          <h2>Event stock</h2>
          {stock.length ? (
            <ul>
              {stock.map((row) => {
                const missing =
                  event.closing?.missingUnits?.filter(
                    (unit) => unit.product_id === row.product_id,
                  ) || [];
                return (
                  <li key={row.product_id}>
                    {row.name} ({row.sku}) · Taken {row.taken} · Sold {row.sold} ·{' '}
                    {event.closed_at ? 'Returned' : 'Remaining'}{' '}
                    {event.closing?.countedStock?.[row.product_id] ?? row.taken - row.sold}
                    {!!missing.length && (
                      <ul>
                        <li>
                          Missing {missing.length} ·{' '}
                          {missing.map((unit) => unit.serial_code).join(', ')}
                        </li>
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>No stock taken yet.</p>
          )}
          {event.closing?.missingReason && (
            <p>Reason for missing cars · {event.closing.missingReason}</p>
          )}
        </section>
        {!event.closed_at && (
          <>
            <section id="event-take" hidden={task !== 'take'}>
              <EventStockBatch save={addEntry} />
              <details className="event-manual">
                <summary>Add stock without scanning</summary>
                <EntryForm
                  title="Add stock by model"
                  button="Reserve event stock"
                  save={(fields, key) =>
                    addEntry(
                      {
                        kind: 'stock',
                        productId: value(fields, 'productId'),
                        quantity: Number(fields.get('quantity')),
                        serialCodes: JSON.parse(value(fields, 'serialCodes') || '[]') as string[],
                      },
                      key,
                    )
                  }
                >
                  <StockPicker />
                </EntryForm>
              </details>
            </section>
            <section id="event-sell" hidden={task !== 'sell'}>
              {sale}
            </section>
            <details className="event-manual">
              <summary>Record an expense</summary>
              <EntryForm
                title="Add an expense"
                button="Save expense"
                save={(fields, key) =>
                  addEntry(
                    {
                      kind: 'expense',
                      description: value(fields, 'description'),
                      amountPaise: rupeesToPaise(fields.get('expense')),
                      method: value(fields, 'method'),
                    },
                    key,
                  )
                }
              >
                <label>
                  Description
                  <input name="description" required minLength={2} maxLength={200} />
                </label>
                <Amount name="expense" label="Expense (₹)" minimum={0.01} />
                <Payment />
              </EntryForm>
            </details>
            {superAdmin && (
              <details className="event-manual">
                <summary>Correct event stock or cash</summary>
                <EntryForm
                  title="Return a car to shop stock"
                  button="Remove car from event"
                  save={(fields, key) =>
                    addEntry(
                      {
                        kind: 'stock-release',
                        serialCode: value(fields, 'serialCode'),
                        reason: value(fields, 'reason'),
                      },
                      key,
                    )
                  }
                >
                  <p>Use this for an unsold car that was added to the event by mistake.</p>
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
                    Reason for stock correction
                    <input name="reason" minLength={2} maxLength={500} required />
                  </label>
                </EntryForm>
                <EntryForm
                  title="Add or remove cash"
                  button="Save cash adjustment"
                  save={(fields, key) =>
                    addEntry(
                      {
                        kind: 'cash-adjustment',
                        direction: value(fields, 'direction'),
                        amountPaise: rupeesToPaise(fields.get('amount')),
                        reason: value(fields, 'reason'),
                      },
                      key,
                    )
                  }
                >
                  <p>
                    Record money put into or taken out of the cash box outside a sale or expense.
                  </p>
                  <label>
                    Cash movement
                    <select name="direction">
                      <option value="in">Cash added</option>
                      <option value="out">Cash removed</option>
                    </select>
                  </label>
                  <Amount name="amount" label="Cash adjustment (₹)" minimum={0.01} />
                  <label>
                    Reason for cash adjustment
                    <input name="reason" minLength={2} maxLength={500} required />
                  </label>
                </EntryForm>
              </details>
            )}
          </>
        )}
        <section className="panel billing-form">
          <h2>Sales and expenses</h2>
          {!sales.length && !expenses.length && <p>No entries yet.</p>}
          <ul>
            {sales.map((sale) => (
              <li key={sale.id}>
                <Link className="text-link" to={`/admin/billing/invoices/${sale.id}`}>
                  {sale.invoice_number}
                </Link>{' '}
                · {sale.customer_name} · {sale.payment_method.toUpperCase()} ·{' '}
                {money(sale.total_paise)}
                {!!sale.items?.length && (
                  <ul>
                    {sale.items.map((item) => (
                      <li key={item.sku}>
                        {item.quantity} × {item.name} ({item.sku}) · {money(item.line_total_paise)}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          <ul>
            {expenses.map((row) => (
              <li key={row.id}>
                {row.description} · {row.method.toUpperCase()} · {money(row.amount_paise)}
              </li>
            ))}
          </ul>
        </section>
        {!event.closed_at && (
          <section id="event-return" hidden={task !== 'return'}>
            <EntryForm
              title="Return unsold cars and close"
              button="Close and return unsold stock"
              save={(fields, key) => {
                if (Number(fields.get('pendingScans')))
                  throw new Error('Wait for the scanner to finish.');
                return addEntry(
                  {
                    kind: 'close',
                    cashPaise: rupeesToPaise(fields.get('cash')),
                    upiPaise: rupeesToPaise(fields.get('upi')),
                    note: value(fields, 'note'),
                    countedStock: Object.fromEntries(
                      stock.map((row) => [row.product_id, Number(fields.get(row.product_id))]),
                    ),
                    returnedSerials: JSON.parse(value(fields, 'returnedSerials')) as unknown,
                    missingSerials: JSON.parse(
                      value(fields, 'confirmedMissing') || '[]',
                    ) as unknown,
                    missingReason: value(fields, 'missingReason'),
                  },
                  key,
                );
              }}
            >
              <EventReturns
                stock={stock}
                eventId={event.id}
                expectedUnits={expectedUnits}
                superAdmin={superAdmin}
              />
              <Amount name="cash" label="Counted closing cash (₹)" />
              <Amount name="upi" label="Actual net UPI (₹)" minimum={-1000000} />
              <label>
                Reconciliation note
                <textarea
                  name="note"
                  maxLength={500}
                  placeholder="Required if the payment totals differ"
                />
              </label>
            </EntryForm>
          </section>
        )}
      </div>
    </>
  );
}
