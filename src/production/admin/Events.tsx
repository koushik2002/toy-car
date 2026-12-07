import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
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
  } | null;
};
type EventDetail = {
  event: EventRecord;
  stock: { product_id: string; sku: string; name: string; taken: number; sold: number }[];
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
};
type Product = {
  id: string;
  name: string;
  sku: string;
  available: number;
  pricePaise: number;
  scannedSerialCode?: string;
  scannedUnitState?: string;
};
const value = (form: FormData, field: string) => String(form.get(field) ?? '').trim();

function EntryForm({
  title,
  button,
  children,
  save,
}: {
  title: string;
  button: string;
  children: ReactNode;
  save: (fields: FormData, key: string) => Promise<unknown>;
}) {
  const inFlight = useRef(false);
  const submission = useRef<{ fingerprint: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (inFlight.current) return;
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
      {children}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <button className="btn btn-primary" disabled={busy}>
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
  const scanner = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState('');
  const [serials, setSerials] = useState<Record<string, string[]>>({});

  async function addScannedModel() {
    const input = scanner.current;
    const code = input?.value.trim().toUpperCase();
    if (!input || !code) return;
    let model = products.find((product) => product.sku.toUpperCase() === code);
    let serialCode = '';
    if (!model) {
      try {
        const result = await request<{
          items: {
            id: string;
            scannedSerialCode?: string;
            scannedUnitState?: string;
            scannedEventId?: string | null;
          }[];
        }>(`/billing/products?q=${encodeURIComponent(code)}`);
        const unit = result.items.find((item) => item.scannedSerialCode?.toUpperCase() === code);
        if (!unit) {
          setFeedback('No unique unit or event product matches this barcode.');
          return;
        }
        if (unit.scannedUnitState !== 'reserved' || unit.scannedEventId !== eventId) {
          setFeedback('This physical unit is not reserved for this event.');
          return;
        }
        model = products.find((product) => product.product_id === unit.id);
        serialCode = unit.scannedSerialCode || '';
        if (serialCode && Object.values(serials).some((codes) => codes.includes(serialCode))) {
          setFeedback('This physical unit is already on the bill.');
          return;
        }
      } catch (reason) {
        setFeedback((reason as Error).message);
        return;
      }
    }
    const quantity = model && input.form?.elements.namedItem(model.product_id);
    if (!model || !(quantity instanceof HTMLInputElement)) {
      setFeedback(
        'This SKU has no stock available at this event. Check the code or reserve stock first.',
      );
      return;
    }
    if (Number(quantity.value) >= Number(quantity.max)) {
      setFeedback(`All available ${model.name} units are already on this bill.`);
      return;
    }
    quantity.stepUp();
    if (serialCode)
      setSerials((current) => ({
        ...current,
        [model!.product_id]: [...(current[model!.product_id] || []), serialCode],
      }));
    input.value = '';
    input.focus();
    setFeedback(`${model.name} · ${quantity.value} on this bill`);
  }

  return (
    <>
      <label>
        Scan or type event SKU
        <input
          ref={scanner}
          maxLength={80}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void addScannedModel();
            }
          }}
        />
      </label>
      <button type="button" className="btn btn-ghost" onClick={() => void addScannedModel()}>
        Add scanned item
      </button>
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

export function EventsPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { csrfToken, superAdmin } = useRole();
  const [editing, setEditing] = useState(false);
  const list = useResource<{ items: EventRecord[] }>(id ? null : '/admin/events');
  const detail = useResource<EventDetail>(id ? `/admin/events/${id}` : null);
  const resource = id ? detail : list;
  if (resource.error) return <ErrorPanel error={resource.error} retry={resource.reload} />;
  if (resource.loading || !resource.data) return <PageLoading label="Opening events…" />;

  if (!id)
    return (
      <>
        <PageHeading title="EVENTS" />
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
        <section className="panel billing-form">
          <h2>Event history</h2>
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
  const { event, stock, sales, expenses, cashSales, upiSales, cashExpenses, upiExpenses } = data;
  const addEntry = async (fields: Record<string, unknown>, key: string) => {
    await mutate(`/admin/events/${id}/entries`, { ...fields, entryId: key }, csrfToken);
    detail.reload();
  };
  const available = stock.filter((row) => row.taken > row.sold);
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
      <div className="billing-page">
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
        <section className="panel billing-form">
          <h2>Event reconciliation</h2>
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
              Expected closing cash {money(event.cash_float_paise + cashSales - cashExpenses)}
            </li>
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
        </section>
        <section className="panel billing-form">
          <h2>Event stock</h2>
          {stock.length ? (
            <ul>
              {stock.map((row) => (
                <li key={row.product_id}>
                  {row.name} ({row.sku}) · Taken {row.taken} · Sold {row.sold} ·{' '}
                  {event.closed_at ? 'Returned' : 'Remaining'} {row.taken - row.sold}
                </li>
              ))}
            </ul>
          ) : (
            <p>No stock taken yet.</p>
          )}
        </section>
        {!event.closed_at && (
          <>
            <EntryForm
              title="Take stock"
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
            {available.length > 0 && (
              <EntryForm
                title="Record a customer sale"
                button="Issue event invoice"
                save={async (fields, key) => {
                  const items = available
                    .map((row) => ({
                      productId: row.product_id,
                      quantity: Number(fields.get(row.product_id)),
                      serialCodes: JSON.parse(
                        value(fields, `serialCodes:${row.product_id}`) || '[]',
                      ) as string[],
                    }))
                    .filter((row) => row.quantity > 0);
                  if (!items.length) throw new Error('Enter the quantity of at least one product.');
                  await mutate(
                    '/billing/invoices',
                    {
                      channel: 'offline',
                      eventId: id,
                      customerName: value(fields, 'customer') || 'Walk-in customer',
                      paymentMethod: value(fields, 'method'),
                      items,
                      idempotencyKey: key,
                    },
                    csrfToken,
                  );
                  detail.reload();
                }}
              >
                <label>
                  Customer name (optional)
                  <input name="customer" minLength={2} maxLength={200} />
                </label>
                <Payment />
                <p>
                  Scan each model or enter quantities directly. Choose the payment method for this
                  bill.
                </p>
                <EventSaleItems key={id} products={available} eventId={id} />
                <p>Current catalogue prices and configured billing tax apply.</p>
              </EntryForm>
            )}
            <EntryForm
              title="Record an expense"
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
          <EntryForm
            title="Close event"
            button="Close and return unsold stock"
            save={(fields, key) =>
              addEntry(
                {
                  kind: 'close',
                  cashPaise: rupeesToPaise(fields.get('cash')),
                  upiPaise: rupeesToPaise(fields.get('upi')),
                  note: value(fields, 'note'),
                  countedStock: Object.fromEntries(
                    stock.map((row) => [row.product_id, Number(fields.get(row.product_id))]),
                  ),
                },
                key,
              )
            }
          >
            <p>
              Count the physical returns. Closing locks the event and returns the reconciled units
              to shop inventory.
            </p>
            <div className="billing-field-grid">
              {stock.map((row) => (
                <label key={row.product_id}>
                  Counted returns · {row.name} ({row.sku})
                  <input
                    name={row.product_id}
                    type="number"
                    min="0"
                    step="1"
                    max={row.taken}
                    required
                  />
                </label>
              ))}
            </div>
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
        )}
      </div>
    </>
  );
}
