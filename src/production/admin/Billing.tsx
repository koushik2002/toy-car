import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Barcode,
  ChevronDown,
  Download,
  Plus,
  Printer,
  ReceiptText,
  Save,
  Search,
  Settings2,
  ShoppingBasket,
  Trash2,
  Undo2,
} from 'lucide-react';
import { dateTime, money, mutate, request, apiBase, type Invoice } from '../api';
import { EditEventBill } from './EditEventBill';
import { InvoiceDocument } from '../InvoiceDocument';
import { Badge, Empty, ErrorPanel, PageLoading, useUI } from '../ui';
import { useResource } from '../useResource';
import { newKey, PageHeading, rupeesToPaise, useRole } from './shared';

type InvoiceSummary = {
  id: string;
  invoice_number: string;
  order_id: string | null;
  channel: 'online' | 'offline';
  customer_name: string;
  total_paise: number;
  created_at: string;
  payment_method: string;
  stock_type: string;
  event_id: string | null;
};
type EligibleOrder = {
  id: string;
  total_paise: number;
  status: string;
  created_at: string;
  customer_name: string;
  email: string;
};
type BillingSettings = {
  id: string;
  legalName: string;
  gstin: string | null;
  invoicePrefix: string;
  defaultTaxBps: number;
  active: boolean;
};
type Line = {
  key: string;
  product: BillingProduct | null;
  custom: boolean;
  name: string;
  price: string;
  quantity: number;
  hsn: string;
  rowDiscount: string;
  serialCodes: string[];
};
type BillingProduct = {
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
const blankLine = (custom = false): Line => ({
  key: newKey(),
  product: null,
  custom,
  name: '',
  price: '',
  quantity: 1,
  hsn: '',
  rowDiscount: '',
  serialCodes: [],
});
const payments = [
  ['cash', 'Cash'],
  ['upi', 'UPI'],
  ['card', 'Card'],
  ['bank_transfer', 'Bank transfer'],
] as const;

function lineTotal(line: Line) {
  const unitPrice = line.custom ? rupeesToPaise(line.price) : (line.product?.pricePaise ?? 0);
  return unitPrice * (Number.isFinite(line.quantity) ? line.quantity : 0);
}

type EventBilling = {
  id: string;
  name: string;
  stock: { product_id: string; taken: number; sold: number }[];
  active: boolean;
};
export function BillingPage({ event }: { event?: EventBilling } = {}) {
  const ui = useUI();
  const navigate = useNavigate();
  const { user, csrfToken, manager, superAdmin } = useRole();
  const [queryParams] = useSearchParams();
  const [view, setView] = useState<'counter' | 'history' | 'settings'>(() =>
    superAdmin && !event && queryParams.get('view') === 'settings' ? 'settings' : 'counter',
  );
  const [historyQuery, setHistoryQuery] = useState('');
  const [stockFilter, setStockFilter] = useState('all');
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [historyPayment, setHistoryPayment] = useState('');
  const [historyOffset, setHistoryOffset] = useState(0);
  const historyParams = new URLSearchParams();
  if (historyQuery.trim()) historyParams.set('q', historyQuery.trim());
  if (stockFilter !== 'all') historyParams.set('stock', stockFilter);
  if (from) historyParams.set('from', from);
  if (to) historyParams.set('to', to);
  if (event) historyParams.set('eventId', event.id);
  if (historyPayment) historyParams.set('payment', historyPayment);
  const invoices = useResource<{ items: InvoiceSummary[]; total: number; totalPaise: number }>(
    view === 'history' ? `/billing/invoices?${historyParams}&offset=${historyOffset}` : null,
  );
  const eligible = useResource<{ items: EligibleOrder[] }>(
    manager && !event && view === 'history' ? '/billing/eligible-orders' : null,
  );
  const active = useResource<{ settings: BillingSettings | null }>('/billing/settings/active');
  const draftStorageKey = `tinykars.bill-draft.v1.${user?.id}.${event?.id ?? 'counter'}`;
  const [draft] = useState(() => {
    try {
      return JSON.parse(sessionStorage.getItem(draftStorageKey) || 'null') as {
        customer: { name: string; phone: string; email: string; address: string };
        cart: { lines: Line[]; message: string; failed: boolean; scans: string[] };
        payment: string;
        split: { cash: string; upi: string; card: string };
        shipping: string;
        discount: string;
        note: string;
        billKey: string;
      } | null;
    } catch {
      return null;
    }
  });
  const [customer, setCustomer] = useState(
    draft?.customer ?? { name: '', phone: '', email: '', address: '' },
  );
  const [cart, setCart] = useState(
    draft?.cart ?? {
      lines: [] as Line[],
      message: '',
      failed: false,
      scans: [] as string[],
    },
  );
  const { lines } = cart;
  const serialsNeeded = lines.some(
    (line) => line.product?.serialTracking && line.serialCodes.length !== line.quantity,
  );
  const setLines = (updateLines: (lines: Line[]) => Line[]) =>
    setCart((current) => ({ ...current, lines: updateLines(current.lines) }));
  const [payment, setPayment] = useState(draft?.payment ?? 'cash');
  const [split, setSplit] = useState(draft?.split ?? { cash: '', upi: '', card: '' });
  const submitting = useRef(false);
  const [shipping, setShipping] = useState(draft?.shipping ?? '0');
  const [discount, setDiscount] = useState(draft?.discount ?? '0');
  const [note, setNote] = useState(draft?.note ?? 'Thank you for collecting with Tiny Kars!');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Kept for the whole form so a double submit cannot issue two invoices.
  const [billKey, setBillKey] = useState(draft?.billKey ?? newKey);
  const scanner = useRef<HTMLInputElement>(null);
  const scanQueue = useRef(Promise.resolve());
  const [pending, setPending] = useState(0);

  const deskActive = event?.active ?? true;
  useEffect(() => {
    try {
      if (!cart.lines.length && !Object.values(customer).some(Boolean)) {
        sessionStorage.removeItem(draftStorageKey);
      } else {
        sessionStorage.setItem(
          draftStorageKey,
          JSON.stringify({ customer, cart, payment, split, shipping, discount, note, billKey }),
        );
      }
    } catch {
      /* Billing remains usable when browser storage is disabled. */
    }
  }, [
    draftStorageKey,
    deskActive,
    customer,
    cart,
    payment,
    split,
    shipping,
    discount,
    note,
    billKey,
  ]);
  useEffect(() => {
    if (deskActive && view === 'counter' && window.matchMedia('(pointer: fine)').matches)
      scanner.current?.focus();
  }, [view, deskActive]);

  function reset() {
    setCustomer({ name: '', phone: '', email: '', address: '' });
    setCart({ lines: [], message: '', failed: false, scans: [] as string[] });
    setPayment('cash');
    setSplit({ cash: '', upi: '', card: '' });
    setShipping('0');
    setDiscount('0');
    setNote('Thank you for collecting with Tiny Kars!');
    if (scanner.current) {
      scanner.current.value = '';
      scanner.current.focus();
    }
    setError('');
    setBillKey(newKey());
  }
  const taxBps = active.data?.settings?.defaultTaxBps ?? null;
  const totals = useMemo(() => {
    const subtotal = lines.reduce((sum, line) => sum + lineTotal(line), 0);
    const rowDiscount = manager
      ? lines.reduce((sum, line) => sum + rupeesToPaise(line.rowDiscount), 0)
      : 0;
    const discountPaise = manager ? rowDiscount + rupeesToPaise(discount) : 0;
    const shippingPaise = rupeesToPaise(shipping);
    const tax = taxBps === null ? 0 : Math.floor(((subtotal - discountPaise) * taxBps) / 10000);
    return {
      subtotal,
      discountPaise,
      shippingPaise,
      tax,
      total: subtotal - discountPaise + shippingPaise + tax,
    };
  }, [lines, discount, shipping, taxBps, manager]);

  const invalidDiscount =
    lines.some((line) => rupeesToPaise(line.rowDiscount) > lineTotal(line)) ||
    totals.discountPaise > totals.subtotal;
  const splitAmounts = {
    cash: rupeesToPaise(split.cash),
    upi: rupeesToPaise(split.upi),
    card: rupeesToPaise(split.card),
  };
  const remaining =
    totals.total - Object.values(splitAmounts).reduce((sum, amount) => sum + amount, 0);
  const invalidSplit =
    payment === 'split' &&
    (remaining !== 0 ||
      Object.values(split).some(
        (value) =>
          value !== '' && (!/^\d+(\.\d{0,2})?$/.test(value) || !Number.isFinite(Number(value))),
      ));
  function undoScan() {
    setCart((current) => {
      const last = [...current.scans]
        .reverse()
        .find((code) => current.lines.some((line) => line.serialCodes.includes(code)));
      if (!last) return current;
      return {
        ...current,
        scans: current.scans.filter((code) => code !== last),
        failed: false,
        message: 'Last scan removed.',
        lines: current.lines.flatMap((line) =>
          line.serialCodes.includes(last)
            ? line.quantity <= 1
              ? []
              : [
                  {
                    ...line,
                    quantity: line.quantity - 1,
                    serialCodes: line.serialCodes.filter((code) => code !== last),
                  },
                ]
            : [line],
        ),
      };
    });
    scanner.current?.focus();
  }
  const update = (key: string, value: Partial<Line>) =>
    !busy &&
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...value } : line)));

  function addToCart(product: BillingProduct) {
    const serial = product.scannedSerialCode;
    if (event) {
      const allocated = event.stock.find((item) => item.product_id === product.id);
      product = { ...product, available: allocated ? allocated.taken - allocated.sold : 0 };
    }
    setCart((current) => {
      if (
        serial &&
        (event
          ? product.scannedUnitState !== 'reserved' || product.scannedEventId !== event.id
          : product.scannedUnitState !== 'available')
      )
        return {
          ...current,
          message: event
            ? 'This car is not in this event’s available stock.'
            : `This unit is ${product.scannedUnitState || 'unavailable'}.`,
          failed: true,
        };
      if (serial && current.lines.some((line) => line.serialCodes.includes(serial)))
        return { ...current, message: 'This barcode is already in the cart.', failed: true };
      const existing = current.lines.find((line) => line.product?.id === product.id);
      const currentQuantity = existing?.quantity || 0;
      const quantity = serial
        ? Math.max(currentQuantity, (existing?.serialCodes.length || 0) + 1)
        : currentQuantity + 1;
      if (quantity > Math.min(100, product.available))
        return {
          ...current,
          message: `Only ${Math.min(100, product.available)} units can be added for ${product.name}.`,
          failed: true,
        };
      const updated: Line = {
        ...(existing || blankLine()),
        product,
        quantity,
        serialCodes: [...(existing?.serialCodes || []), ...(serial ? [serial] : [])],
      };
      return {
        lines: existing
          ? current.lines.map((line) => (line === existing ? updated : line))
          : [...current.lines, updated],
        scans: serial
          ? [...current.scans.filter((code) => code !== serial), serial]
          : current.scans,
        message: `${product.name} added · ${quantity} in cart`,
        failed: false,
      };
    });
  }

  function scanUnit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = scanner.current;
    const code = input?.value.trim();
    if (!input || !code || busy) return;
    // Clear immediately so another keyboard-style scan can begin while the request is running.
    input.value = '';
    input.focus();
    setPending((current) => current + 1);
    scanQueue.current = scanQueue.current.then(async () => {
      try {
        const result = await request<{ items: BillingProduct[] }>(
          `/billing/products?q=${encodeURIComponent(code)}`,
        );
        const product = result.items.find(
          (item) => item.scannedSerialCode?.toUpperCase() === code.toUpperCase(),
        );
        if (product) addToCart(product);
        else
          setCart((current) => ({
            ...current,
            message: `No unit matches ${code}. Use Find product for a model SKU.`,
            failed: true,
          }));
      } catch (reason) {
        setCart((current) => ({ ...current, message: (reason as Error).message, failed: true }));
      } finally {
        setPending((current) => current - 1);
      }
    });
  }

  async function generate(submission: FormEvent) {
    submission.preventDefault();
    if (pending || busy || submitting.current || serialsNeeded || invalidDiscount || invalidSplit)
      return;
    setError('');
    const ready = lines.filter((line) => line.product || (line.custom && line.name.trim()));
    if (!ready.length) {
      setError('Add at least one collectible.');
      return;
    }
    submitting.current = true;
    setBusy(true);
    try {
      const result = await mutate<{ invoice: { id: string } }>(
        '/billing/invoices',
        {
          channel: 'offline',
          customerName: customer.name.trim() || 'Walk-in customer',
          customerPhone: customer.phone.trim(),
          customerEmail: customer.email.trim(),
          customerAddress: customer.address.trim(),
          paymentMethod: payment,
          expectedTotalPaise: totals.total,
          ...(event ? { eventId: event.id } : {}),
          ...(payment === 'split' ? { paymentBreakdown: splitAmounts } : {}),
          note: note.trim(),
          shippingPaise: totals.shippingPaise,
          ...(manager && rupeesToPaise(discount) ? { discountPaise: rupeesToPaise(discount) } : {}),
          items: ready.map((line) =>
            line.custom
              ? {
                  name: line.name.trim(),
                  unitPricePaise: rupeesToPaise(line.price),
                  quantity: line.quantity,
                  ...(manager && rupeesToPaise(line.rowDiscount)
                    ? { lineDiscountPaise: rupeesToPaise(line.rowDiscount) }
                    : {}),
                  ...(line.hsn ? { hsn: line.hsn } : {}),
                }
              : {
                  productId: line.product!.id,
                  quantity: line.quantity,
                  ...(manager && rupeesToPaise(line.rowDiscount)
                    ? { lineDiscountPaise: rupeesToPaise(line.rowDiscount) }
                    : {}),
                  ...(line.hsn ? { hsn: line.hsn } : {}),
                  ...(line.serialCodes.length ? { serialCodes: line.serialCodes } : {}),
                },
          ),
          idempotencyKey: billKey,
        },
        csrfToken,
      );
      ui.toast('Bill generated. Stock updated and queued for Tally.');
      try {
        sessionStorage.removeItem(draftStorageKey);
      } catch {
        /* Storage unavailable. */
      }
      reset();
      navigate(`/admin/billing/invoices/${result.invoice.id}`);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function invoiceOnline(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const orderId = String(new FormData(event.currentTarget).get('orderId') || '');
    setBusy(true);
    await ui.run(async () => {
      const result = await mutate<{ invoice: { id: string } }>(
        '/billing/invoices',
        { channel: 'online', orderId, idempotencyKey: newKey() },
        csrfToken,
      );
      navigate(`/admin/billing/invoices/${result.invoice.id}`);
    }, 'Online invoice issued.');
    setBusy(false);
  }

  return (
    <>
      {!event && <PageHeading title="Billing desk" />}
      <div className="billing-context">
        <span>{event ? event.name + ' · Selling' : 'Shop counter'}</span>
        <span>
          {new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })} · Bill no. assigned
          on save
        </span>
      </div>
      <div className="billing-page counter-billing">
        <div className="billing-actions" role="group" aria-label="Billing views">
          <button
            type="button"
            className="btn"
            aria-pressed={view === 'counter'}
            onClick={() => setView('counter')}
          >
            New bill
          </button>
          <button
            type="button"
            className="btn"
            aria-pressed={view === 'history'}
            onClick={() => setView('history')}
          >
            Bill history
          </button>
          {superAdmin && !event && (
            <button
              type="button"
              className="btn"
              aria-pressed={view === 'settings'}
              onClick={() => setView('settings')}
            >
              Billing settings
            </button>
          )}
        </div>
        {view === 'counter' && lines.length > 0 && (
          <p className="bill-draft-status" role="status">
            Unfinished bill saved in this tab ·{' '}
            {lines.reduce((sum, line) => sum + line.quantity, 0)} pieces
          </p>
        )}
        {view === 'counter' && (
          <div className="counter-workspace">
            <section className="counter-entry" aria-label="Add products">
              <form className="counter-scan" onSubmit={scanUnit}>
                <label htmlFor="counter-serial">
                  {event ? 'Scan a car to sell' : 'Scan barcode'}
                </label>
                <div className="counter-scan-controls">
                  <div className="counter-scan-field">
                    <Barcode size={22} aria-hidden="true" />
                    <input
                      id="counter-serial"
                      ref={scanner}
                      maxLength={80}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      enterKeyHint="go"
                      readOnly={busy}
                      placeholder="Scan or type serial"
                    />
                  </div>
                  <button className="btn counter-add" disabled={busy}>
                    Add barcode
                  </button>
                </div>
              </form>
              <p
                className={cart.failed ? 'form-error counter-feedback' : 'muted counter-feedback'}
                role="status"
              >
                {pending
                  ? `Adding ${pending === 1 ? 'item' : `${pending} items`}…`
                  : cart.message || 'Press Enter to add a typed barcode.'}
              </p>
              <FindBillingProduct
                disabled={busy || pending > 0}
                eventStock={event?.stock}
                add={(product) => {
                  addToCart(product);
                  scanner.current?.focus();
                }}
              />
            </section>
            <form className="counter-bill-form" onSubmit={generate}>
              <section className="billing-form counter-cart" aria-labelledby="counter-cart-title">
                <div className="counter-cart-heading">
                  <h2 id="counter-cart-title">Bill items</h2>
                  <span>
                    {lines.reduce(
                      (count, line) => count + (Number.isFinite(line.quantity) ? line.quantity : 0),
                      0,
                    )}{' '}
                    pieces
                  </span>
                </div>
                {!lines.length && (
                  <div className="counter-empty">
                    <ShoppingBasket size={24} aria-hidden="true" />
                    <strong>Cart is empty</strong>
                    <p>Scan a barcode or find a product to start.</p>
                  </div>
                )}
                {!!lines.length && (
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={busy || pending > 0 || !lines.some((line) => line.serialCodes.length)}
                    onClick={undoScan}
                  >
                    <Undo2 size={14} /> Undo last scan
                  </button>
                )}
                {!!lines.length && (
                  <div className="bill-grid-head">
                    <span>No.</span>
                    <span>SKU / product</span>
                    <span>Qty</span>
                    <span>Price</span>
                    <span>Disc. ₹</span>
                    <span>Net</span>
                    <span />
                  </div>
                )}
                <div className="billing-lines">
                  {lines.map((line, index) => (
                    <BillLine
                      key={line.key}
                      line={line}
                      index={index}
                      manager={manager}
                      disabled={busy || pending > 0}
                      onChange={(value) => update(line.key, value)}
                      onRemove={() =>
                        setLines((current) => current.filter((item) => item.key !== line.key))
                      }
                    />
                  ))}
                </div>
                {manager && !event && (
                  <div className="cr-editor-actions">
                    <button
                      className="btn"
                      type="button"
                      onClick={() => setLines((current) => [...current, blankLine(true)])}
                    >
                      <Plus size={16} /> Add custom item
                    </button>
                  </div>
                )}
                <details
                  className="counter-options"
                  onInvalidCapture={(event) => {
                    event.currentTarget.open = true;
                  }}
                >
                  <summary>Customer details (optional)</summary>
                  <div className="billing-field-grid">
                    <label>
                      Customer name
                      <input
                        minLength={2}
                        maxLength={200}
                        value={customer.name}
                        onChange={(e) => setCustomer({ ...customer, name: e.target.value })}
                        placeholder="Walk-in customer"
                      />
                    </label>
                    <label>
                      Phone (optional)
                      <input
                        type="tel"
                        inputMode="tel"
                        maxLength={30}
                        value={customer.phone}
                        onChange={(e) => setCustomer({ ...customer, phone: e.target.value })}
                        placeholder="10-digit mobile (optional)"
                      />
                    </label>
                  </div>
                  <label>
                    Customer email (optional)
                    <input
                      type="email"
                      maxLength={320}
                      value={customer.email}
                      onChange={(e) => setCustomer({ ...customer, email: e.target.value })}
                    />
                  </label>
                  <label>
                    Customer address (optional)
                    <textarea
                      maxLength={500}
                      value={customer.address}
                      onChange={(e) => setCustomer({ ...customer, address: e.target.value })}
                      placeholder="Delivery or billing address"
                    />
                  </label>
                </details>
                <details
                  className="counter-options"
                  onInvalidCapture={(event) => {
                    event.currentTarget.open = true;
                  }}
                >
                  <summary>Bill options</summary>
                  <div className="billing-field-grid">
                    <label>
                      Bill shipping (₹)
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={shipping}
                        onChange={(e) => setShipping(e.target.value)}
                      />
                    </label>
                    {manager && (
                      <label>
                        Bill discount (₹)
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={discount}
                          onChange={(e) => setDiscount(e.target.value)}
                        />
                      </label>
                    )}
                  </div>
                  <label>
                    Bill note
                    <textarea
                      maxLength={500}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                  </label>
                </details>
              </section>
              <aside className="counter-payment" aria-label="Payment summary">
                <h2>Payment</h2>
                <div className="payment-due">
                  <small>Amount to pay</small>
                  <strong>{money(totals.total)}</strong>
                </div>
                <div
                  className="billing-payment-buttons"
                  role="group"
                  aria-label="Payment received by"
                >
                  {[...payments.slice(0, 3), ['split', 'Split payment']].map(([value, label]) => (
                    <button
                      className="btn"
                      type="button"
                      key={value}
                      aria-pressed={payment === value}
                      disabled={busy}
                      onClick={() => setPayment(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {!event && (
                  <details className="counter-options">
                    <summary>More payment options</summary>
                    <button
                      className="btn"
                      type="button"
                      aria-pressed={payment === 'bank_transfer'}
                      onClick={() => setPayment('bank_transfer')}
                    >
                      Bank transfer
                    </button>
                  </details>
                )}
                {payment === 'split' && (
                  <div className="billing-split">
                    {(['cash', 'upi', 'card'] as const).map((method) => (
                      <label key={method}>
                        {method === 'upi' ? 'UPI' : method === 'cash' ? 'Cash' : 'Card'} (₹)
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={split[method]}
                          onChange={(e) => {
                            const value = e.target.value;
                            setSplit((previous) => ({
                              ...previous,
                              [method]: value,
                              ...(method === 'cash' && !rupeesToPaise(previous.card)
                                ? {
                                    upi: String(
                                      Math.max(0, totals.total - rupeesToPaise(value)) / 100,
                                    ),
                                  }
                                : {}),
                            }));
                          }}
                        />
                      </label>
                    ))}
                    <p role="status">
                      {remaining === 0
                        ? '₹0 remaining'
                        : money(Math.abs(remaining)) + (remaining > 0 ? ' still due' : ' overpaid')}
                    </p>
                  </div>
                )}
                {invalidDiscount && (
                  <p className="form-error" role="alert">
                    Check the discount amounts.
                  </p>
                )}
                <div className="totals">
                  <p>
                    <span>Subtotal</span>
                    <b>{money(totals.subtotal)}</b>
                  </p>
                  {totals.discountPaise > 0 && (
                    <p>
                      <span>Discount</span>
                      <b>−{money(totals.discountPaise)}</b>
                    </p>
                  )}
                  {totals.shippingPaise > 0 && (
                    <p>
                      <span>Shipping</span>
                      <b>{money(totals.shippingPaise)}</b>
                    </p>
                  )}
                  {taxBps ? (
                    <p>
                      <span>Tax ({taxBps / 100}%)</span>
                      <b>{money(totals.tax)}</b>
                    </p>
                  ) : null}
                </div>
                {active.data?.settings === null && (
                  <p className="form-error" role="alert">
                    Billing settings must be activated before issuing a bill.
                  </p>
                )}
                {error && (
                  <p className="form-error" role="alert">
                    {error}
                  </p>
                )}
                {serialsNeeded && (
                  <p role="status">Scan each numbered car before generating the bill.</p>
                )}
                <button
                  className="btn btn-primary full"
                  disabled={
                    busy ||
                    pending > 0 ||
                    !lines.length ||
                    serialsNeeded ||
                    invalidDiscount ||
                    invalidSplit ||
                    !active.data?.settings
                  }
                >
                  <ReceiptText size={18} />{' '}
                  {busy ? 'Issuing…' : event ? 'Issue event invoice' : 'Generate bill'}
                </button>
                <button
                  className="btn counter-clear"
                  type="button"
                  onClick={() => {
                    if (!lines.length || window.confirm('Clear this unfinished bill?')) reset();
                  }}
                  disabled={busy || pending > 0}
                >
                  Clear bill
                </button>
              </aside>
            </form>
          </div>
        )}
        {view === 'history' && (
          <>
            {manager && !event && (
              <div className="panel">
                <h2>Invoice a paid online order</h2>
                {eligible.error ? (
                  <ErrorPanel error={eligible.error} retry={eligible.reload} />
                ) : eligible.loading ? (
                  <p role="status">Loading paid orders…</p>
                ) : eligible.data?.items.length ? (
                  <form className="cr-inline-form" onSubmit={invoiceOnline}>
                    <label>
                      Order
                      <select name="orderId" required>
                        {eligible.data.items.map((order) => (
                          <option key={order.id} value={order.id}>
                            {order.customer_name} · {money(order.total_paise)} ·{' '}
                            {dateTime(order.created_at)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button className="btn btn-primary" disabled={busy}>
                      Issue online invoice
                    </button>
                  </form>
                ) : (
                  <p className="muted">Every paid online order already has an invoice.</p>
                )}
              </div>
            )}
            <div className="panel table-panel">
              <h2>Issued bills</h2>
              <p className="muted">Search all bills or choose a date range.</p>
              <div className="admin-toolbar">
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => {
                    setFrom(today);
                    setTo(today);
                    setHistoryOffset(0);
                  }}
                >
                  Today
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => {
                    setFrom('');
                    setTo('');
                    setHistoryOffset(0);
                  }}
                >
                  All dates
                </button>
                <input
                  aria-label="Search bills"
                  value={historyQuery}
                  onChange={(e) => {
                    setHistoryQuery(e.target.value);
                    setHistoryOffset(0);
                  }}
                  placeholder="Bill, customer, model or barcode"
                />
                <select
                  aria-label="Stock type"
                  value={stockFilter}
                  onChange={(e) => {
                    setStockFilter(e.target.value);
                    setHistoryOffset(0);
                  }}
                >
                  <option value="all">All stock</option>
                  <option>Regular</option>
                  <option>Custom</option>
                  <option>Mixed</option>
                </select>
                <label>
                  From
                  <input
                    type="date"
                    value={from}
                    onChange={(e) => {
                      setFrom(e.target.value);
                      setHistoryOffset(0);
                    }}
                  />
                </label>
                <label>
                  To
                  <input
                    type="date"
                    value={to}
                    onChange={(e) => {
                      setTo(e.target.value);
                      setHistoryOffset(0);
                    }}
                  />
                </label>
                <select
                  aria-label="Filter payment"
                  value={historyPayment}
                  onChange={(e) => {
                    setHistoryPayment(e.target.value);
                    setHistoryOffset(0);
                  }}
                >
                  <option value="">All payments</option>
                  {[...payments, ['split', 'Split']].map(([m, label]) => (
                    <option key={m} value={m}>
                      {label}
                    </option>
                  ))}
                </select>
                <a
                  className="btn btn-small"
                  href={`${apiBase}/billing/invoices?${historyParams}&export=csv`}
                  download
                >
                  Export Excel (CSV)
                </a>
              </div>
              {invoices.data && (
                <p>
                  <strong>{money(invoices.data.totalPaise)}</strong> · {invoices.data.total}{' '}
                  matching bills
                </p>
              )}
              {invoices.error ? (
                <ErrorPanel error={invoices.error} retry={invoices.reload} />
              ) : invoices.loading ? (
                <p role="status">Loading bills…</p>
              ) : invoices.data?.items.length ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Invoice</th>
                        <th>Customer</th>
                        <th>Sale</th>
                        <th>Total</th>
                        <th>Issued (IST)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {invoices.data.items.map((invoice) => (
                        <tr key={invoice.id}>
                          <td>
                            <Link to={`/admin/billing/invoices/${invoice.id}`}>
                              {invoice.invoice_number}
                            </Link>
                          </td>
                          <td>{invoice.customer_name}</td>
                          <td>
                            <Badge
                              status={invoice.channel === 'online' ? 'shipped' : 'confirmed'}
                              label={
                                invoice.channel === 'online'
                                  ? 'Online'
                                  : invoice.event_id
                                    ? 'Event'
                                    : 'Counter'
                              }
                            />
                          </td>
                          <td>{invoice.stock_type}</td>
                          <td>
                            {invoice.payment_method === 'upi'
                              ? 'UPI'
                              : invoice.payment_method.replaceAll('_', ' ')}
                          </td>
                          <td>{money(invoice.total_paise)}</td>
                          <td>{dateTime(invoice.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty title="No matching bills" />
              )}
              {!!invoices.data && invoices.data.total > 50 && (
                <div className="billing-actions">
                  <button
                    className="btn"
                    disabled={historyOffset === 0}
                    onClick={() => setHistoryOffset(Math.max(0, historyOffset - 50))}
                  >
                    Previous
                  </button>
                  <button
                    className="btn"
                    disabled={historyOffset + 50 >= invoices.data.total}
                    onClick={() => setHistoryOffset(historyOffset + 50)}
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
          </>
        )}
        {view === 'settings' && superAdmin && <BillingSettingsPanel onActivated={active.reload} />}
      </div>
    </>
  );
}

function FindBillingProduct({
  add,
  disabled,
  eventStock,
}: {
  eventStock?: EventBilling['stock'];
  add: (product: BillingProduct) => void;
  disabled: boolean;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<BillingProduct[]>([]);
  const [message, setMessage] = useState('');
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const term = query.trim();
    if (!term) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const result = await request<{ items: BillingProduct[] }>(
          `/billing/products?q=${encodeURIComponent(term)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const matches = result.items.filter(
          (product) =>
            !product.scannedSerialCode &&
            (eventStock
              ? eventStock.some((row) => row.product_id === product.id && row.taken > row.sold)
              : product.available > 0),
        );
        setResults(matches);
        setMessage(matches.length ? '' : 'No in-stock products found.');
      } catch {
        if (!controller.signal.aborted) setMessage('Search unavailable. Try again.');
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, eventStock]);

  function choose(product: BillingProduct) {
    setQuery('');
    setResults([]);
    setMessage('');
    if (details.current) details.current.open = false;
    add(product);
  }

  return (
    <details ref={details} className="counter-find">
      <summary>
        <Search size={16} aria-hidden="true" />
        Find product
        <ChevronDown size={14} aria-hidden="true" />
      </summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const exact = results.find(
            (product) => product.sku.toUpperCase() === query.trim().toUpperCase(),
          );
          const match = exact || (results.length === 1 ? results[0] : undefined);
          if (match && !disabled) choose(match);
        }}
      >
        <label>
          Product name or SKU
          <input
            value={query}
            maxLength={100}
            placeholder="Search by name or SKU"
            onChange={(event) => {
              setResults([]);
              setMessage('');
              setQuery(event.target.value);
            }}
          />
        </label>
        {message && <p role="status">{message}</p>}
        {results.length > 0 && (
          <ul className="counter-search-results">
            {results.map((product) => (
              <li key={product.id}>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={disabled}
                  onClick={() => choose(product)}
                >
                  {product.name} · {money(product.pricePaise)} · Add
                </button>
              </li>
            ))}
          </ul>
        )}
      </form>
    </details>
  );
}

function BillLine({
  line,
  index,
  manager,
  disabled,
  onChange,
  onRemove,
}: {
  line: Line;
  index: number;
  manager: boolean;
  disabled: boolean;
  onChange: (value: Partial<Line>) => void;
  onRemove: () => void;
}) {
  return (
    <div className="billing-line">
      <span className="bill-line-number">{index + 1}</span>
      <div className="counter-line-name">
        <strong>{line.custom ? 'Custom item' : line.product?.name}</strong>
        {!line.custom && (
          <small>
            {line.product?.sku} · {money(line.product?.pricePaise ?? 0)} each
          </small>
        )}
      </div>
      <span className="bill-line-price">
        {money(line.custom ? rupeesToPaise(line.price) : (line.product?.pricePaise ?? 0))}
      </span>
      <span className="bill-line-discount">
        {manager ? (
          <input
            aria-label={`Discount for item ${index + 1}`}
            type="number"
            min="0"
            step="0.01"
            value={line.rowDiscount}
            placeholder="0"
            disabled={disabled}
            onChange={(e) => onChange({ rowDiscount: e.target.value })}
          />
        ) : (
          '—'
        )}
      </span>
      {line.custom && (
        <div className="billing-field-grid counter-line-custom">
          <label>
            Item name
            <input
              aria-label={`Item name ${index + 1}`}
              required
              minLength={2}
              maxLength={200}
              value={line.name}
              onChange={(e) => onChange({ name: e.target.value })}
            />
          </label>
          <label>
            Unit price (₹)
            <input
              aria-label={`Item price ${index + 1}`}
              type="number"
              min="0"
              step="0.01"
              required
              value={line.price}
              onChange={(e) => onChange({ price: e.target.value })}
            />
          </label>
        </div>
      )}
      <label className="counter-line-quantity">
        Quantity
        <input
          aria-label={`Item quantity ${index + 1}`}
          type="number"
          min={Math.max(1, line.serialCodes.length)}
          max={line.product ? Math.min(100, line.product.available) : 100}
          step="1"
          required
          value={Number.isFinite(line.quantity) ? line.quantity : ''}
          onChange={(e) => onChange({ quantity: e.target.valueAsNumber })}
        />
      </label>
      <strong className="counter-line-total">
        {money(lineTotal(line) - rupeesToPaise(line.rowDiscount))}
      </strong>
      <button
        type="button"
        className="icon-btn counter-line-remove"
        aria-label={`Remove bill item ${index + 1}`}
        disabled={disabled}
        onClick={onRemove}
      >
        <Trash2 size={16} />
      </button>
      {!!line.serialCodes.length && (
        <details className="bill-line-serials">
          <summary>{line.serialCodes.length} scanned · View pieces</summary>
          {line.serialCodes.map((code) => (
            <button
              key={code}
              type="button"
              className="btn btn-small"
              disabled={disabled}
              onClick={() =>
                line.quantity === 1
                  ? onRemove()
                  : onChange({
                      quantity: line.quantity - 1,
                      serialCodes: line.serialCodes.filter((serial) => serial !== code),
                    })
              }
            >
              {code} <Trash2 size={12} />
            </button>
          ))}
        </details>
      )}
      <details
        className="counter-hsn"
        onInvalidCapture={(event) => {
          event.currentTarget.open = true;
        }}
      >
        <summary>{line.hsn ? `HSN: ${line.hsn}` : 'Add HSN code'}</summary>
        <label>
          HSN code (optional)
          <input
            aria-label={`Item HSN ${index + 1}`}
            inputMode="numeric"
            pattern="[0-9]{4,8}"
            maxLength={8}
            value={line.hsn}
            onChange={(e) => onChange({ hsn: e.target.value.replace(/\D/g, '') })}
            placeholder="e.g. 9503"
          />
        </label>
      </details>
    </div>
  );
}

function BillingSettingsPanel({ onActivated }: { onActivated: () => void }) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const list = useResource<{ items: BillingSettings[] }>('/admin/billing-settings');
  const [busy, setBusy] = useState(false);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    if (
      await ui.run(
        () =>
          mutate(
            '/admin/billing-settings',
            {
              legalName: String(data.get('legalName') || '').trim(),
              gstin:
                String(data.get('gstin') || '')
                  .trim()
                  .toUpperCase() || null,
              invoicePrefix: String(data.get('prefix') || '')
                .trim()
                .toUpperCase(),
              defaultTaxBps: Math.round(Number(data.get('taxPercent') || 0) * 100),
            },
            csrfToken,
          ),
        'Settings saved as a draft. Activate them to use on new bills.',
      )
    ) {
      form.reset();
      list.reload();
    }
    setBusy(false);
  }
  async function activate(settings: BillingSettings) {
    if (
      await ui.run(
        () => mutate(`/admin/billing-settings/${settings.id}/activate`, {}, csrfToken),
        'New bills now use these settings.',
      )
    ) {
      list.reload();
      onActivated();
    }
  }
  return (
    <details className="panel billing-settings">
      <summary>
        <Settings2 size={18} />
        Business & tax settings<span>Legal name · GSTIN · invoice prefix · tax rate</span>
      </summary>
      <p className="muted">
        Enter only accountant-approved values. Each issued bill keeps a copy of the settings it
        used.
      </p>
      <form onSubmit={create}>
        <div className="billing-field-grid">
          <label>
            Legal business name
            <input name="legalName" required minLength={2} maxLength={200} />
          </label>
          <label>
            GSTIN (optional)
            <input name="gstin" pattern="[0-9A-Za-z]{15}" maxLength={15} />
          </label>
          <label>
            Invoice prefix
            <input name="prefix" pattern="[A-Za-z0-9-]{2,12}" required placeholder="TK" />
          </label>
          <label>
            Tax rate (%)
            <input
              name="taxPercent"
              type="number"
              min="0"
              max="100"
              step="0.01"
              defaultValue="0"
              required
            />
          </label>
        </div>
        <button className="btn btn-primary" disabled={busy}>
          <Save size={16} /> Save settings draft
        </button>
      </form>
      <div className="cr-list">
        {list.data?.items.map((settings) => (
          <div className="cr-list-row" key={settings.id}>
            <span>
              <b>
                {settings.legalName} · {settings.invoicePrefix}
              </b>
              <small>
                {settings.gstin ? `GSTIN ${settings.gstin}` : 'No GSTIN'} · tax{' '}
                {settings.defaultTaxBps / 100}%
              </small>
            </span>
            {settings.active ? (
              <Badge status="live" label="Active" />
            ) : (
              <button
                className="btn btn-small"
                type="button"
                onClick={() => void activate(settings)}
              >
                Activate
              </button>
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

export function InvoicePage() {
  const { id } = useParams();
  const { manager, superAdmin } = useRole();
  const [editing, setEditing] = useState(false);
  const invoice = useResource<{ invoice: Invoice }>(id ? `/billing/invoices/${id}` : null);
  const pricing = useResource<{
    items: {
      name: string;
      sku: string;
      serial_code: string | null;
      purchase_price_paise: number | null;
      sticker_price_paise: number | null;
      unit_price_paise: number;
      line_discount_paise: number;
      quantity: number;
    }[];
  }>(manager && id ? `/admin/billing/invoices/${id}/prices` : null);
  if (invoice.loading) return <PageLoading label="Loading invoice…" />;
  if (invoice.error || !invoice.data)
    return (
      <ErrorPanel error={invoice.error || new Error('Invoice not found.')} retry={invoice.reload} />
    );
  const value = invoice.data.invoice;
  return (
    <div className="billing-page">
      <PageHeading title={value.invoice_number} kicker="TINY KARS / ISSUED BILL" />
      <div className="billing-actions">
        <Link
          className="btn"
          to={value.event_id ? `/admin/events/${value.event_id}?sell=1` : '/admin/billing'}
        >
          <ArrowLeft size={16} /> Next customer
        </Link>
        {value.event_id &&
          (superAdmin ||
            new Date(value.created_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) ===
              new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })) && (
            <button className="btn" onClick={() => setEditing(true)}>
              Edit event bill
            </button>
          )}
        {value.order_id && (
          <Link className="btn" to={`/admin/orders/${value.order_id}`}>
            Open order
          </Link>
        )}
        <button className="btn btn-primary" onClick={() => window.print()}>
          <Printer size={17} /> Print / Save PDF
        </button>
        <a
          className="btn"
          href={`${apiBase}/billing/invoices/${value.id}/download`}
          download={`${value.invoice_number}.html`}
        >
          <Download size={17} /> Download invoice
        </a>
      </div>
      <div className="notice">
        <ReceiptText size={18} />
        <span>
          Issued {dateTime(value.created_at)} IST
          {value.revision ? ` · Revision ${value.revision}` : ''}. Use your browser’s print dialog
          to print or save as PDF.
        </span>
      </div>
      <InvoiceDocument invoice={value} className="invoice-only bill-screen-preview" />
      {editing && (
        <EditEventBill
          invoice={value}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            invoice.reload();
            pricing.reload();
          }}
        />
      )}
      {manager && pricing.data && (
        <details className="panel">
          <summary>Private purchase, sticker and sold prices</summary>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Barcode</th>
                  <th>Purchase</th>
                  <th>Sticker</th>
                  <th>Sold before bill discount</th>
                </tr>
              </thead>
              <tbody>
                {pricing.data.items.map((row, index) => (
                  <tr key={index}>
                    <td>
                      {row.name}
                      <small>{row.sku}</small>
                    </td>
                    <td>{row.serial_code || '—'}</td>
                    <td>
                      {row.purchase_price_paise === null
                        ? 'Unknown'
                        : money(row.purchase_price_paise)}
                    </td>
                    <td>
                      {row.sticker_price_paise === null
                        ? 'Unknown'
                        : money(row.sticker_price_paise)}
                    </td>
                    <td>
                      {money(
                        row.unit_price_paise - Math.floor(row.line_discount_paise / row.quantity),
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {!!value.revisions?.length && (
        <section className="panel">
          <h2>Bill revisions</h2>
          {value.revisions.map((r) => (
            <p key={r.revision}>
              Revision {r.revision} · {r.reason} · {dateTime(r.created_at)} · Payment difference{' '}
              {money(r.settled_delta_paise)}
              {r.accounting_review ? ' · Accounting correction required' : ''}
            </p>
          ))}
        </section>
      )}
      {!!value.corrections?.length && (
        <section className="panel invoice-corrections">
          <h2>Correction history</h2>
          <p className="muted">
            The issued invoice remains unchanged. These records are append-only.
          </p>
          <div className="cr-list">
            {value.corrections.map((correction) => (
              <div className="cr-list-row" key={correction.id}>
                <span>
                  <b>{correction.correction_number}</b>
                  <small>
                    {correction.kind.replaceAll('_', ' ')} · {dateTime(correction.created_at)}
                  </small>
                  <small>{correction.reason}</small>
                </span>
                {correction.amount_paise > 0 && <b>{money(correction.amount_paise)}</b>}
              </div>
            ))}
          </div>
        </section>
      )}
      {manager && id && <InvoiceCorrectionForm invoiceId={id} onSaved={invoice.reload} />}
    </div>
  );
}

function InvoiceCorrectionForm({ invoiceId, onSaved }: { invoiceId: string; onSaved: () => void }) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    const saved = await ui.run(
      () =>
        mutate(
          `/admin/billing/invoices/${invoiceId}/corrections`,
          {
            kind: String(data.get('kind')),
            reason: String(data.get('reason') || '').trim(),
            amountPaise: rupeesToPaise(String(data.get('amount') || '0')),
            idempotencyKey: newKey(),
          },
          csrfToken,
        ),
      'Correction recorded without changing the issued invoice.',
    );
    if (saved) {
      form.reset();
      onSaved();
    }
    setBusy(false);
  }
  return (
    <details className="panel billing-settings">
      <summary>
        <Settings2 size={18} /> Record an invoice correction
      </summary>
      <p className="muted">
        This adds an audited note or credit/void notice. It never overwrites the issued invoice.
      </p>
      <form onSubmit={submit}>
        <div className="billing-field-grid">
          <label>
            Correction type
            <select name="kind" required defaultValue="note">
              <option value="note">Correction note</option>
              <option value="credit_note">Credit-note record</option>
              <option value="void_notice">Void notice</option>
            </select>
          </label>
          <label>
            Amount (₹, if applicable)
            <input name="amount" type="number" min="0" step="0.01" defaultValue="0" />
          </label>
        </div>
        <label>
          Reason
          <textarea name="reason" required minLength={3} maxLength={1000} />
        </label>
        <button className="btn btn-primary" disabled={busy}>
          <Save size={16} /> {busy ? 'Recording…' : 'Record correction'}
        </button>
      </form>
    </details>
  );
}
