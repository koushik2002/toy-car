import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Ban,
  Download,
  History,
  Minus,
  PauseCircle,
  Pencil,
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
import { dateTime, money, mutate, request, send, apiBase, type Invoice } from '../api';
import { InvoiceDocument } from '../InvoiceDocument';
import { Badge, Empty, ErrorPanel, Modal, PageLoading, Photo, useUI } from '../ui';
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
  replaces_invoice_id: string | null;
  cancelled: boolean;
  replaced: boolean;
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
    eventId?: string | null;
    eventName?: string | null;
  } | null;
};
type PosProductWithEvent = PosProduct & { eventQuantity?: number; atEvent?: string | null };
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
type Tender = { key: string; method: string; amount: string; reference: string };
type HeldBill = {
  id: string;
  label: string;
  payload: BillSnapshot;
  version: number;
  updatedAt: string;
  heldBy: string;
};
type BillSnapshot = {
  lines: Line[];
  customer: { name: string; phone: string; email: string; address: string };
  payment: string;
  split: boolean;
  tenders: Tender[];
  shipping: string;
  discount: string;
  note: string;
};
const autosaveKey = 'tinykars-bill-in-progress';
const twoTenders = (): Tender[] => [
  { key: newKey(), method: 'cash', amount: '', reference: '' },
  { key: newKey(), method: 'upi', amount: '', reference: '' },
];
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
  const [split, setSplit] = useState(false);
  const [tenders, setTenders] = useState<Tender[]>(twoTenders);
  const [tendered, setTendered] = useState('');
  const drafts = useResource<{ items: HeldBill[] }>('/billing/drafts');
  const [held, setHeld] = useState<{ id: string; version: number; label: string } | null>(null);
  const [recalling, setRecalling] = useState(false);
  // An event desk sells from the stall's stock; the choice is remembered on this device.
  const events = useResource<{ items: { id: string; name: string; status: string }[] }>('/events');
  const liveEvents = (events.data?.items ?? []).filter((item) => item.status === 'live');
  const [sellFrom, setSellFrom] = useState(() => localStorage.getItem('tinykars-sell-from') ?? '');
  const eventName = liveEvents.find((item) => item.id === sellFrom)?.name ?? '';
  useEffect(() => {
    if (events.data && sellFrom && !eventName) setSellFrom('');
    localStorage.setItem('tinykars-sell-from', sellFrom);
  }, [events.data, sellFrom, eventName]);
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

  // Editing an issued bill: the original is cancelled and replaced when the new bill is made.
  const [params, setParams] = useSearchParams();
  const editId = params.get('edit');
  const [editing, setEditing] = useState<{ id: string; number: string } | null>(null);
  const [editReason, setEditReason] = useState('');
  useEffect(() => {
    if (!editId || editing?.id === editId) return;
    void loadForEdit(editId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId]);

  async function loadForEdit(id: string) {
    try {
      const view = await request<{
        invoice: Invoice;
        canEdit: boolean;
        editBlockedReason: string | null;
      }>(`/billing/invoices/${id}`);
      if (!view.canEdit) {
        setParams({}, { replace: true });
        return say(false, view.editBlockedReason ?? 'This bill cannot be edited.');
      }
      const original = view.invoice;
      const eventQuery = original.event_id ? `?event=${original.event_id}` : '';
      if (original.event_id) setSellFrom(original.event_id);
      const restored: Line[] = [];
      for (const item of original.items) {
        if (!item.product_id) {
          restored.push({
            ...customLine(),
            name: item.name,
            price: (item.unit_price_paise / 100).toFixed(2),
            quantity: item.quantity,
            hsn: item.hsn || '',
          });
          continue;
        }
        const found = await request<({ found: true } & ScanResult) | { found: false }>(
          `/codes/${encodeURIComponent(item.sku)}${eventQuery}`,
        );
        if (!found.found) continue;
        const scanned = found.product as PosProductWithEvent;
        // What this bill holds goes back to stock when it is cancelled, so it can be kept.
        const atHand =
          (original.event_id ? (scanned.eventQuantity ?? 0) : scanned.available) + item.quantity;
        const unitCodes: string[] = [];
        for (const serial of item.serial_codes ?? []) {
          const unit = await request<({ found: true } & ScanResult) | { found: false }>(
            `/codes/${encodeURIComponent(serial)}`,
          );
          if (unit.found && unit.unit) unitCodes.push(unit.unit.code);
        }
        restored.push({
          key: newKey(),
          product: { ...scanned, available: atHand },
          custom: false,
          name: '',
          price: '',
          quantity: item.quantity,
          hsn: item.hsn || '',
          unitCodes,
        });
      }
      commit(restored);
      setCustomer({
        name: original.customer_name,
        phone: original.customer_phone,
        email: original.customer_email,
        address: original.customer_address,
      });
      setMoreCustomer(Boolean(original.customer_email || original.customer_address));
      const tenders = original.payments ?? [];
      if (tenders.length > 1) {
        setSplit(true);
        setTenders(
          tenders.map((tender) => ({
            key: newKey(),
            method: tender.method,
            amount: (tender.amount_paise / 100).toFixed(2),
            reference: tender.reference,
          })),
        );
      } else {
        setSplit(false);
        setPayment(tenders[0]?.method ?? (original.payment_method || 'cash'));
      }
      setShipping((original.shipping_paise / 100).toFixed(2));
      setDiscount((original.discount_paise / 100).toFixed(2));
      setNote(original.note);
      setHeld(null);
      setBillKey(newKey());
      setEditing({ id: original.id, number: original.invoice_number });
      say(
        true,
        `Editing ${original.invoice_number}. Change what you need, give a reason, then generate the new bill.`,
      );
    } catch (reason) {
      say(false, `The bill could not be opened for editing: ${(reason as Error).message}`);
    }
  }

  const commit = (next: Line[]) => {
    linesRef.current = next;
    setLines(next);
  };
  const focusScan = () => window.setTimeout(() => scanRef.current?.focus(), 0);

  // Shortcuts call the latest handlers, so they always act on the bill currently on screen.
  const holdRef = useRef<() => void>(() => {});
  useEffect(() => {
    focusScan();
    const keys = (event: KeyboardEvent) => {
      const actions: Record<string, () => void> = {
        F2: () => scanRef.current?.focus(),
        F4: () => customerRef.current?.focus(),
        F7: () => setRecalling(true),
        F8: () => holdRef.current(),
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

  const snapshot = (): BillSnapshot => ({
    lines: linesRef.current,
    customer,
    payment,
    split,
    tenders,
    shipping,
    discount,
    note,
  });
  function restore(saved: BillSnapshot) {
    commit(Array.isArray(saved.lines) ? saved.lines : []);
    setCustomer({
      name: saved.customer?.name ?? '',
      phone: saved.customer?.phone ?? '',
      email: saved.customer?.email ?? '',
      address: saved.customer?.address ?? '',
    });
    setMoreCustomer(Boolean(saved.customer?.email || saved.customer?.address));
    setPayment(saved.payment || 'cash');
    setSplit(Boolean(saved.split));
    setTenders(saved.tenders?.length ? saved.tenders : twoTenders());
    setShipping(saved.shipping ?? '0');
    setDiscount(saved.discount ?? '0');
    setNote(saved.note ?? '');
  }

  // The bill in progress is kept on this device, so a refresh or a closed tab loses nothing.
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(autosaveKey) || 'null') as
        (BillSnapshot & { held?: { id: string; version: number; label: string } | null }) | null;
      if (saved?.lines?.length) {
        restore(saved);
        setHeld(saved.held ?? null);
        setFeedback({ ok: true, text: 'Restored the bill you were working on.' });
      }
    } catch {
      localStorage.removeItem(autosaveKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (lines.length) localStorage.setItem(autosaveKey, JSON.stringify({ ...snapshot(), held }));
    else localStorage.removeItem(autosaveKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, customer, payment, split, tenders, shipping, discount, note, held]);

  async function hold() {
    if (!linesRef.current.length) return say(false, 'There is nothing on the bill to hold yet.');
    const label =
      customer.name.trim() ||
      `Bill ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}`;
    const ok = await ui.run(async () => {
      if (held)
        await send(
          'PUT',
          `/billing/drafts/${held.id}`,
          { label, payload: snapshot(), version: held.version },
          csrfToken,
        );
      else await mutate('/billing/drafts', { label, payload: snapshot() }, csrfToken);
    }, `Held “${label}”. Press F7 to bring it back.`);
    if (!ok) return;
    drafts.reload();
    reset();
  }
  holdRef.current = () => void hold();

  function recall(bill: HeldBill) {
    if (linesRef.current.length && held?.id !== bill.id) {
      setRecalling(false);
      return say(false, 'Hold or clear the current bill before recalling another one.');
    }
    restore(bill.payload);
    setHeld({ id: bill.id, version: bill.version, label: bill.label });
    setBillKey(newKey());
    setRecalling(false);
    say(true, `Recalled “${bill.label}”. Prices and stock are checked again when you generate it.`);
    focusScan();
  }

  async function discardHeld(bill: HeldBill) {
    if (
      await ui.run(
        () => send('DELETE', `/billing/drafts/${bill.id}`, undefined, csrfToken),
        `Discarded “${bill.label}”.`,
      )
    ) {
      if (held?.id === bill.id) setHeld(null);
      drafts.reload();
    }
  }

  function reset() {
    setCustomer({ name: '', phone: '', email: '', address: '' });
    setMoreCustomer(false);
    commit([]);
    setPayment('cash');
    setSplit(false);
    setTenders(twoTenders());
    setTendered('');
    setHeld(null);
    setEditing(null);
    setEditReason('');
    if (params.get('edit')) setParams({}, { replace: true });
    localStorage.removeItem(autosaveKey);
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
    const scannedProduct = result.product as PosProductWithEvent;
    // At an event desk the stall's stock is what can be sold.
    const product: PosProduct = sellFrom
      ? { ...scannedProduct, available: scannedProduct.eventQuantity ?? 0 }
      : scannedProduct;
    if (!product.onSale) return say(false, `${product.name} is not on sale (draft or archived).`);
    if (result.unit && result.unit.state === 'available') {
      if (sellFrom && result.unit.eventId !== sellFrom)
        return say(
          false,
          `Unit ${result.unit.code} is not at ${eventName}${result.unit.eventName ? ` (it is at ${result.unit.eventName})` : ' (it is in the store)'}.`,
        );
      if (!sellFrom && result.unit.eventId)
        return say(
          false,
          `Unit ${result.unit.code} is at ${result.unit.eventName ?? 'an event'}. Sell it from that event's desk, or scan it back first.`,
        );
    }
    if (!result.unit && !sellFrom && product.available < 1 && scannedProduct.atEvent)
      return say(
        false,
        `${product.name}: none left in the store; the rest are at ${scannedProduct.atEvent}.`,
      );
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
        sellFrom
          ? product.available
            ? `Only ${product.available} × ${product.name} at ${eventName}.`
            : `No ${product.name} at ${eventName}. Scan it out to the event first.`
          : product.available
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

  const lookup = (code: string) =>
    request<({ found: true } & ScanResult) | { found: false }>(
      `/codes/${encodeURIComponent(code)}${sellFrom ? `?event=${sellFrom}` : ''}`,
    );
  // A model picked by name is looked up by its code, so event desks see the stall's stock.
  async function pickModel(item: BillingProduct) {
    if (!sellFrom)
      return add({ code: item.code, match: 'product', product: fromSearch(item), unit: null });
    const scanned = await lookup(item.code);
    if (scanned.found) add(scanned);
  }

  async function submitScan() {
    const code = scan.trim();
    if (!code) return;
    setScan('');
    setResults([]);
    searchTicket.current += 1;
    try {
      const scanned = await lookup(code);
      if (scanned.found) return add(scanned);
      // Not a code: treat it as a name typed at the counter.
      const found = await request<{ items: BillingProduct[] }>(
        `/billing/products?q=${encodeURIComponent(code)}`,
      );
      if (found.items.length === 1) return pickModel(found.items[0]);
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
  const splitPaid = tenders.reduce((sum, tender) => sum + rupeesToPaise(tender.amount), 0);
  const remaining = totals.total - splitPaid;
  const change = rupeesToPaise(tendered) - totals.total;
  const setTender = (key: string, value: Partial<Tender>) =>
    setTenders((current) =>
      current.map((tender) => (tender.key === key ? { ...tender, ...value } : tender)),
    );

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
    if (editing && editReason.trim().length < 3) {
      setError('Say why the bill is being edited.');
      return;
    }
    if (split && splitPaid !== totals.total) {
      setError(
        `The payments add up to ${money(splitPaid)} but the total is ${money(totals.total)}.`,
      );
      return;
    }
    setBusy(true);
    try {
      const bill = {
        customerName: customer.name.trim() || 'Walk-in customer',
        customerPhone: customer.phone.trim(),
        customerEmail: customer.email.trim(),
        customerAddress: customer.address.trim(),
        ...(split
          ? {
              payments: tenders
                .filter((tender) => rupeesToPaise(tender.amount) > 0)
                .map((tender) => ({
                  method: tender.method,
                  amountPaise: rupeesToPaise(tender.amount),
                  ...(tender.reference.trim() ? { reference: tender.reference.trim() } : {}),
                })),
            }
          : { paymentMethod: payment }),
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
      };
      const result = editing
        ? await mutate<{ invoice: { id: string; invoice_number: string } }>(
            `/billing/invoices/${editing.id}/replace`,
            { ...bill, reason: editReason.trim() },
            csrfToken,
          )
        : await mutate<{ invoice: { id: string; invoice_number: string } }>(
            '/billing/invoices',
            {
              ...bill,
              channel: 'offline',
              ...(held ? { draftId: held.id } : {}),
              ...(sellFrom ? { eventId: sellFrom } : {}),
            },
            csrfToken,
          );
      ui.toast(
        editing
          ? `${editing.number} cancelled and replaced by ${result.invoice.invoice_number}.`
          : 'Bill generated. Stock updated.',
      );
      setEditing(null);
      localStorage.removeItem(autosaveKey);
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
          <button className="btn" type="button" onClick={() => void hold()}>
            <PauseCircle size={16} /> Hold bill <kbd>F8</kbd>
          </button>
          <button className="btn" type="button" onClick={() => setRecalling(true)}>
            <History size={16} /> Held bills
            {drafts.data?.items.length ? (
              <span className="pos-count">{drafts.data.items.length}</span>
            ) : null}{' '}
            <kbd>F7</kbd>
          </button>
          {liveEvents.length > 0 && (
            <label>
              Selling from
              <select
                value={sellFrom}
                disabled={lines.length > 0}
                title={lines.length ? 'Finish or hold this bill before switching' : undefined}
                onChange={(event) => setSellFrom(event.target.value)}
              >
                <option value="">The store (website and shop)</option>
                {liveEvents.map((item) => (
                  <option key={item.id} value={item.id}>
                    Event: {item.name}
                  </option>
                ))}
              </select>
            </label>
          )}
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
              {editing && (
                <div className="pos-editing" role="status">
                  <p>
                    <b>Editing {editing.number}.</b> When you generate, it is cancelled by a credit
                    note and a new bill is issued. Its items count as back in stock.
                  </p>
                  <label>
                    Reason for the change
                    <input
                      value={editReason}
                      maxLength={500}
                      required
                      placeholder="e.g. Customer returned one car"
                      onChange={(event) => setEditReason(event.target.value)}
                    />
                  </label>
                  <button type="button" className="link-button" onClick={reset}>
                    Stop editing
                  </button>
                </div>
              )}
              <div className="pos-scan">
                <label htmlFor="pos-scan-input">
                  Scan or search <kbd>F2</kbd>
                  {held && <span className="pos-held-tag">Recalled: {held.label}</span>}
                  {eventName && <span className="pos-event-tag">Event: {eventName}</span>}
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
                        disabled={!sellFrom && item.available < 1}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          setScan('');
                          setResults([]);
                          void pickModel(item).finally(focusScan);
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
                <fieldset className="pos-payment">
                  <legend>Payment</legend>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={split}
                      onChange={(event) => setSplit(event.target.checked)}
                    />
                    Split between payment methods (for example part cash, part UPI)
                  </label>
                  {!split ? (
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
                      {payment === 'cash' && (
                        <label>
                          Cash received (₹)
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            inputMode="decimal"
                            placeholder="Optional"
                            value={tendered}
                            onChange={(e) => setTendered(e.target.value)}
                          />
                          {tendered !== '' && (
                            <span
                              className={`pos-change ${change < 0 ? 'short' : ''}`}
                              role="status"
                            >
                              {change < 0
                                ? `Short by ${money(-change)}`
                                : `Give back ${money(change)}`}
                            </span>
                          )}
                        </label>
                      )}
                    </div>
                  ) : (
                    <div className="pos-tenders">
                      {tenders.map((tender, index) => (
                        <div className="pos-tender" key={tender.key}>
                          <select
                            aria-label={`Payment ${index + 1} method`}
                            value={tender.method}
                            onChange={(e) => setTender(tender.key, { method: e.target.value })}
                          >
                            {payments.map(([value, label]) => (
                              <option key={value} value={value}>
                                {label}
                              </option>
                            ))}
                          </select>
                          <input
                            aria-label={`Payment ${index + 1} amount (₹)`}
                            type="number"
                            min="0"
                            step="0.01"
                            inputMode="decimal"
                            placeholder="₹"
                            value={tender.amount}
                            onChange={(e) => setTender(tender.key, { amount: e.target.value })}
                          />
                          {tender.method !== 'cash' && (
                            <input
                              aria-label={`Payment ${index + 1} reference`}
                              maxLength={100}
                              placeholder="Reference (optional)"
                              value={tender.reference}
                              onChange={(e) => setTender(tender.key, { reference: e.target.value })}
                            />
                          )}
                          {tenders.length > 2 && (
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Remove payment ${index + 1}`}
                              onClick={() =>
                                setTenders((current) => current.filter((t) => t.key !== tender.key))
                              }
                            >
                              <Trash2 size={15} />
                            </button>
                          )}
                        </div>
                      ))}
                      <p className={`pos-remaining ${remaining === 0 ? 'done' : ''}`} role="status">
                        {remaining === 0
                          ? 'Payments match the total.'
                          : remaining > 0
                            ? `Still to collect: ${money(remaining)}`
                            : `Over by ${money(-remaining)}`}
                      </p>
                      <span className="pos-tender-actions">
                        <button
                          type="button"
                          className="link-button"
                          disabled={remaining === 0}
                          onClick={() => {
                            const last = tenders[tenders.length - 1];
                            const lastPaise = rupeesToPaise(last.amount);
                            setTender(last.key, {
                              amount: ((lastPaise + remaining) / 100).toFixed(2),
                            });
                          }}
                        >
                          Put the remainder on the last payment
                        </button>
                        {tenders.length < 4 && (
                          <button
                            type="button"
                            className="link-button"
                            onClick={() =>
                              setTenders([
                                ...tenders,
                                { key: newKey(), method: 'card', amount: '', reference: '' },
                              ])
                            }
                          >
                            Add another method
                          </button>
                        )}
                      </span>
                    </div>
                  )}
                </fieldset>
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
                <ReceiptText size={18} />{' '}
                {busy ? 'Issuing…' : editing ? 'Generate the new bill' : 'Generate bill'}{' '}
                <kbd>F12</kbd>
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
        {recalling && (
          <Modal title="Held bills" onClose={() => setRecalling(false)} className="wide-modal">
            {drafts.error ? (
              <p className="form-error">{drafts.error.message}</p>
            ) : drafts.data?.items.length ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Bill</th>
                      <th>Items</th>
                      <th>Held by</th>
                      <th>Held at</th>
                      <th>
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {drafts.data.items.map((bill) => (
                      <tr key={bill.id}>
                        <td>
                          <b>{bill.label}</b>
                        </td>
                        <td>
                          {(bill.payload.lines ?? []).reduce(
                            (sum, line) => sum + (line.quantity || 0),
                            0,
                          )}
                        </td>
                        <td>{bill.heldBy}</td>
                        <td>{dateTime(bill.updatedAt)}</td>
                        <td>
                          <span className="table-actions">
                            <button
                              type="button"
                              className="btn btn-small btn-primary"
                              onClick={() => recall(bill)}
                            >
                              Recall {bill.label}
                            </button>
                            <button
                              type="button"
                              className="btn btn-small"
                              onClick={() => void discardHeld(bill)}
                            >
                              Discard
                            </button>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty title="No held bills" detail="Press F8 to hold the bill on screen." />
            )}
          </Modal>
        )}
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
  const ui = useUI();
  const navigate = useNavigate();
  const { manager, csrfToken } = useRole();
  const invoice = useResource<{
    invoice: Invoice;
    canEdit: boolean;
    editBlockedReason: string | null;
  }>(id ? `/billing/invoices/${id}` : null);
  const [cancelling, setCancelling] = useState(false);
  if (invoice.loading) return <PageLoading label="Loading invoice…" />;
  if (invoice.error || !invoice.data)
    return (
      <ErrorPanel error={invoice.error || new Error('Invoice not found.')} retry={invoice.reload} />
    );
  const value = invoice.data.invoice;
  const closed = value.cancelled || !!value.replaced_by;
  return (
    <div className="billing-page">
      <PageHeading title={value.invoice_number} kicker="TINY KARS / ISSUED BILL">
        {value.replaces && <Badge status="pending" label="Edited" />}
        {value.replaced_by ? (
          <Badge status="draft" label="Replaced" />
        ) : (
          value.cancelled && <Badge status="failed" label="Cancelled" />
        )}
      </PageHeading>
      {value.replaces && (
        <p className="notice">
          Edited bill. Replaces{' '}
          <Link to={`/admin/billing/invoices/${value.replaces.id}`}>{value.replaces.number}</Link>
          {value.edit_reason ? `: ${value.edit_reason}` : '.'}
        </p>
      )}
      {value.replaced_by && (
        <p className="notice">
          This bill was edited and replaced by{' '}
          <Link to={`/admin/billing/invoices/${value.replaced_by.id}`}>
            {value.replaced_by.number}
          </Link>
          . It stays on record, cancelled by a credit note.
        </p>
      )}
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
        {invoice.data.canEdit && (
          <>
            <button className="btn" onClick={() => navigate(`/admin/billing?edit=${value.id}`)}>
              <Pencil size={16} /> Edit bill
            </button>
            <button className="btn" onClick={() => setCancelling(true)}>
              <Ban size={16} /> Cancel bill
            </button>
          </>
        )}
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
          Issued {dateTime(value.created_at)} IST.{' '}
          {closed
            ? 'This bill is closed.'
            : invoice.data.canEdit
              ? 'Editing keeps this bill on record: it is cancelled by a credit note and a new bill is issued.'
              : (invoice.data.editBlockedReason ?? 'Issued bills cannot be changed.')}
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
      {manager && id && !closed && (
        <InvoiceCorrectionForm invoiceId={id} onSaved={invoice.reload} />
      )}
      {cancelling && (
        <Modal title={`Cancel ${value.invoice_number}`} onClose={() => setCancelling(false)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const reason = String(new FormData(event.currentTarget).get('reason') || '').trim();
              void ui
                .run(
                  () => mutate(`/billing/invoices/${value.id}/cancel`, { reason }, csrfToken),
                  'Bill cancelled. Its items are back in stock.',
                )
                .then((ok) => {
                  if (ok) {
                    setCancelling(false);
                    invoice.reload();
                  }
                });
            }}
          >
            <p className="muted">
              A credit note cancels the full bill and its items go back into stock. The bill itself
              stays on record. Refund the customer the way they paid.
            </p>
            <label>
              Reason
              <input name="reason" required minLength={3} maxLength={500} />
            </label>
            <div className="cr-editor-actions">
              <button type="button" className="btn" onClick={() => setCancelling(false)}>
                Keep the bill
              </button>
              <button className="btn btn-primary">Cancel bill</button>
            </div>
          </form>
        </Modal>
      )}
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
