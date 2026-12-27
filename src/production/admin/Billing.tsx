import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Download,
  Minus,
  Plus,
  Printer,
  ReceiptText,
  Save,
  ScanBarcode,
  Settings2,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { dateTime, money, mutate, request, apiBase, type Invoice } from '../api';
import { InvoiceDocument } from '../InvoiceDocument';
import { Badge, Empty, ErrorPanel, PageLoading, Photo, useUI } from '../ui';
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
type PosProduct = {
  id: string;
  code: string;
  sku: string;
  name: string;
  pricePaise: number;
  available: number;
  serialTracking: boolean;
  image: string | null;
  onSale: boolean;
};
type ScanResult = {
  code: string;
  match: 'product' | 'unit';
  product: PosProduct;
  unit: {
    id: string;
    code: string;
    state: 'available' | 'reserved' | 'sold' | 'quarantine';
    soldOn: string | null;
  } | null;
};
type Line = {
  key: string;
  product: PosProduct | null;
  custom: boolean;
  name: string;
  price: string;
  quantity: number;
  hsn: string;
  /** The exact units scanned for a numbered (serial-tracked) model. */
  unitCodes: string[];
};
type BillingProduct = {
  id: string;
  sku: string;
  code: string;
  barcode: string;
  image: string | null;
  name: string;
  brand: string;
  series: string;
  pricePaise: number;
  available: number;
  serialTracking: boolean;
};
const customLine = (): Line => ({
  key: newKey(),
  product: null,
  custom: true,
  name: '',
  price: '',
  quantity: 1,
  hsn: '',
  unitCodes: [],
});
const payments = [
  ['cash', 'Cash'],
  ['upi', 'UPI'],
  ['card', 'Card'],
  ['bank_transfer', 'Bank transfer'],
] as const;

const soundKey = 'tinykars-scan-sound';
let audio: AudioContext | null = null;
/** A short high beep for a good scan, a low buzz for a problem. Never the only signal. */
function beep(ok: boolean) {
  if (localStorage.getItem(soundKey) === 'off') return;
  try {
    audio ??= new AudioContext();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.type = ok ? 'sine' : 'square';
    oscillator.frequency.value = ok ? 1046 : 196;
    gain.gain.value = 0.06;
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start();
    oscillator.stop(audio.currentTime + (ok ? 0.08 : 0.28));
  } catch {
    // Sound is optional; the banner and row highlight carry the same message.
  }
}
const fromSearch = (item: BillingProduct): PosProduct => ({
  id: item.id,
  code: item.code,
  sku: item.sku,
  name: item.name,
  pricePaise: item.pricePaise,
  available: item.available,
  serialTracking: item.serialTracking,
  image: item.image,
  onSale: true,
});

export function BillingPage() {
  const ui = useUI();
  const navigate = useNavigate();
  const { csrfToken, manager, superAdmin } = useRole();
  const invoices = useResource<{ items: InvoiceSummary[] }>('/billing/invoices');
  const eligible = useResource<{ items: EligibleOrder[] }>(
    manager ? '/billing/eligible-orders' : null,
  );
  const active = useResource<{ settings: BillingSettings | null }>('/billing/settings/active');
  const [customer, setCustomer] = useState({ name: '', phone: '', email: '', address: '' });
  const [moreCustomer, setMoreCustomer] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  // Scans arrive faster than React re-renders, so each one reads the latest bill from here.
  const linesRef = useRef<Line[]>([]);
  const [payment, setPayment] = useState('cash');
  const [shipping, setShipping] = useState('0');
  const [discount, setDiscount] = useState('0');
  const [note, setNote] = useState('Thank you for collecting with Tiny Kars!');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [scan, setScan] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [flash, setFlash] = useState('');
  const [results, setResults] = useState<BillingProduct[]>([]);
  const [searching, setSearching] = useState(false);
  const [sound, setSound] = useState(() => localStorage.getItem(soundKey) !== 'off');
  const scanRef = useRef<HTMLInputElement>(null);
  const customerRef = useRef<HTMLInputElement>(null);
  const savedRef = useRef<HTMLSelectElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const searchTicket = useRef(0);
  // Kept for the whole bill so a double submit cannot issue two invoices.
  const [billKey, setBillKey] = useState(newKey);

  const commit = (next: Line[]) => {
    linesRef.current = next;
    setLines(next);
  };
  const focusScan = () => window.setTimeout(() => scanRef.current?.focus(), 0);

  useEffect(() => {
    focusScan();
    const keys = (event: KeyboardEvent) => {
      const actions: Record<string, () => void> = {
        F2: () => scanRef.current?.focus(),
        F4: () => customerRef.current?.focus(),
        F9: () => savedRef.current?.focus(),
        F12: () => formRef.current?.requestSubmit(),
      };
      const action = actions[event.key];
      if (!action) return;
      event.preventDefault();
      action();
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, []);

  // Typing a name shows matching models; a scanner's instant code + Enter is handled in submitScan.
  useEffect(() => {
    const term = scan.trim();
    if (term.length < 2) {
      searchTicket.current += 1;
      setResults([]);
      setSearching(false);
      return;
    }
    const timer = window.setTimeout(() => {
      const ticket = ++searchTicket.current;
      setSearching(true);
      void request<{ items: BillingProduct[] }>(
        `/billing/products?q=${encodeURIComponent(term)}`,
      ).then(
        (result) => {
          if (ticket !== searchTicket.current) return;
          setResults(result.items);
          setSearching(false);
        },
        () => {
          if (ticket !== searchTicket.current) return;
          setResults([]);
          setSearching(false);
        },
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [scan]);

  function reset() {
    setCustomer({ name: '', phone: '', email: '', address: '' });
    setMoreCustomer(false);
    commit([]);
    setPayment('cash');
    setShipping('0');
    setDiscount('0');
    setError('');
    setFeedback(null);
    setScan('');
    setBillKey(newKey());
    focusScan();
  }

  function say(ok: boolean, text: string, key = '') {
    beep(ok);
    setFeedback({ ok, text });
    if (key) {
      setFlash('');
      window.requestAnimationFrame(() => setFlash(key));
    }
  }

  function add(result: ScanResult) {
    const product = result.product;
    if (!product.onSale) return say(false, `${product.name} is not on sale (draft or archived).`);
    const current = linesRef.current;
    const existing = current.find((line) => !line.custom && line.product?.id === product.id);
    if (result.unit) {
      const unit = result.unit;
      if (unit.state === 'sold')
        return say(
          false,
          `Unit ${unit.code} of ${product.name} is already sold${unit.soldOn ? ` (${unit.soldOn})` : ''}.`,
        );
      if (unit.state === 'reserved')
        return say(false, `Unit ${unit.code} is held in a customer's online checkout.`);
      if (unit.state !== 'available')
        return say(false, `Unit ${unit.code} is set aside and cannot be sold.`);
      if (existing && !existing.unitCodes.length)
        return say(
          false,
          `${product.name} is on the bill without unit labels. Remove it, then scan each unit label.`,
        );
      if (existing?.unitCodes.includes(unit.code))
        return say(false, `Unit ${unit.code} is already on this bill.`);
      if (existing) {
        const unitCodes = [...existing.unitCodes, unit.code];
        commit(
          current.map((line) =>
            line.key === existing.key
              ? { ...line, product, unitCodes, quantity: unitCodes.length }
              : line,
          ),
        );
        return say(
          true,
          `${product.name}: unit ${unit.code} added (${unitCodes.length}).`,
          existing.key,
        );
      }
      const line: Line = {
        key: newKey(),
        product,
        custom: false,
        name: '',
        price: '',
        quantity: 1,
        hsn: '',
        unitCodes: [unit.code],
      };
      commit([...current, line]);
      return say(true, `${product.name}: unit ${unit.code} added.`, line.key);
    }
    if (existing?.unitCodes.length)
      return say(false, `${product.name} is numbered: scan the unit label on each one.`);
    const quantity = (existing?.quantity ?? 0) + 1;
    if (quantity > product.available)
      return say(
        false,
        product.available
          ? `Only ${product.available} × ${product.name} in stock.`
          : `${product.name} is sold out.`,
      );
    if (existing) {
      commit(
        current.map((line) => (line.key === existing.key ? { ...line, product, quantity } : line)),
      );
      return say(true, `${product.name} × ${quantity}`, existing.key);
    }
    const line: Line = {
      key: newKey(),
      product,
      custom: false,
      name: '',
      price: '',
      quantity: 1,
      hsn: '',
      unitCodes: [],
    };
    commit([...current, line]);
    say(true, `${product.name} added.`, line.key);
  }

  async function submitScan() {
    const code = scan.trim();
    if (!code) return;
    setScan('');
    setResults([]);
    searchTicket.current += 1;
    try {
      const scanned = await request<({ found: true } & ScanResult) | { found: false }>(
        `/codes/${encodeURIComponent(code)}`,
      );
      if (scanned.found) return add(scanned);
      // Not a code: treat it as a name typed at the counter.
      const found = await request<{ items: BillingProduct[] }>(
        `/billing/products?q=${encodeURIComponent(code)}`,
      );
      if (found.items.length === 1)
        return add({ code, match: 'product', product: fromSearch(found.items[0]), unit: null });
      if (found.items.length) {
        setScan(code);
        setResults(found.items);
        return say(false, `Several models match “${code}”. Choose one below.`);
      }
      say(false, `No product or unit has the code “${code}”.`);
    } catch {
      say(false, `“${code}” was not checked: connection problem. Scan again.`);
    } finally {
      focusScan();
    }
  }

  const update = (key: string, value: Partial<Line>) =>
    commit(linesRef.current.map((line) => (line.key === key ? { ...line, ...value } : line)));
  const remove = (key: string) => {
    commit(linesRef.current.filter((line) => line.key !== key));
    focusScan();
  };

  const taxBps = active.data?.settings?.defaultTaxBps ?? null;
  const totals = useMemo(() => {
    const subtotal = lines.reduce((sum, line) => {
      const unit = line.custom ? rupeesToPaise(line.price) : line.product?.pricePaise || 0;
      return sum + unit * (Number.isFinite(line.quantity) ? line.quantity : 0);
    }, 0);
    const discountPaise = manager ? Math.min(rupeesToPaise(discount), subtotal) : 0;
    const shippingPaise = rupeesToPaise(shipping);
    const tax = taxBps === null ? 0 : Math.floor(((subtotal - discountPaise) * taxBps) / 10000);
    return {
      items: lines.reduce((sum, line) => sum + (line.quantity || 0), 0),
      subtotal,
      discountPaise,
      shippingPaise,
      tax,
      total: subtotal - discountPaise + shippingPaise + tax,
    };
  }, [lines, discount, shipping, taxBps, manager]);

  async function generate(event: FormEvent) {
    event.preventDefault();
    setError('');
    const current = linesRef.current;
    if (!current.length) {
      setError('Scan or add at least one collectible.');
      return focusScan();
    }
    if (current.some((line) => line.custom && (!line.name.trim() || line.price === ''))) {
      setError('Give each custom item a name and a price.');
      return;
    }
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
          note: note.trim(),
          shippingPaise: totals.shippingPaise,
          ...(manager && totals.discountPaise ? { discountPaise: totals.discountPaise } : {}),
          items: current.map((line) =>
            line.custom
              ? {
                  name: line.name.trim(),
                  unitPricePaise: rupeesToPaise(line.price),
                  quantity: line.quantity,
                  ...(line.hsn ? { hsn: line.hsn } : {}),
                }
              : {
                  productId: line.product!.id,
                  quantity: line.quantity,
                  ...(line.unitCodes.length ? { unitCodes: line.unitCodes } : {}),
                  ...(line.hsn ? { hsn: line.hsn } : {}),
                },
          ),
          idempotencyKey: billKey,
        },
        csrfToken,
      );
      ui.toast('Bill generated. Stock updated.');
      setBillKey(newKey());
      navigate(`/admin/billing/invoices/${result.invoice.id}`);
    } catch (reason) {
      setError((reason as Error).message);
      beep(false);
    } finally {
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
      <PageHeading title="BILLS, MADE SIMPLE.">
        <span className={`billing-tax-state ${taxBps ? 'enabled' : ''}`}>
          {active.data?.settings === null
            ? 'Billing not set up yet'
            : taxBps === null
              ? 'Tax added at the active rate'
              : taxBps
                ? `Tax ${taxBps / 100}% · ${active.data!.settings!.invoicePrefix}`
                : `No tax charged · ${active.data!.settings!.invoicePrefix}`}
        </span>
      </PageHeading>
      <div className="billing-page">
        <div className="billing-actions">
          <button className="btn" type="button" onClick={reset}>
            <Plus size={16} /> New bill
          </button>
          <label>
            Saved bills <kbd>F9</kbd>
            <select
              ref={savedRef}
              aria-label="Saved bills"
              value=""
              onChange={(event) =>
                event.target.value && navigate(`/admin/billing/invoices/${event.target.value}`)
              }
            >
              <option value="">Open an issued bill…</option>
              {invoices.data?.items.map((invoice) => (
                <option key={invoice.id} value={invoice.id}>
                  {invoice.invoice_number} · {invoice.customer_name} · {money(invoice.total_paise)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <form ref={formRef} onSubmit={generate}>
          <div className="billing-workspace">
            <section className="panel pos-main">
              <div className="pos-scan">
                <label htmlFor="pos-scan-input">
                  Scan or search <kbd>F2</kbd>
                </label>
                <span className="search-input">
                  <ScanBarcode size={18} />
                  <input
                    id="pos-scan-input"
                    ref={scanRef}
                    autoComplete="off"
                    placeholder="Scan a label, or type a code or model name"
                    value={scan}
                    aria-describedby="pos-feedback"
                    onChange={(event) => setScan(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void submitScan();
                      }
                      if (event.key === 'Escape') setScan('');
                    }}
                  />
                </span>
                {scan.trim().length >= 2 && (results.length > 0 || searching) && (
                  <div className="cr-picker-results" role="listbox" aria-label="Matching models">
                    {results.map((item) => (
                      <button
                        type="button"
                        role="option"
                        aria-selected="false"
                        key={item.id}
                        disabled={item.available < 1}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          setScan('');
                          setResults([]);
                          add({
                            code: item.code,
                            match: 'product',
                            product: fromSearch(item),
                            unit: null,
                          });
                          focusScan();
                        }}
                      >
                        <span>
                          <b>{item.name}</b>
                          <small>
                            {item.code} · {item.sku} ·{' '}
                            {item.available < 1 ? 'Sold out' : `${item.available} in stock`}
                          </small>
                        </span>
                        <strong>{money(item.pricePaise)}</strong>
                      </button>
                    ))}
                    {searching && !results.length && <p className="muted">Searching…</p>}
                  </div>
                )}
                <p
                  id="pos-feedback"
                  className={`pos-feedback ${feedback ? (feedback.ok ? 'ok' : 'bad') : ''}`}
                  role={feedback && !feedback.ok ? 'alert' : 'status'}
                >
                  {feedback?.text ?? 'Ready to scan.'}
                </p>
              </div>
              {lines.length ? (
                <div className="table-wrap">
                  <table className="pos-lines">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Item</th>
                        <th>Qty</th>
                        <th>Rate</th>
                        <th>Amount</th>
                        <th>HSN</th>
                        <th>
                          <span className="sr-only">Remove</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {lines.map((line, index) => {
                        const label = line.custom
                          ? line.name || `custom item ${index + 1}`
                          : line.product!.name;
                        const rate = line.custom
                          ? rupeesToPaise(line.price)
                          : line.product!.pricePaise;
                        return (
                          <tr key={line.key} className={flash === line.key ? 'pos-flash' : ''}>
                            <td>{index + 1}</td>
                            <td className="pos-item">
                              {line.custom ? (
                                <input
                                  aria-label={`Item name ${index + 1}`}
                                  required
                                  minLength={2}
                                  maxLength={200}
                                  placeholder="Custom item name"
                                  value={line.name}
                                  onChange={(event) =>
                                    update(line.key, { name: event.target.value })
                                  }
                                />
                              ) : (
                                <>
                                  <Photo url={line.product!.image ?? undefined} alt="" />
                                  <span>
                                    <b>{line.product!.name}</b>
                                    <small>
                                      {line.product!.code} · {line.product!.sku}
                                    </small>
                                    {line.unitCodes.length > 0 && (
                                      <span className="pos-units">
                                        {line.unitCodes.map((code) => (
                                          <button
                                            type="button"
                                            key={code}
                                            aria-label={`Remove unit ${code}`}
                                            onClick={() => {
                                              const unitCodes = line.unitCodes.filter(
                                                (c) => c !== code,
                                              );
                                              if (!unitCodes.length) return remove(line.key);
                                              update(line.key, {
                                                unitCodes,
                                                quantity: unitCodes.length,
                                              });
                                            }}
                                          >
                                            {code} <X size={12} />
                                          </button>
                                        ))}
                                      </span>
                                    )}
                                  </span>
                                </>
                              )}
                            </td>
                            <td>
                              {line.unitCodes.length ? (
                                <b>{line.quantity}</b>
                              ) : (
                                <span className="pos-qty">
                                  <button
                                    type="button"
                                    aria-label={`One fewer ${label}`}
                                    disabled={line.quantity <= 1}
                                    onClick={() =>
                                      update(line.key, { quantity: line.quantity - 1 })
                                    }
                                  >
                                    <Minus size={14} />
                                  </button>
                                  <input
                                    type="number"
                                    min={1}
                                    max={line.custom ? 100 : Math.max(1, line.product!.available)}
                                    aria-label={`Quantity of ${label}`}
                                    value={line.quantity}
                                    onChange={(event) =>
                                      update(line.key, { quantity: Number(event.target.value) })
                                    }
                                  />
                                  <button
                                    type="button"
                                    aria-label={`One more ${label}`}
                                    disabled={
                                      !line.custom && line.quantity >= line.product!.available
                                    }
                                    onClick={() =>
                                      update(line.key, { quantity: line.quantity + 1 })
                                    }
                                  >
                                    <Plus size={14} />
                                  </button>
                                </span>
                              )}
                            </td>
                            <td>
                              {line.custom ? (
                                <input
                                  aria-label={`Item price ${index + 1}`}
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  required
                                  className="pos-price"
                                  value={line.price}
                                  onChange={(event) =>
                                    update(line.key, { price: event.target.value })
                                  }
                                />
                              ) : (
                                money(rate)
                              )}
                            </td>
                            <td>
                              <b>{money(rate * (line.quantity || 0))}</b>
                            </td>
                            <td>
                              <input
                                className="pos-hsn"
                                aria-label={`HSN code for ${label}`}
                                inputMode="numeric"
                                pattern="[0-9]{4,8}"
                                placeholder="—"
                                value={line.hsn}
                                onChange={(event) => update(line.key, { hsn: event.target.value })}
                              />
                            </td>
                            <td>
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Remove ${label}`}
                                onClick={() => remove(line.key)}
                              >
                                <Trash2 size={16} />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="pos-empty">
                  <ScanBarcode size={28} />
                  <p>
                    Scan a label to start the bill. Scanning the same model again adds one more.
                  </p>
                </div>
              )}
              {manager && (
                <button
                  className="btn btn-small"
                  type="button"
                  onClick={() => commit([...linesRef.current, customLine()])}
                >
                  <Plus size={14} /> Add custom item
                </button>
              )}
              <div className="pos-details">
                <div className="billing-field-grid">
                  <label>
                    Customer name <kbd>F4</kbd>
                    <input
                      ref={customerRef}
                      maxLength={200}
                      value={customer.name}
                      onChange={(e) => setCustomer({ ...customer, name: e.target.value })}
                      placeholder="Walk-in customer"
                    />
                  </label>
                  <label>
                    Customer phone
                    <input
                      type="tel"
                      inputMode="tel"
                      maxLength={30}
                      value={customer.phone}
                      onChange={(e) => setCustomer({ ...customer, phone: e.target.value })}
                      placeholder="Optional"
                    />
                  </label>
                </div>
                <button
                  type="button"
                  className="link-button"
                  aria-expanded={moreCustomer}
                  onClick={() => setMoreCustomer(!moreCustomer)}
                >
                  {moreCustomer ? 'Hide email and address' : 'Add email or delivery address'}
                </button>
                {moreCustomer && (
                  <div className="billing-field-grid">
                    <label>
                      Customer email
                      <input
                        type="email"
                        maxLength={320}
                        value={customer.email}
                        onChange={(e) => setCustomer({ ...customer, email: e.target.value })}
                      />
                    </label>
                    <label>
                      Customer address
                      <textarea
                        maxLength={500}
                        value={customer.address}
                        onChange={(e) => setCustomer({ ...customer, address: e.target.value })}
                        placeholder="Delivery or billing address"
                      />
                    </label>
                  </div>
                )}
                <div className="billing-field-grid">
                  <label>
                    Payment received by
                    <select value={payment} onChange={(e) => setPayment(e.target.value)}>
                      {payments.map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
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
                  <label>
                    Bill note
                    <input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
                  </label>
                </div>
              </div>
            </section>
            <aside className="summary-card billing-summary">
              <span className="eyebrow red">BILL SUMMARY</span>
              <div className="totals">
                <p>
                  <span>Items</span>
                  <b>{totals.items}</b>
                </p>
                <p>
                  <span>Subtotal</span>
                  <b>{money(totals.subtotal)}</b>
                </p>
                {manager && (
                  <p>
                    <span>Discount</span>
                    <b>{totals.discountPaise ? `−${money(totals.discountPaise)}` : money(0)}</b>
                  </p>
                )}
                <p>
                  <span>Shipping</span>
                  <b>{totals.shippingPaise ? money(totals.shippingPaise) : 'FREE'}</b>
                </p>
                <p>
                  <span>{taxBps ? `Tax (${taxBps / 100}%)` : 'Tax'}</span>
                  <b>
                    {taxBps === null
                      ? 'At active rate'
                      : taxBps
                        ? money(totals.tax)
                        : 'Not charged'}
                  </b>
                </p>
                <p className="total">
                  <strong>Total</strong>
                  <strong>{money(totals.total)}</strong>
                </p>
              </div>
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              <button className="btn btn-primary full" disabled={busy}>
                <ReceiptText size={18} /> {busy ? 'Issuing…' : 'Generate bill'} <kbd>F12</kbd>
              </button>
              <p className="muted">
                Prices and stock are checked again when the bill is issued. Catalogue items reduce
                website stock straight away.
              </p>
              <button
                type="button"
                className="link-button"
                aria-pressed={sound}
                onClick={() => {
                  localStorage.setItem(soundKey, sound ? 'off' : 'on');
                  setSound(!sound);
                }}
              >
                {sound ? <Volume2 size={14} /> : <VolumeX size={14} />} Scan sound{' '}
                {sound ? 'on' : 'off'}
              </button>
            </aside>
          </div>
        </form>
        {manager && (
          <div className="panel">
            <h2>INVOICE A PAID ONLINE ORDER</h2>
            {eligible.data?.items.length ? (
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
          <h2>ISSUED BILLS</h2>
          {invoices.data?.items.length ? (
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
                          label={invoice.channel === 'online' ? 'Online' : 'Counter'}
                        />
                      </td>
                      <td>{money(invoice.total_paise)}</td>
                      <td>{dateTime(invoice.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="No bills issued yet" />
          )}
        </div>
        {superAdmin && <BillingSettingsPanel onActivated={active.reload} />}
      </div>
    </>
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
  const { manager } = useRole();
  const invoice = useResource<{ invoice: Invoice }>(id ? `/billing/invoices/${id}` : null);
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
        <Link className="btn" to="/admin/billing">
          <ArrowLeft size={16} /> Billing desk
        </Link>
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
          Issued {dateTime(value.created_at)} IST. Issued bills cannot be changed. Use your
          browser’s print dialog to print or save as PDF.
        </span>
      </div>
      <InvoiceDocument invoice={value} className="invoice-only bill-screen-preview" />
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
