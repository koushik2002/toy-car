import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Eye, Plus, Printer, ReceiptText, ScanBarcode, Trash2, X } from 'lucide-react';
import { dateTime, money, mutate, request, type Invoice } from '../api';
import { Badge, Empty, Modal, Photo, useUI } from '../ui';
import { InvoiceDocument } from '../InvoiceDocument';
import { useResource } from '../useResource';
import { newKey, PageHeading, rupeesToPaise, useRole } from './shared';

type Scan = {
  found: true;
  code: string;
  match: 'product' | 'unit';
  product: {
    id: string;
    code: string;
    sku: string;
    name: string;
    brand: string;
    scale: string;
    pricePaise: number;
    available: number;
    onSale: boolean;
    serialTracking: boolean;
    image: string | null;
    eventQuantity?: number;
  };
  unit: {
    code: string;
    state: 'available' | 'reserved' | 'sold' | 'quarantine';
    soldOn: string | null;
    eventId: string | null;
    eventName: string | null;
    stickerPricePaise: number | null;
    piecesTotal: number;
    piecesLeft: number;
  } | null;
};
/** One row of the bill. A piece (or a whole set) is one SKU; a set row can sell single cars. */
type Row = {
  key: string;
  kind: 'piece' | 'cars' | 'model' | 'custom';
  productId: string | null;
  code: string;
  name: string;
  image: string | null;
  quantity: number;
  /** Rupees as typed: fixed for a piece, typed for single cars and custom items. */
  price: string;
  discount: string;
  piecesLeft: number;
  piecesTotal: number;
  /** The piece's own label price, to switch a set back from single cars to the whole set. */
  stickerPaise: number;
};
type InvoiceSummary = {
  id: string;
  invoice_number: string;
  channel: 'online' | 'offline';
  customer_name: string;
  total_paise: number;
  created_at: string;
  replaces_invoice_id: string | null;
  cancelled: boolean;
  replaced: boolean;
};
type Settings = {
  printOptions?: Invoice['settings_snapshot']['printOptions'];
  invoicePrefix: string;
  defaultTaxBps: number;
  legalName?: string;
  gstin?: string | null;
} | null;
const methods = [
  ['cash', 'Cash'],
  ['upi', 'UPI'],
  ['card', 'Card'],
] as const;
type Method = (typeof methods)[number][0];
const rupees = (paise: number) => (paise / 100).toFixed(2);

function beep(ok: boolean) {
  try {
    const context = new AudioContext();
    const tone = context.createOscillator();
    tone.frequency.value = ok ? 880 : 220;
    tone.connect(context.destination);
    tone.start();
    tone.stop(context.currentTime + (ok ? 0.08 : 0.25));
  } catch {
    // Sound is a nicety; scanning works without it.
  }
}

/** The billing desk: scan each label, take the payment, submit. Laid out like the shop's sheet. */
export function BillingDesk({
  settingsPanel,
}: {
  settingsPanel?: (refresh: () => void, preview: Invoice) => React.ReactNode;
}) {
  const ui = useUI();
  const navigate = useNavigate();
  const { csrfToken, manager } = useRole();
  const active = useResource<{ settings: Settings }>('/billing/settings/active');
  const invoices = useResource<{ items: InvoiceSummary[] }>('/billing/invoices');
  const eligible = useResource<{
    items: { id: string; total_paise: number; created_at: string; customer_name: string }[];
  }>(manager ? '/billing/eligible-orders' : null);
  const events = useResource<{ items: { id: string; name: string; status: string }[] }>('/events');
  const liveEvents = (events.data?.items ?? []).filter((item) => item.status === 'live');
  // An event desk sells the stall's stock; the choice is remembered on this laptop.
  const [sellFrom, setSellFrom] = useState(() => localStorage.getItem('tinykars-sell-from') ?? '');
  const eventName = liveEvents.find((item) => item.id === sellFrom)?.name ?? '';
  useEffect(() => {
    if (events.data && sellFrom && !eventName) setSellFrom('');
    localStorage.setItem('tinykars-sell-from', sellFrom);
  }, [events.data, sellFrom, eventName]);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const rowsRef = useRef<Row[]>([]);
  const commit = (next: Row[]) => {
    rowsRef.current = next;
    setRows(next);
  };
  const [preview, setPreview] = useState<Scan | null>(null);
  const [scan, setScan] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [coupon, setCoupon] = useState('');
  const [couponPreview, setCouponPreview] = useState<{
    code: string;
    discountPaise: number;
  } | null>(null);
  const [paid, setPaid] = useState<Record<Method, string>>({ cash: '', upi: '', card: '' });
  // One tap pays the whole bill by Cash, UPI or Card; Split shows an amount for each.
  const [payMode, setPayMode] = useState<Method | 'split'>('cash');
  // The desk is for billing; past bills and website-order invoices have their own tab.
  const [view, setView] = useState<'bill' | 'bills' | 'settings'>('bill');
  const [settingsOpened, setSettingsOpened] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [billKey, setBillKey] = useState(newKey);
  const scanRef = useRef<HTMLInputElement>(null);

  // Editing an issued bill: the original is cancelled and replaced when the new bill is made.
  const [params, setParams] = useSearchParams();
  const editId = params.get('edit');
  const [editing, setEditing] = useState<{ id: string; number: string } | null>(null);
  const [editReason, setEditReason] = useState('');

  const taxBps = active.data?.settings?.defaultTaxBps ?? 0;
  const totals = useMemo(() => {
    const gross = rows.reduce(
      (sum, row) => sum + rupeesToPaise(row.price || '0') * row.quantity,
      0,
    );
    const rowDiscount = rows.reduce((sum, row) => sum + rupeesToPaise(row.discount || '0'), 0);
    const couponDiscount = couponPreview?.discountPaise ?? 0;
    const discount = rowDiscount + couponDiscount;
    const tax = Math.floor(((gross - discount) * taxBps) / 10000);
    return { gross, rowDiscount, couponDiscount, discount, tax, total: gross - discount + tax };
  }, [rows, couponPreview, taxBps]);
  const paidTotal =
    payMode === 'split'
      ? methods.reduce((sum, [method]) => sum + rupeesToPaise(paid[method] || '0'), 0)
      : totals.total;
  const balance = totals.total - paidTotal;
  // The coupon is priced again whenever the bill changes, so the total shown is the one charged.
  useEffect(() => setCouponPreview(null), [totals.gross, totals.rowDiscount]);

  function say(ok: boolean, text: string) {
    setFeedback({ ok, text });
    beep(ok);
  }
  function reset() {
    commit([]);
    setName('');
    setPhone('');
    setCoupon('');
    setCouponPreview(null);
    setPaid({ cash: '', upi: '', card: '' });
    setPayMode('cash');
    setPreview(null);
    setFeedback(null);
    setError('');
    setEditing(null);
    setEditReason('');
    setBillKey(newKey());
    if (params.get('edit')) setParams({}, { replace: true });
    scanRef.current?.focus();
  }

  function addScan(found: Scan, editingNumber?: string) {
    const { product, unit } = found;
    setPreview(found);
    if (unit) {
      if (rowsRef.current.some((row) => row.code === unit.code))
        return say(false, `${unit.code} is already on this bill.`);
      const sameDesk = (unit.eventId ?? '') === (editing ? (unit.eventId ?? '') : sellFrom);
      const soldHere = editingNumber && unit.soldOn === editingNumber;
      if (unit.state !== 'available' && !soldHere)
        return say(
          false,
          unit.state === 'sold'
            ? `${unit.code} was already sold${unit.soldOn ? ` on ${unit.soldOn}` : ''}.`
            : `${unit.code} is not in stock (${unit.state === 'reserved' ? 'ordered online' : 'removed'}).`,
        );
      if (!sameDesk && !soldHere)
        return say(
          false,
          unit.eventId
            ? `${unit.code} is at ${unit.eventName}. Sell it from that event's desk.`
            : `${unit.code} is in the store, not at ${eventName}.`,
        );
      // A set that already sold some cars can only sell its remaining cars one by one.
      const cars = unit.piecesTotal > 1 && unit.piecesLeft < unit.piecesTotal;
      commit([
        ...rowsRef.current,
        {
          key: newKey(),
          kind: cars ? 'cars' : 'piece',
          productId: product.id,
          code: unit.code,
          name: product.name,
          image: product.image,
          quantity: 1,
          price: cars ? '' : rupees(unit.stickerPricePaise ?? product.pricePaise),
          discount: '',
          piecesLeft: unit.piecesLeft,
          piecesTotal: unit.piecesTotal,
          stickerPaise: unit.stickerPricePaise ?? product.pricePaise,
        },
      ]);
      return say(
        true,
        cars
          ? `Set ${unit.code}: ${unit.piecesLeft} cars left. Type the price of one car.`
          : `${product.name} added.`,
      );
    }
    if (product.serialTracking)
      return say(false, `Scan the piece's own label (its 7-digit SKU), not the model code.`);
    // An older model counted only by quantity: one row, more of it adds to the quantity.
    const existing = rowsRef.current.find(
      (row) => row.kind === 'model' && row.productId === product.id,
    );
    if (existing)
      commit(
        rowsRef.current.map((row) =>
          row.key === existing.key ? { ...row, quantity: row.quantity + 1 } : row,
        ),
      );
    else
      commit([
        ...rowsRef.current,
        {
          key: newKey(),
          kind: 'model',
          productId: product.id,
          code: product.code,
          name: product.name,
          image: product.image,
          quantity: 1,
          price: rupees(product.pricePaise),
          discount: '',
          piecesLeft: 1,
          piecesTotal: 1,
          stickerPaise: product.pricePaise,
        },
      ]);
    say(true, `${product.name} added.`);
  }

  async function submitScan() {
    const code = scan.trim();
    if (!code) return;
    setScan('');
    try {
      const found = await request<Scan | { found: false }>(
        `/codes/${encodeURIComponent(code)}${sellFrom ? `?event=${sellFrom}` : ''}`,
      );
      if (!found.found) return say(false, `No piece has the SKU “${code}”.`);
      addScan(found, editing?.number);
    } catch {
      say(false, `“${code}” was not checked: connection problem. Scan it again.`);
    } finally {
      scanRef.current?.focus();
    }
  }

  // Loads a bill being edited back into the desk, row by row.
  useEffect(() => {
    if (!editId || editing?.id === editId) return;
    void (async () => {
      try {
        const view = await request<{
          invoice: Invoice;
          canEdit: boolean;
          editBlockedReason: string | null;
        }>(`/billing/invoices/${editId}`);
        if (!view.canEdit) {
          setParams({}, { replace: true });
          return say(false, view.editBlockedReason ?? 'This bill cannot be edited.');
        }
        const original = view.invoice;
        const restored: Row[] = [];
        for (const item of original.items) {
          const discount = item.discount_paise ? rupees(item.discount_paise) : '';
          if (!item.product_id) {
            restored.push({
              key: newKey(),
              kind: 'custom',
              productId: null,
              code: '',
              name: item.name,
              image: null,
              quantity: item.quantity,
              price: rupees(item.unit_price_paise),
              discount,
              piecesLeft: 1,
              piecesTotal: 1,
              stickerPaise: item.unit_price_paise,
            });
            continue;
          }
          const code =
            item.set_pieces || /^\d{7}$/.test(item.sku)
              ? item.sku
              : (item.serial_codes?.[0] ?? item.sku);
          const found = await request<Scan | { found: false }>(
            `/codes/${encodeURIComponent(code)}${original.event_id ? `?event=${original.event_id}` : ''}`,
          );
          if (!found.found) continue;
          const unit = found.unit;
          restored.push({
            key: newKey(),
            kind: item.set_pieces ? 'cars' : unit ? 'piece' : 'model',
            productId: found.product.id,
            code: unit?.code ?? found.product.code,
            name: found.product.name,
            image: found.product.image,
            quantity: item.quantity,
            price: rupees(item.unit_price_paise),
            discount,
            // The cars on this bill go back into the set when it is replaced.
            piecesLeft: (unit?.piecesLeft ?? 1) + (item.set_pieces ?? 0),
            piecesTotal: unit?.piecesTotal ?? 1,
            stickerPaise: unit?.stickerPricePaise ?? found.product.pricePaise,
          });
        }
        commit(restored);
        setName(original.customer_name);
        setPhone(original.customer_phone);
        setCoupon(original.coupon_code ?? '');
        const tenders = original.payments ?? [];
        setPayMode(
          tenders.length > 1
            ? 'split'
            : ((['cash', 'upi', 'card'] as const).find((m) => m === tenders[0]?.method) ?? 'cash'),
        );
        setPaid({
          cash: rupees(
            tenders.filter((t) => t.method === 'cash').reduce((s, t) => s + t.amount_paise, 0),
          ),
          upi: rupees(
            tenders.filter((t) => t.method === 'upi').reduce((s, t) => s + t.amount_paise, 0),
          ),
          card: rupees(
            tenders.filter((t) => t.method === 'card').reduce((s, t) => s + t.amount_paise, 0),
          ),
        });
        setEditing({ id: original.id, number: original.invoice_number });
        say(true, `Editing ${original.invoice_number}. Change the rows, give a reason and submit.`);
      } catch (reason) {
        say(false, (reason as Error).message);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId]);

  async function applyCoupon() {
    if (!coupon.trim()) return setCouponPreview(null);
    try {
      const priced = await request<{ code: string; discountPaise: number }>(
        `/billing/coupons/${encodeURIComponent(coupon.trim())}?amountPaise=${totals.gross - totals.rowDiscount}${phone.trim() ? `&phone=${encodeURIComponent(phone.trim())}` : ''}`,
      );
      setCouponPreview(priced);
      setFeedback({ ok: true, text: `Coupon ${priced.code}: −${money(priced.discountPaise)}.` });
    } catch (reason) {
      setCouponPreview(null);
      say(false, (reason as Error).message);
    }
  }
  const update = (key: string, change: Partial<Row>) =>
    commit(rowsRef.current.map((row) => (row.key === key ? { ...row, ...change } : row)));
  function fillRest(method: Method) {
    const others = methods
      .filter(([other]) => other !== method)
      .reduce((sum, [other]) => sum + rupeesToPaise(paid[other] || '0'), 0);
    setPaid({ ...paid, [method]: rupees(Math.max(0, totals.total - others)) });
  }

  function check() {
    if (!rows.length) return 'Scan at least one piece.';
    for (const [index, row] of rows.entries()) {
      const at = `Row ${index + 1}`;
      if (row.kind === 'custom' && row.name.trim().length < 2)
        return `${at}: type what the item is.`;
      if ((row.kind === 'cars' || row.kind === 'custom') && !row.price.trim())
        return `${at}: type the price${row.kind === 'cars' ? ' of one car' : ''}.`;
      if (row.kind === 'cars' && (row.quantity < 1 || row.quantity > row.piecesLeft))
        return `${at}: only ${row.piecesLeft} cars are left in this set.`;
      if (rupeesToPaise(row.discount || '0') > rupeesToPaise(row.price || '0') * row.quantity)
        return `${at}: the discount is more than the price.`;
    }
    if (coupon.trim() && !couponPreview) return 'Press Apply to check the coupon first.';
    if (totals.total > 0 && balance !== 0)
      return balance > 0
        ? `₹${rupees(balance)} still to collect. Fill in the Cash, UPI and Card amounts.`
        : `The payments are ₹${rupees(-balance)} more than the total.`;
    if (editing && editReason.trim().length < 3)
      return 'Give a short reason for editing this bill.';
    return '';
  }

  async function submit(thenPrint: boolean) {
    if (!active.data?.settings) return setError('Load the active bill settings before submitting.');
    const problem = check();
    if (problem) {
      setError(problem);
      beep(false);
      return;
    }
    setError('');
    setBusy(true);
    const items = rows.map((row) => {
      const discountPaise = rupeesToPaise(row.discount || '0') || undefined;
      if (row.kind === 'custom')
        return {
          name: row.name.trim(),
          unitPricePaise: rupeesToPaise(row.price),
          quantity: row.quantity,
        };
      if (row.kind === 'model')
        return { productId: row.productId, quantity: row.quantity, discountPaise };
      if (row.kind === 'cars')
        return {
          productId: row.productId,
          quantity: row.quantity,
          unitCodes: [row.code],
          pieceSale: true,
          unitPricePaise: rupeesToPaise(row.price),
          discountPaise,
        };
      return { productId: row.productId, quantity: 1, unitCodes: [row.code], discountPaise };
    });
    const payments =
      payMode === 'split'
        ? methods
            .map(([method]) => ({ method, amountPaise: rupeesToPaise(paid[method] || '0') }))
            .filter((tender) => tender.amountPaise > 0)
        : totals.total > 0
          ? [{ method: payMode, amountPaise: totals.total }]
          : [];
    const body = {
      idempotencyKey: billKey,
      customerName: name.trim() || 'Walk-in customer',
      customerPhone: phone.trim() || undefined,
      items,
      ...(payments.length ? { payments } : { paymentMethod: 'cash' }),
      ...(couponPreview ? { couponCode: couponPreview.code } : {}),
      note: '',
    };
    try {
      const result = editing
        ? await mutate<{ invoice: { id: string } }>(
            `/billing/invoices/${editing.id}/replace`,
            { ...body, reason: editReason.trim() },
            csrfToken,
          )
        : await mutate<{ invoice: { id: string } }>(
            '/billing/invoices',
            { ...body, channel: 'offline', ...(sellFrom ? { eventId: sellFrom } : {}) },
            csrfToken,
          );
      ui.toast(editing ? 'Bill edited. The old bill is kept, marked as replaced.' : 'Bill saved.');
      reset();
      invoices.reload();
      navigate(`/admin/billing/invoices/${result.invoice.id}${thenPrint ? '?print=1' : ''}`);
    } catch (reason) {
      setError((reason as Error).message);
      beep(false);
    } finally {
      setBusy(false);
    }
  }

  /** The bill as it will print, before it is saved: same layout as the issued invoice. */
  function previewInvoice(): Invoice {
    const settings = active.data?.settings;
    const tenders =
      payMode === 'split'
        ? methods
            .map(([method]) => ({
              method,
              amount_paise: rupeesToPaise(paid[method] || '0'),
              reference: '',
            }))
            .filter((tender) => tender.amount_paise > 0)
        : [{ method: payMode, amount_paise: totals.total, reference: '' }];
    return {
      id: 'preview',
      invoice_number: editing ? `${editing.number} → new bill` : 'Number given on submit',
      order_id: null,
      channel: 'offline',
      customer_name: name.trim() || 'Walk-in customer',
      customer_email: '',
      customer_phone: phone.trim(),
      customer_address: '',
      payment_method: payMode === 'split' ? 'split' : payMode,
      payments: tenders,
      note: '',
      subtotal_paise: totals.gross,
      shipping_paise: 0,
      discount_paise: totals.discount,
      tax_paise: totals.tax,
      total_paise: totals.total,
      created_at: new Date().toISOString(),
      coupon_code: couponPreview?.code ?? '',
      settings_snapshot: {
        legalName: settings?.legalName ?? 'Tiny Kars',
        gstin: settings?.gstin ?? null,
        invoicePrefix: settings?.invoicePrefix ?? 'TK',
        defaultTaxBps: taxBps,
        printOptions: settings?.printOptions,
      },
      corrections: [],
      items: rows.map((row) => {
        const price = rupeesToPaise(row.price || '0');
        return {
          product_id: row.productId,
          sku: row.code || 'CUSTOM',
          name:
            row.kind === 'cars'
              ? `${row.name} · ${row.quantity} car${row.quantity === 1 ? '' : 's'} from a set of ${row.piecesTotal}`
              : row.name || 'Custom item',
          hsn: '',
          quantity: row.quantity,
          unit_price_paise: price,
          line_total_paise: price * row.quantity,
          discount_paise: rupeesToPaise(row.discount || '0'),
        };
      }),
    };
  }

  const today = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  return (
    <>
      <PageHeading title="BILLING DESK.">
        <div className="desk-tabs" role="tablist" aria-label="Billing desk views">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'bill'}
            className={view === 'bill' ? 'active' : ''}
            onClick={() => setView('bill')}
          >
            New bill
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'bills'}
            className={view === 'bills' ? 'active' : ''}
            onClick={() => setView('bills')}
          >
            Bills
          </button>
          {settingsPanel && (
            <button
              type="button"
              role="tab"
              aria-selected={view === 'settings'}
              className={view === 'settings' ? 'active' : ''}
              onClick={() => {
                setSettingsOpened(true);
                setView('settings');
              }}
            >
              Bill settings
            </button>
          )}
        </div>
        <label className="desk-sell-from">
          Selling at
          <select
            value={sellFrom}
            disabled={Boolean(editing)}
            onChange={(event) => setSellFrom(event.target.value)}
          >
            <option value="">Shop stock</option>
            {liveEvents.map((event) => (
              <option key={event.id} value={event.id}>
                {event.name}
              </option>
            ))}
          </select>
        </label>
      </PageHeading>
      {active.error && (
        <p role="alert" className="form-error">
          Could not load bill settings.{' '}
          <button type="button" onClick={active.reload}>
            Retry
          </button>
        </p>
      )}
      {active.data?.settings === null && (
        <p className="notice">
          Billing is not set up yet. The super admin sets the shop&rsquo;s invoice details in the
          Bill settings tab.
        </p>
      )}
      {editing && (
        <div className="pos-editing" role="status">
          <p>
            <b>Editing {editing.number}.</b> When you submit, it is cancelled and this new bill
            replaces it.
          </p>
          <label>
            Reason for editing
            <input
              value={editReason}
              maxLength={500}
              onChange={(event) => setEditReason(event.target.value)}
            />
          </label>
          <button type="button" className="link-button" onClick={reset}>
            Stop editing
          </button>
        </div>
      )}
      <form
        className="desk"
        hidden={view !== 'bill'}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit(false);
        }}
      >
        <div className="panel desk-head">
          <div className="desk-meta">
            <span>
              Invoice no.
              <b>{editing ? `${editing.number} → new` : 'Given on submit'}</b>
            </span>
            <span>
              Date
              <b>{today}</b>
            </span>
          </div>
          <label className="desk-wide">
            Name
            <input
              value={name}
              placeholder="Walk-in customer"
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label>
            Mobile no.
            <input
              value={phone}
              inputMode="tel"
              maxLength={30}
              onChange={(event) => setPhone(event.target.value)}
            />
          </label>
        </div>

        <div className="desk-body">
          <section className="panel desk-sheet">
            <div className="desk-scan">
              <ScanBarcode size={22} />
              <input
                ref={scanRef}
                autoFocus
                aria-label="Scan a label or type a SKU"
                placeholder="Scan a label, or type the SKU and press Enter"
                value={scan}
                onChange={(event) => setScan(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void submitScan();
                  }
                }}
              />
              {eventName && <Badge status="pending" label={`Event: ${eventName}`} />}
            </div>
            {feedback && (
              <p className={feedback.ok ? 'form-success' : 'form-error'} role="status">
                {feedback.text}
              </p>
            )}
            <div className="table-wrap">
              <table className="sheet desk-table">
                <thead>
                  <tr>
                    <th>Sl no</th>
                    <th>SKU</th>
                    <th>Product name</th>
                    <th>Qty</th>
                    <th>Price</th>
                    <th>Disc (₹)</th>
                    <th>Net price</th>
                    <th>
                      <span className="sr-only">Remove</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => {
                    const net =
                      rupeesToPaise(row.price || '0') * row.quantity -
                      rupeesToPaise(row.discount || '0');
                    const isSet = row.piecesTotal > 1;
                    return (
                      <tr key={row.key}>
                        <td>{index + 1}</td>
                        <td className="mono">{row.code || '—'}</td>
                        <td>
                          {row.kind === 'custom' ? (
                            <input
                              aria-label={`Row ${index + 1} item`}
                              value={row.name}
                              placeholder="What is it?"
                              onChange={(event) => update(row.key, { name: event.target.value })}
                            />
                          ) : (
                            <>
                              {row.name}
                              {isSet && (
                                <small>
                                  {row.kind === 'cars'
                                    ? `Single cars · ${row.piecesLeft} of ${row.piecesTotal} left in the set`
                                    : `Whole set of ${row.piecesTotal}`}
                                  {row.piecesLeft === row.piecesTotal && (
                                    <button
                                      type="button"
                                      className="link-button"
                                      onClick={() =>
                                        update(
                                          row.key,
                                          row.kind === 'piece'
                                            ? { kind: 'cars', price: '', quantity: 1 }
                                            : {
                                                kind: 'piece',
                                                quantity: 1,
                                                price: rupees(row.stickerPaise),
                                              },
                                        )
                                      }
                                    >
                                      {row.kind === 'piece'
                                        ? ' · Sell single cars instead'
                                        : ' · Sell the whole set'}
                                    </button>
                                  )}
                                </small>
                              )}
                            </>
                          )}
                        </td>
                        <td>
                          {row.kind === 'piece' ? (
                            1
                          ) : (
                            <input
                              className="sheet-narrow"
                              aria-label={`Row ${index + 1} quantity`}
                              inputMode="numeric"
                              value={row.quantity}
                              onChange={(event) =>
                                update(row.key, {
                                  quantity: Math.max(
                                    1,
                                    Math.min(
                                      row.kind === 'cars' ? row.piecesLeft : 100,
                                      Number(event.target.value) || 1,
                                    ),
                                  ),
                                })
                              }
                            />
                          )}
                        </td>
                        <td>
                          {row.kind === 'cars' || row.kind === 'custom' ? (
                            <input
                              className="sheet-money"
                              aria-label={`Row ${index + 1} price`}
                              inputMode="decimal"
                              value={row.price}
                              placeholder={row.kind === 'cars' ? 'Per car' : '0.00'}
                              onChange={(event) => update(row.key, { price: event.target.value })}
                            />
                          ) : (
                            money(rupeesToPaise(row.price))
                          )}
                        </td>
                        <td>
                          <input
                            className="sheet-money"
                            aria-label={`Row ${index + 1} discount`}
                            inputMode="decimal"
                            value={row.discount}
                            disabled={!manager}
                            title={manager ? undefined : 'Only an admin can give a discount'}
                            placeholder="0"
                            onChange={(event) => update(row.key, { discount: event.target.value })}
                          />
                        </td>
                        <td className={net < 0 ? 'red' : ''}>{money(Math.max(0, net))}</td>
                        <td>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Remove row ${index + 1}`}
                            onClick={() =>
                              commit(rowsRef.current.filter((item) => item.key !== row.key))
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
            </div>
            {!rows.length && (
              <p className="muted desk-empty">Scan the first label to start the bill.</p>
            )}
            {manager && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() =>
                  commit([
                    ...rowsRef.current,
                    {
                      key: newKey(),
                      kind: 'custom',
                      productId: null,
                      code: '',
                      name: '',
                      image: null,
                      quantity: 1,
                      price: '',
                      discount: '',
                      piecesLeft: 1,
                      piecesTotal: 1,
                      stickerPaise: 0,
                    },
                  ])
                }
              >
                <Plus size={15} /> Custom item
              </button>
            )}
          </section>

          <aside className="desk-side">
            <section className="panel desk-preview" aria-label="Last scanned">
              {preview ? (
                <>
                  <Photo url={preview.product.image} alt={preview.product.name} />
                  <div>
                    <h3>{preview.product.name}</h3>
                    <p className="muted">
                      {[preview.product.brand, preview.product.scale].filter(Boolean).join(' · ')}
                    </p>
                    {preview.unit && (
                      <p>
                        SKU <b className="mono">{preview.unit.code}</b>
                        {preview.unit.piecesTotal > 1 &&
                          ` · set of ${preview.unit.piecesTotal}, ${preview.unit.piecesLeft} left`}
                      </p>
                    )}
                    <p className="desk-preview-price">
                      {money(preview.unit?.stickerPricePaise ?? preview.product.pricePaise)}
                    </p>
                  </div>
                </>
              ) : (
                <p className="muted">The last piece you scan shows here, so you can check it.</p>
              )}
            </section>

            <section className="panel desk-totals">
              <p>
                <span>Total</span>
                <b>{money(totals.gross)}</b>
              </p>
              <p>
                <span>Disc</span>
                <b>{totals.discount ? `−${money(totals.discount)}` : money(0)}</b>
              </p>
              {totals.tax > 0 && (
                <p>
                  <span>GST ({taxBps / 100}%)</span>
                  <b>{money(totals.tax)}</b>
                </p>
              )}
              <p className="desk-grand">
                <span>G. Total</span>
                <b>{money(totals.total)}</b>
              </p>
              <label className="desk-coupon">
                Coupon
                <span>
                  <input
                    value={coupon}
                    maxLength={32}
                    onChange={(event) => {
                      setCoupon(event.target.value);
                      setCouponPreview(null);
                    }}
                  />
                  {couponPreview ? (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="Remove coupon"
                      onClick={() => {
                        setCoupon('');
                        setCouponPreview(null);
                      }}
                    >
                      <X size={15} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() => void applyCoupon()}
                    >
                      Apply
                    </button>
                  )}
                </span>
              </label>
              <fieldset className="desk-payment">
                <legend>Payment</legend>
                <div className="desk-pay-modes" role="radiogroup" aria-label="Paid by">
                  {([...methods, ['split', 'Split']] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={payMode === mode}
                      className={payMode === mode ? 'active' : ''}
                      onClick={() => setPayMode(mode)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {payMode === 'split' && (
                  <>
                    {methods.map(([method, label]) => (
                      <label key={method}>
                        {label}
                        <span>
                          <input
                            inputMode="decimal"
                            aria-label={`${label} amount`}
                            value={paid[method]}
                            placeholder="0"
                            onChange={(event) => setPaid({ ...paid, [method]: event.target.value })}
                          />
                          <button
                            type="button"
                            className="btn btn-small"
                            aria-label={`Put the rest on ${label}`}
                            onClick={() => fillRest(method)}
                          >
                            Rest
                          </button>
                        </span>
                      </label>
                    ))}
                    <p className={balance === 0 ? 'saving' : 'red'}>
                      {balance === 0
                        ? 'Paid in full'
                        : balance > 0
                          ? `To collect ${money(balance)}`
                          : `${money(-balance)} too much`}
                    </p>
                  </>
                )}
              </fieldset>
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              <div className="desk-buttons">
                <button
                  type="button"
                  className="btn"
                  disabled={!rows.length || !active.data?.settings}
                  onClick={() => setPreviewing(true)}
                >
                  <Eye size={17} /> Preview
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void submit(true)}
                >
                  <Printer size={17} /> Print
                </button>
                <button className="btn btn-primary" disabled={busy}>
                  <ReceiptText size={17} /> {busy ? 'Saving…' : 'Submit'}
                </button>
              </div>
              {rows.length > 0 && (
                <button type="button" className="link-button" onClick={reset}>
                  Clear the bill
                </button>
              )}
            </section>
          </aside>
        </div>
      </form>

      {previewing && (
        <Modal title="Bill preview" onClose={() => setPreviewing(false)} className="wide-modal">
          <p className="muted">
            Exactly how the bill will print. Nothing is saved until you press Submit or Print.
          </p>
          <div className="desk-bill-preview">
            <InvoiceDocument invoice={previewInvoice()} />
          </div>
          <div className="cr-editor-actions">
            <button type="button" className="btn" onClick={() => setPreviewing(false)}>
              Back to the bill
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setPreviewing(false);
                void submit(true);
              }}
            >
              <Printer size={16} /> Submit and print
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                setPreviewing(false);
                void submit(false);
              }}
            >
              <ReceiptText size={16} /> Submit
            </button>
          </div>
        </Modal>
      )}
      {view === 'bills' && manager && eligible.data && eligible.data.items.length > 0 && (
        <div className="panel">
          <h2>INVOICE A PAID WEBSITE ORDER</h2>
          <form
            className="cr-inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              const orderId = String(new FormData(event.currentTarget).get('orderId') || '');
              void ui.run(async () => {
                const result = await mutate<{ invoice: { id: string } }>(
                  '/billing/invoices',
                  { channel: 'online', orderId, idempotencyKey: newKey() },
                  csrfToken,
                );
                navigate(`/admin/billing/invoices/${result.invoice.id}`);
              }, 'Website order invoiced.');
            }}
          >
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
            <button className="btn btn-primary">Make invoice</button>
          </form>
        </div>
      )}
      <div className="panel table-panel" hidden={view !== 'bills'}>
        <h2>BILLS</h2>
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
                      {invoice.replaces_invoice_id && <small>Edited</small>}
                      {invoice.replaced ? (
                        <small>Replaced</small>
                      ) : (
                        invoice.cancelled && <small>Cancelled</small>
                      )}
                    </td>
                    <td>{invoice.customer_name}</td>
                    <td>
                      <Badge
                        status={invoice.channel === 'online' ? 'shipped' : 'confirmed'}
                        label={invoice.channel === 'online' ? 'Website' : 'Desk'}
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
          <Empty title="No bills yet" />
        )}
      </div>
      {settingsOpened && settingsPanel && (
        <div hidden={view !== 'settings'}>{settingsPanel(active.reload, previewInvoice())}</div>
      )}
    </>
  );
}
