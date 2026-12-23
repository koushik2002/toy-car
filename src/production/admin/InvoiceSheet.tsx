import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { Barcode, Columns3, Plus, Printer, Trash2, Undo2, X } from 'lucide-react';
import { money, mutate, request, send } from '../api';
import { useUI } from '../ui';
import { useResource } from '../useResource';
import { newKey as uuid, useRole } from './shared';
import {
  blankRow,
  buildItems,
  describeChanges,
  emptyState,
  fingerprint,
  hasItem,
  moneyOk,
  parseGrid,
  resolvePayment,
  rowAmounts,
  rowQty,
  rowTouched,
  rupees,
  stateFromInvoice,
  todayIst,
  toPaise,
  totals,
  type BillingProduct,
  type Pay,
  type Problem,
  type Row,
  type SavedInvoice,
  type SheetColumn,
  type SheetState,
} from './invoiceModel';
import './invoice.css';

export type EventBilling = {
  id: string;
  name: string;
  stock: { product_id: string; taken: number; sold: number }[];
  active: boolean;
};

type Col = {
  id: string;
  kind: 'sku' | 'name' | 'qty' | 'price' | 'disc' | 'hsn' | 'custom';
  label: string;
  width: number;
  numeric?: boolean;
  type?: SheetColumn['type'];
};
const builtIn = {
  sku: 'SKU',
  hsn: 'HSN',
  disc: 'DISC (Rs.)',
};
type LocalColumns = { sku: boolean; hsn: boolean; disc: boolean };
const localKey = 'tinykars.invoice-sheet.columns.v1';
function readLocalColumns(): LocalColumns {
  try {
    return {
      sku: true,
      hsn: false,
      disc: true,
      ...(JSON.parse(localStorage.getItem(localKey) || '{}') as Partial<LocalColumns>),
    };
  } catch {
    return { sku: true, hsn: false, disc: true };
  }
}

type Notice = { text: string; failed: boolean };
type Props = {
  mode: 'new' | 'edit';
  invoice?: SavedInvoice;
  event?: EventBilling;
  /** Called with the invoice id after a successful save. */
  onSaved: (id: string) => void;
};

export function InvoiceSheet({ mode, invoice, event, onSaved }: Props) {
  const ui = useUI();
  const { user, csrfToken, manager, superAdmin } = useRole();
  const editing = mode === 'edit';
  const online = invoice?.channel === 'online';
  const today = todayIst();
  const draftKey = `tinykars.bill-draft.v2.${user?.id}.${event?.id ?? 'counter'}`;

  const activeSettings = useResource<{ settings: { defaultTaxBps: number } | null }>(
    editing ? null : '/billing/settings/active',
  );
  const taxBps = editing
    ? (invoice?.settings_snapshot.defaultTaxBps ?? 0)
    : (activeSettings.data?.settings?.defaultTaxBps ?? 0);

  const initial = useMemo<{ state: SheetState; key: string }>(() => {
    if (editing && invoice) return { state: stateFromInvoice(invoice), key: uuid() };
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey) || 'null') as {
        state: SheetState;
        key: string;
      } | null;
      if (saved?.state?.rows) return saved;
    } catch {
      /* A bill still works without browser storage. */
    }
    return { state: emptyState(), key: uuid() };
    // The first state is taken once; later edits live in component state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [state, setState] = useState<SheetState>(initial.state);
  const [baseline] = useState<SheetState>(initial.state);
  const rowsRef = useRef(state.rows);
  rowsRef.current = state.rows;
  const billKey = useRef(initial.key);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [serverError, setServerError] = useState('');
  const [review, setReview] = useState(false);
  const [reason, setReason] = useState('');
  const [notice, setNotice] = useState<Notice>({ text: '', failed: false });
  const [pending, setPending] = useState(0);
  const scanner = useRef<HTMLInputElement>(null);
  const scanQueue = useRef(Promise.resolve());
  const scans = useRef<string[]>([]);
  const submitting = useRef(false);

  const columnsResource = useResource<{ columns: SheetColumn[] }>('/billing/sheet-columns');
  const [defs, setDefs] = useState<SheetColumn[]>([]);
  const [savedDefs, setSavedDefs] = useState<SheetColumn[]>([]);
  useEffect(() => {
    if (columnsResource.data) {
      setDefs(columnsResource.data.columns);
      setSavedDefs(columnsResource.data.columns);
    }
  }, [columnsResource.data]);
  const [local, setLocal] = useState<LocalColumns>(readLocalColumns);
  const [panel, setPanel] = useState(false);
  const [newColumn, setNewColumn] = useState('');
  const [columnError, setColumnError] = useState('');

  // The sheet is read-only for anyone the server would refuse; the server checks again on save.
  const locked = editing && !superAdmin && invoice?.bill_date !== today;
  const linesLocked = locked || online;
  const dirtyText = fingerprint(state);
  const baselineText = useMemo(() => fingerprint(baseline), [baseline]);
  const dirty = editing && dirtyText !== baselineText;
  const changes = useMemo(
    () => (editing && review ? describeChanges(baseline, state, savedDefs) : []),
    [editing, review, baseline, state, savedDefs],
  );

  // Draft: a new bill survives a reload of the tab.
  useEffect(() => {
    if (editing) return;
    try {
      if (!state.rows.some(rowTouched) && !state.head.name && !state.head.phone)
        sessionStorage.removeItem(draftKey);
      else sessionStorage.setItem(draftKey, JSON.stringify({ state, key: billKey.current }));
    } catch {
      /* Storage unavailable. */
    }
  }, [state, editing, draftKey]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    if (!editing && (event?.active ?? true) && window.matchMedia('(pointer: fine)').matches)
      scanner.current?.focus();
  }, [editing, event?.active]);

  const sum = useMemo(() => totals(state, taxBps), [state, taxBps]);
  const payment = useMemo(() => resolvePayment(state, sum.total), [state, sum.total]);
  // A bill paid in one mode keeps that box equal to the grand total while the rows change.
  useEffect(() => {
    if (!state.follow) return;
    const wanted = rupees(sum.total);
    if (state.pay[state.follow] !== wanted)
      setState((s) => (s.follow ? { ...s, pay: { ...s.pay, [s.follow]: wanted } } : s));
  }, [sum.total, state.follow, state.pay]);

  const cols = useMemo<Col[]>(() => {
    const list: Col[] = [];
    if (local.sku) list.push({ id: 'sku', kind: 'sku', label: 'SKU', width: 130 });
    list.push({ id: 'name', kind: 'name', label: 'PRODUCT NAME', width: 230 });
    for (const def of defs)
      if (def.visible)
        list.push({
          id: def.id,
          kind: 'custom',
          label: def.label,
          width: 120,
          numeric: def.type === 'number',
          type: def.type,
        });
    if (local.hsn) list.push({ id: 'hsn', kind: 'hsn', label: 'HSN', width: 90 });
    list.push({ id: 'qty', kind: 'qty', label: 'QTY', width: 70, numeric: true });
    list.push({ id: 'price', kind: 'price', label: 'PRICE', width: 100, numeric: true });
    if (local.disc)
      list.push({ id: 'disc', kind: 'disc', label: 'DISC (Rs.)', width: 100, numeric: true });
    return list;
  }, [defs, local]);
  const span = cols.length + 3;

  const patchRows = useCallback((update: (rows: Row[]) => Row[]) => {
    setReview(false);
    setState((s) => ({ ...s, rows: update(s.rows) }));
  }, []);
  const patchRow = useCallback(
    (key: string, patch: Partial<Row>) =>
      patchRows((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row))),
    [patchRows],
  );
  const patchHead = (patch: Partial<SheetState['head']>) => {
    setReview(false);
    setState((s) => ({ ...s, head: { ...s.head, ...patch } }));
  };

  /** What a catalogue hit does to a row: take its code, name, price and numbered-car setting. */
  const linkPatch = useCallback(
    (row: Row, product: BillingProduct): Partial<Row> => {
      const allocated = event?.stock.find((item) => item.product_id === product.id);
      return {
        productId: product.id,
        sku: product.sku,
        name: product.name,
        price: rupees(product.pricePaise) || '0',
        qty: row.qty.trim() || '1',
        tracked: product.serialTracking,
        stock: event ? (allocated ? allocated.taken - allocated.sold : 0) : product.available,
        serials: row.productId === product.id ? row.serials : [],
      };
    },
    [event],
  );

  const search = useCallback(
    async (term: string) => {
      const result = await request<{ items: BillingProduct[] }>(
        `/billing/products?q=${encodeURIComponent(term)}`,
      );
      return result.items
        .map((item) => {
          const allocated = event?.stock.find((row) => row.product_id === item.id);
          return event
            ? { ...item, available: allocated ? allocated.taken - allocated.sold : 0 }
            : item;
        })
        .filter((item) => !event || item.scannedSerialCode || item.available > 0 || editing);
    },
    [event, editing],
  );

  const pickQueue = useRef(Promise.resolve());
  const autoPick = useCallback(
    (key: string, quiet = false) => {
      const run = async () => {
        const row = rowsRef.current.find((r) => r.key === key);
        if (!row?.productId || !row.tracked) return;
        const need = rowQty(row) - row.serials.length;
        if (need <= 0) return;
        try {
          const used = new Set(
            rowsRef.current.flatMap((r) => r.serials.map((c) => c.toUpperCase())),
          );
          const result = await request<{ serialCodes: string[] }>(
            `/billing/products/${row.productId}/units?limit=200${event ? `&eventId=${event.id}` : ''}`,
          );
          const pick = result.serialCodes.filter((c) => !used.has(c.toUpperCase())).slice(0, need);
          if (pick.length) {
            const add = (rows: Row[]) =>
              rows.map((r) => (r.key === key ? { ...r, serials: [...r.serials, ...pick] } : r));
            // The ref is updated now so a save started right after this still sees the cars.
            rowsRef.current = add(rowsRef.current);
            setReview(false);
            setState((s) => ({ ...s, rows: add(s.rows) }));
          }
          if (pick.length < need && !quiet)
            setNotice({
              text: `Only ${pick.length} more numbered car${pick.length === 1 ? ' is' : 's are'} in stock for ${row.name}.`,
              failed: true,
            });
          else if (!quiet)
            setNotice({
              text: `${pick.length} numbered car(s) picked for ${row.name}.`,
              failed: false,
            });
        } catch (reason) {
          if (!quiet) setNotice({ text: (reason as Error).message, failed: true });
        }
      };
      // One at a time, so two rows never pick the same car.
      pickQueue.current = pickQueue.current.then(run, run);
      return pickQueue.current;
    },
    [event],
  );
  /** After a quantity is typed: drop surplus numbered cars, and (when editing) pick missing ones. */
  const settleQty = useCallback(
    (key: string) => {
      const row = rowsRef.current.find((r) => r.key === key);
      if (!row) return;
      const qty = rowQty(row);
      if (qty && row.serials.length > qty) {
        const keep = row.serials.slice(0, qty);
        rowsRef.current = rowsRef.current.map((r) => (r.key === key ? { ...r, serials: keep } : r));
        patchRow(key, { serials: keep });
      }
      if (editing) void autoPick(key, true);
    },
    [editing, autoPick, patchRow],
  );
  const autoPickAll = useCallback(async () => {
    for (const row of rowsRef.current)
      if (row.tracked && row.productId && row.serials.length < rowQty(row))
        await autoPick(row.key, true);
  }, [autoPick]);

  /** Looks a typed SKU up in the catalogue and, if it is an exact code, fills the row. */
  const resolveRow = useCallback(
    async (key: string) => {
      const row = rowsRef.current.find((r) => r.key === key);
      if (!row || row.productId || !row.sku.trim()) return;
      try {
        const items = await search(row.sku.trim());
        const exact = items.find(
          (p) => !p.scannedSerialCode && p.sku.toUpperCase() === row.sku.trim().toUpperCase(),
        );
        if (!exact) return;
        const current = rowsRef.current.find((r) => r.key === key);
        if (!current || current.productId) return;
        const patch = linkPatch(current, exact);
        // A price typed or pasted by an admin stays; otherwise the catalogue price fills in.
        if (manager && current.price.trim()) delete patch.price;
        patchRow(key, patch);
        if (editing) void autoPick(key, true);
      } catch {
        /* The row stays a typed item; the save will say if that is not allowed. */
      }
    },
    [search, linkPatch, patchRow, manager, editing, autoPick],
  );

  function pick(key: string, product: BillingProduct) {
    if (product.scannedSerialCode) {
      addScanned(product);
      return;
    }
    const row = rowsRef.current.find((r) => r.key === key);
    if (!row) return;
    patchRow(key, linkPatch(row, product));
    if (editing)
      window.setTimeout(() => {
        void autoPick(key, true);
      }, 0);
  }

  function typeText(key: string, kind: 'sku' | 'name', value: string) {
    const row = rowsRef.current.find((r) => r.key === key);
    if (!row) return;
    // Typing over a catalogue row turns it back into a free-typed row until one is picked again.
    patchRow(
      key,
      row.productId
        ? {
            [kind]: value,
            productId: null,
            tracked: false,
            serials: [],
            stock: null,
            ...(kind === 'sku' ? { name: row.name } : { sku: row.sku }),
          }
        : { [kind]: value },
    );
  }

  function addScanned(product: BillingProduct) {
    const serial = product.scannedSerialCode;
    if (!serial) return;
    const sale = invoice?.invoice_number;
    const unitState = product.scannedUnitState;
    const ownCar = editing && unitState === 'sold' && product.scannedEventId === sale;
    if (
      !ownCar &&
      (event
        ? unitState !== 'reserved' || product.scannedEventId !== event.id
        : editing && invoice?.event_id
          ? !(unitState === 'reserved' && product.scannedEventId === invoice.event_id) &&
            unitState !== 'available'
          : unitState !== 'available')
    ) {
      setNotice({
        text: event
          ? 'This car is not in this event’s available stock.'
          : `This car is ${unitState || 'unavailable'}.`,
        failed: true,
      });
      return;
    }
    if (
      rowsRef.current.some((r) => r.serials.some((c) => c.toUpperCase() === serial.toUpperCase()))
    ) {
      setNotice({ text: 'This barcode is already on the bill.', failed: true });
      return;
    }
    const existing = rowsRef.current.find((r) => r.productId === product.id);
    if (existing && existing.serials.length + 1 > 100) {
      setNotice({ text: 'At most 100 pieces on a row.', failed: true });
      return;
    }
    setNotice({
      text: `${product.name} added · ${(existing?.serials.length ?? 0) + 1} on the bill`,
      failed: false,
    });
    scans.current = [...scans.current.filter((c) => c !== serial), serial];
    setReview(false);
    setState((s) => {
      const found = s.rows.find((r) => r.productId === product.id);
      if (found) {
        const qty = Math.max(rowQty(found), found.serials.length + 1);
        return {
          ...s,
          rows: s.rows.map((r) =>
            r === found ? { ...r, qty: String(qty), serials: [...r.serials, serial] } : r,
          ),
        };
      }
      const blank = s.rows.find((r) => !rowTouched(r));
      const target = blank ?? blankRow();
      const filled: Row = {
        ...target,
        ...linkPatch(target, product),
        qty: '1',
        serials: [serial],
        tracked: true,
      };
      return {
        ...s,
        rows: blank ? s.rows.map((r) => (r === blank ? filled : r)) : [...s.rows, filled],
      };
    });
  }

  function scanUnit(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    const input = scanner.current;
    const code = input?.value.trim();
    if (!input || !code || busy) return;
    input.value = '';
    input.focus();
    setPending((n) => n + 1);
    scanQueue.current = scanQueue.current.then(async () => {
      try {
        const items = await search(code);
        const product = items.find(
          (p) => p.scannedSerialCode?.toUpperCase() === code.toUpperCase(),
        );
        if (product) addScanned(product);
        else
          setNotice({
            text: `No numbered car matches ${code}. Type a model SKU in the SKU column instead.`,
            failed: true,
          });
      } catch (reason) {
        setNotice({ text: (reason as Error).message, failed: true });
      } finally {
        setPending((n) => n - 1);
      }
    });
  }
  function undoScan() {
    const last = [...scans.current]
      .reverse()
      .find((code) => rowsRef.current.some((r) => r.serials.includes(code)));
    if (!last) return;
    scans.current = scans.current.filter((c) => c !== last);
    removeSerial(last);
    setNotice({ text: 'Last scan removed.', failed: false });
    scanner.current?.focus();
  }
  function removeSerial(code: string) {
    patchRows((rows) =>
      rows.map((row) => {
        if (!row.serials.includes(code)) return row;
        const serials = row.serials.filter((c) => c !== code);
        const complete = row.serials.length === rowQty(row);
        return {
          ...row,
          serials,
          qty: complete && rowQty(row) > 1 ? String(rowQty(row) - 1) : row.qty,
        };
      }),
    );
  }

  // Keyboard: Enter / arrows move between rows like a spreadsheet; Tab moves along the row.
  function move(event_: KeyboardEvent<HTMLElement>, row: number, col: number) {
    const delta =
      event_.key === 'Enter'
        ? event_.shiftKey
          ? -1
          : 1
        : event_.key === 'ArrowDown'
          ? 1
          : event_.key === 'ArrowUp'
            ? -1
            : 0;
    if (!delta) return;
    event_.preventDefault();
    const target = row + delta;
    if (target >= rowsRef.current.length) {
      if (linesLocked) return;
      addRow(col);
      return;
    }
    const next = document.querySelector<HTMLElement>(`[data-inv-cell="${target}:${col}"]`);
    next?.focus();
    if (next instanceof HTMLInputElement) next.select();
  }
  function addRow(focusCol = 0) {
    const row = blankRow();
    const index = rowsRef.current.length;
    patchRows((rows) => [...rows, row]);
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-inv-cell="${index}:${focusCol}"]`)?.focus(),
    );
  }

  function applyCell(row: Row, col: Col, cell: string): Row {
    const value = cell.trim();
    switch (col.kind) {
      case 'sku':
      case 'name':
        return {
          ...row,
          [col.kind]: value,
          productId: null,
          tracked: false,
          serials: [],
          stock: null,
        };
      case 'qty':
        return { ...row, qty: value.replace(/[^\d]/g, '') };
      case 'price':
        return manager ? { ...row, price: value.replace(/[₹,\s]|rs\.?/gi, '') } : row;
      case 'disc':
        return manager ? { ...row, disc: value.replace(/[₹,\s]|rs\.?/gi, '') } : row;
      case 'hsn':
        return { ...row, hsn: value.replace(/\D/g, '').slice(0, 8) };
      default:
        return { ...row, custom: { ...row.custom, [col.id]: value } };
    }
  }
  function paste(clip: ClipboardEvent<HTMLElement>, r: number, c: number) {
    const text = clip.clipboardData.getData('text');
    if (!text.includes('\t') && !text.includes('\n')) return;
    clip.preventDefault();
    if (linesLocked) return;
    const grid = parseGrid(text);
    const keys = grid.map((_, i) => rowsRef.current[r + i]?.key ?? uuid());
    patchRows((rows) => {
      const next = [...rows];
      grid.forEach((line, i) => {
        const index = r + i;
        while (next.length <= index)
          next.push({ ...blankRow(), key: keys[next.length - r] ?? uuid() });
        let row = { ...next[index] };
        line.forEach((cell, j) => {
          const col = cols[c + j];
          if (col) row = applyCell(row, col, cell);
        });
        next[index] = row;
      });
      return next;
    });
    window.setTimeout(() => keys.forEach((key) => void resolveRow(key)), 50);
  }

  // ----- payment boxes -----
  function typePay(method: keyof Pay, value: string) {
    setReview(false);
    setState((s) => ({ ...s, pay: { ...s.pay, [method]: value }, follow: null, bank: false }));
  }
  function fillBalance(method: keyof Pay) {
    setReview(false);
    setState((s) => {
      const others = (['cash', 'upi', 'card'] as const).filter((m) => m !== method);
      const rest = others.reduce((n, m) => n + toPaise(s.pay[m]), 0);
      const value = rupees(Math.max(0, sum.total - rest));
      return {
        ...s,
        pay: { ...s.pay, [method]: value },
        bank: false,
        follow: rest === 0 ? method : null,
      };
    });
  }

  const paymentProblem =
    payment.diff !== null && payment.diff !== 0
      ? `Payments add up to ${money(payment.paid)} but G. TOTAL is ${money(sum.total)} — ${money(Math.abs(payment.diff))} ${payment.diff > 0 ? 'short' : 'over'}. Fix the amounts, or clear all three boxes to leave the payment mode unspecified.`
      : '';

  // ----- saving -----
  async function submit() {
    if (busy || pending || submitting.current || locked) return;
    submitting.current = true;
    setServerError('');
    try {
      if (editing) await autoPickAll();
      const built = buildItems(
        { ...state, rows: rowsRef.current },
        {
          manager,
          event: Boolean(event ?? invoice?.event_id),
          columns: defs,
        },
      );
      const list = [...built.problems];
      for (const field of ['shipping', 'couponAmount'] as const) {
        const raw = field === 'shipping' ? state.head.shipping : state.couponAmount;
        if (!moneyOk(raw))
          list.push({
            message: `${field === 'shipping' ? 'Shipping' : 'Coupon amount'} must be an amount like 50 or 49.50.`,
          });
      }
      if (!moneyOk(state.pay.cash) || !moneyOk(state.pay.upi) || !moneyOk(state.pay.card))
        list.push({ message: 'Payment boxes must be amounts like 500 or 249.50.' });
      if (sum.discount > sum.subtotal && sum.subtotal > 0)
        list.push({ message: 'DISC is more than TOTAL. Check the discount and coupon amounts.' });
      if (paymentProblem) list.push({ message: paymentProblem });
      if (online) list.length = 0;
      setProblems(list);
      if (list.length) {
        requestAnimationFrame(() =>
          document.querySelector('.inv-problems')?.scrollIntoView({ block: 'center' }),
        );
        return;
      }
      if (editing && !review && dirty) {
        setReview(true);
        return;
      }
      setBusy(true);
      const head = state.head;
      const details = {
        customerName: head.name.trim(),
        customerPhone: head.phone.trim(),
        customerEmail: head.email.trim(),
        customerAddress: head.address.trim(),
        note: head.note.trim(),
        couponCode: state.coupon.trim(),
        shippingPaise: sum.shipping,
      };
      const pay = payment.method
        ? {
            paymentMethod: payment.method,
            ...(payment.breakdown ? { paymentBreakdown: payment.breakdown } : {}),
          }
        : {};
      if (editing && invoice) {
        const legacyMethod = !['', 'cash', 'upi', 'card', 'bank_transfer', 'split'].includes(
          invoice.payment_method,
        );
        await mutate(
          `/billing/invoices/${invoice.id}/edit`,
          {
            revisionId: billKey.current,
            expectedRevision: invoice.revision ?? 0,
            expectedTotalPaise: sum.total,
            ...(reason.trim() ? { reason: reason.trim() } : {}),
            ...(superAdmin
              ? {
                  invoiceNumber: head.invoiceNumber.trim() || undefined,
                  billDate: head.date || undefined,
                }
              : {}),
            ...(manager ? { couponDiscountPaise: sum.coupon } : {}),
            ...(online
              ? {
                  customerName: details.customerName,
                  customerPhone: details.customerPhone,
                  customerEmail: details.customerEmail,
                  customerAddress: details.customerAddress,
                  note: details.note,
                  couponCode: details.couponCode,
                }
              : {
                  ...details,
                  items: built.items,
                  ...(legacyMethod && !payment.method
                    ? {}
                    : {
                        paymentMethod: payment.method,
                        ...(payment.breakdown ? { paymentBreakdown: payment.breakdown } : {}),
                      }),
                }),
          },
          csrfToken,
        );
        ui.toast('Changes saved. A revision was recorded.');
        billKey.current = uuid();
        setReview(false);
        setReason('');
        onSaved(invoice.id);
        return;
      }
      const result = await mutate<{ invoice: { id: string } }>(
        '/billing/invoices',
        {
          channel: 'offline',
          ...details,
          ...pay,
          expectedTotalPaise: sum.total,
          ...(event ? { eventId: event.id } : {}),
          ...(superAdmin
            ? {
                ...(head.invoiceNumber.trim() ? { invoiceNumber: head.invoiceNumber.trim() } : {}),
                ...(head.date && head.date !== today ? { billDate: head.date } : {}),
              }
            : {}),
          ...(manager && sum.coupon ? { discountPaise: sum.coupon } : {}),
          items: built.items,
          idempotencyKey: billKey.current,
        },
        csrfToken,
      );
      ui.toast('Bill saved. Stock updated and queued for Tally.');
      try {
        sessionStorage.removeItem(draftKey);
      } catch {
        /* Storage unavailable. */
      }
      billKey.current = uuid();
      onSaved(result.invoice.id);
    } catch (reason_) {
      setServerError((reason_ as Error).message);
      setReview(false);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function clearBill() {
    if (rowsRef.current.some(rowTouched) && !window.confirm('Clear this unfinished bill?')) return;
    setState(emptyState());
    billKey.current = uuid();
    scans.current = [];
    setProblems([]);
    setServerError('');
    scanner.current?.focus();
  }
  function discard() {
    setState(baseline);
    setReview(false);
    setProblems([]);
    setServerError('');
  }

  // ----- columns panel -----
  function editDef(index: number, patch: Partial<SheetColumn>) {
    setDefs((list) => list.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  }
  function setLocalColumn(key: keyof LocalColumns, value: boolean) {
    const next = { ...local, [key]: value };
    setLocal(next);
    try {
      localStorage.setItem(localKey, JSON.stringify(next));
    } catch {
      /* The choice just is not remembered. */
    }
  }
  function addColumn(submission: FormEvent) {
    submission.preventDefault();
    const label = newColumn.trim().replace(/\s+/g, ' ');
    if (!label) return;
    const taken = [
      ...defs.map((d) => d.label),
      'SL NO',
      'SKU',
      'PRODUCT NAME',
      'QTY',
      'PRICE',
      'DISC',
      'DISC (Rs.)',
      'NET PRICE',
      'HSN',
    ];
    if (taken.some((t) => t.toLowerCase() === label.toLowerCase())) {
      setColumnError(`A column called “${label}” already exists. Choose another name.`);
      return;
    }
    setColumnError('');
    setDefs([...defs, { id: 'custom-' + uuid(), label, type: 'text', visible: true }]);
    setNewColumn('');
  }
  async function saveColumns() {
    const labels = defs.map((d) => d.label.trim().replace(/\s+/g, ' ').toLowerCase());
    if (defs.some((d) => !d.label.trim()) || new Set(labels).size !== labels.length) {
      setColumnError('Give each column a different, non-empty name.');
      return;
    }
    try {
      const saved = await send<{ columns: SheetColumn[] }>(
        'PUT',
        '/billing/sheet-columns',
        { columns: defs.map((d) => ({ ...d, label: d.label.trim() })) },
        csrfToken,
      );
      setDefs(saved.columns);
      setSavedDefs(saved.columns);
      setColumnError('');
      ui.toast('Columns saved.');
    } catch (reason_) {
      setColumnError((reason_ as Error).message);
    }
  }
  const columnsDirty = JSON.stringify(defs) !== JSON.stringify(savedDefs);

  const disabledAll = busy || locked;
  const rowsDisabled = disabledAll || linesLocked;
  const needCars = state.rows.filter(
    (row) => row.tracked && row.productId && row.serials.length < rowQty(row),
  );
  const filledRows = state.rows.filter(rowTouched).length;
  const headDisabled = disabledAll;

  const sumColspan = 2;
  return (
    <section
      className={`inv-sheet ${editing ? 'is-edit' : 'is-new'}`}
      aria-label={editing ? `Invoice ${invoice?.invoice_number}` : 'New invoice'}
    >
      {editing && (
        <div className="inv-unsaved" role="status" aria-live="polite">
          <span>
            {locked
              ? 'This bill is from an earlier date. Only the super admin can change it.'
              : online
                ? 'From an online order: the items and payment follow the order. Customer details, number, date and note can be changed.'
                : dirty
                  ? 'You have unsaved changes to this bill.'
                  : superAdmin
                    ? 'Every field is editable. Each save is kept as a revision.'
                    : 'You can edit this bill today. Each save is kept as a revision.'}
          </span>
          {dirty && (
            <span className="inv-unsaved-actions">
              <button type="button" className="btn btn-small" onClick={discard} disabled={busy}>
                Discard
              </button>
              <button
                type="button"
                className="btn btn-primary btn-small"
                onClick={() => void submit()}
                disabled={busy}
              >
                Review changes
              </button>
            </span>
          )}
        </div>
      )}
      {!editing && (
        <form className="inv-scan" onSubmit={scanUnit}>
          <label htmlFor="inv-serial">{event ? 'Scan a car to sell' : 'Scan barcode'}</label>
          <div className="inv-scan-controls">
            <div className="inv-scan-field">
              <Barcode size={20} aria-hidden="true" />
              <input
                id="inv-serial"
                ref={scanner}
                maxLength={80}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                enterKeyHint="go"
                readOnly={busy}
                placeholder="Scan or type a car’s serial, then Enter"
              />
            </div>
            <button className="btn" disabled={busy}>
              Add barcode
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy || pending > 0 || !state.rows.some((r) => r.serials.length)}
              onClick={undoScan}
            >
              <Undo2 size={14} /> Undo last scan
            </button>
          </div>
          <p
            className={notice.failed ? 'form-error inv-feedback' : 'muted inv-feedback'}
            role="status"
          >
            {pending
              ? `Adding ${pending === 1 ? 'item' : `${pending} items`}…`
              : notice.text ||
                'Scanning fills the next empty row. You can also type a SKU or product name straight into the table.'}
          </p>
        </form>
      )}
      {editing && notice.text && (
        <p
          className={notice.failed ? 'form-error inv-feedback' : 'muted inv-feedback'}
          role="status"
        >
          {notice.text}
        </p>
      )}

      <div className="inv-page">
        <div className="inv-row2">
          <label className="inv-box">
            <span>INVOICE NO :</span>
            <input
              aria-label="Invoice number"
              value={state.head.invoiceNumber}
              disabled={headDisabled || (editing ? !superAdmin : !superAdmin)}
              placeholder={editing ? '' : 'Auto'}
              maxLength={40}
              title={
                superAdmin
                  ? 'Leave blank on a new bill to number it automatically'
                  : 'Numbered automatically'
              }
              onChange={(e) => patchHead({ invoiceNumber: e.target.value })}
            />
          </label>
          <label className="inv-box">
            <span>DATE :</span>
            <input
              aria-label="Bill date"
              type="date"
              value={state.head.date}
              disabled={headDisabled || !superAdmin}
              title={superAdmin ? undefined : 'Bills are dated today'}
              onChange={(e) => patchHead({ date: e.target.value })}
            />
          </label>
        </div>
        <label className="inv-box inv-wide">
          <span>NAME :</span>
          <input
            aria-label="Customer name"
            value={state.head.name}
            disabled={headDisabled}
            maxLength={200}
            placeholder="Walk-in customer"
            onChange={(e) => patchHead({ name: e.target.value })}
          />
        </label>
        <label className="inv-box inv-wide">
          <span>MOB NUM :</span>
          <input
            aria-label="Mobile number"
            type="tel"
            inputMode="tel"
            value={state.head.phone}
            disabled={headDisabled}
            maxLength={30}
            onChange={(e) => patchHead({ phone: e.target.value })}
          />
        </label>
        <details className="inv-more">
          <summary>More details (email, address, note, shipping)</summary>
          <div className="inv-more-grid">
            <label>
              Email
              <input
                type="email"
                value={state.head.email}
                disabled={headDisabled}
                maxLength={320}
                onChange={(e) => patchHead({ email: e.target.value })}
              />
            </label>
            <label>
              Shipping (₹)
              <input
                inputMode="decimal"
                value={state.head.shipping}
                disabled={headDisabled || linesLocked}
                onChange={(e) => patchHead({ shipping: e.target.value })}
              />
            </label>
            <label className="inv-more-wide">
              Address
              <input
                value={state.head.address}
                disabled={headDisabled}
                maxLength={500}
                onChange={(e) => patchHead({ address: e.target.value })}
              />
            </label>
            <label className="inv-more-wide">
              Note
              <input
                value={state.head.note}
                disabled={headDisabled}
                maxLength={500}
                placeholder="Printed on the bill"
                onChange={(e) => patchHead({ note: e.target.value })}
              />
            </label>
          </div>
        </details>

        <div className="inv-grid-bar">
          <span className="muted">
            {filledRows} {filledRows === 1 ? 'line' : 'lines'} · {sum.pieces} pieces. Click a cell
            and type, or paste a block copied from Excel. Enter moves down.
          </span>
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={panel}
            onClick={() => setPanel(!panel)}
          >
            <Columns3 size={15} /> Columns
          </button>
        </div>
        {panel && (
          <div className="inv-columns" role="group" aria-label="Sheet columns">
            <div className="inv-columns-head">
              <b>Columns</b>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close columns"
                onClick={() => setPanel(false)}
              >
                <X size={16} />
              </button>
            </div>
            <ul>
              {(['sku', 'hsn', 'disc'] as const).map((key) => (
                <li key={key}>
                  <input
                    type="checkbox"
                    aria-label={`Show ${builtIn[key]}`}
                    checked={local[key]}
                    onChange={(e) => setLocalColumn(key, e.target.checked)}
                  />
                  <span className="inv-col-name">{builtIn[key]}</span>
                  <span className="inv-col-type">built in</span>
                </li>
              ))}
              {defs.map((def, index) => (
                <li key={def.id}>
                  <input
                    type="checkbox"
                    aria-label={`Show ${def.label}`}
                    checked={def.visible}
                    disabled={!manager}
                    onChange={(e) => editDef(index, { visible: e.target.checked })}
                  />
                  <input
                    aria-label={`Heading ${def.label}`}
                    value={def.label}
                    disabled={!manager}
                    maxLength={60}
                    onChange={(e) => editDef(index, { label: e.target.value })}
                  />
                  <select
                    aria-label={`Type of ${def.label}`}
                    value={def.type}
                    disabled={!manager}
                    onChange={(e) =>
                      editDef(index, { type: e.target.value as SheetColumn['type'] })
                    }
                  >
                    <option value="text">text</option>
                    <option value="number">number</option>
                    <option value="date">date</option>
                  </select>
                  {manager && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Delete column ${def.label}`}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Delete the “${def.label}” column? Its values are removed from every bill.`,
                          )
                        )
                          setDefs(defs.filter((d) => d.id !== def.id));
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {manager ? (
              <form className="inv-columns-add" onSubmit={addColumn}>
                <input
                  aria-label="New column name"
                  placeholder="New column, e.g. Colour, Warranty"
                  value={newColumn}
                  maxLength={60}
                  onChange={(e) => setNewColumn(e.target.value)}
                />
                <button className="btn btn-small" disabled={!newColumn.trim()}>
                  <Plus size={15} /> Add column
                </button>
              </form>
            ) : (
              <p className="muted">Only an admin can add, rename or delete columns.</p>
            )}
            {columnError && (
              <p role="alert" className="form-error">
                {columnError}
              </p>
            )}
            {manager && (
              <div className="inv-columns-foot">
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={!columnsDirty}
                  onClick={() => {
                    setDefs(savedDefs);
                    setColumnError('');
                  }}
                >
                  Undo column changes
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-small"
                  disabled={!columnsDirty}
                  onClick={() => void saveColumns()}
                >
                  Save columns
                </button>
              </div>
            )}
          </div>
        )}

        <div className="inv-table-wrap">
          <table className="inv-table">
            <thead>
              <tr>
                <th className="inv-sl">SL NO</th>
                {cols.map((c) => (
                  <th key={c.id} style={{ minWidth: c.width }} className={c.numeric ? 'num' : ''}>
                    {c.label}
                  </th>
                ))}
                <th className="num inv-net">NET PRICE</th>
                <th className="inv-rowact">
                  <span className="inv-sr">Row actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {state.rows.map((row, r) => {
                const amounts = rowAmounts(row);
                const filled = rowTouched(row);
                const needs = !rowsDisabled && row.tracked && row.serials.length < rowQty(row);
                const lineBad =
                  filled &&
                  (!hasItem(row) || (!row.productId && !row.price.trim() && hasItem(row)));
                return (
                  <RowView
                    key={row.key}
                    row={row}
                    r={r}
                    cols={cols}
                    span={span}
                    amounts={amounts}
                    filled={filled}
                    needs={needs}
                    bad={Boolean(lineBad)}
                    manager={manager}
                    disabled={rowsDisabled}
                    event={Boolean(event)}
                    onText={typeText}
                    onPatch={patchRow}
                    onPick={pick}
                    search={search}
                    onKeyDown={move}
                    onPaste={paste}
                    onBlurSku={(key) => void resolveRow(key)}
                    onQtyBlur={settleQty}
                    onAutoPick={(key) => void autoPick(key)}
                    onRemoveSerial={removeSerial}
                    onRemove={(key) => patchRows((rows) => rows.filter((x) => x.key !== key))}
                  />
                );
              })}
            </tbody>
            <tfoot>
              <tr className="inv-sum">
                <td colSpan={span - sumColspan - 2} className="inv-sum-gap" />
                <th colSpan={sumColspan} scope="row">
                  TOTAL
                </th>
                <td className="num" data-testid="inv-total">
                  {money(sum.subtotal)}
                </td>
                <td />
              </tr>
              <tr className="inv-sum">
                <td colSpan={span - sumColspan - 2} className="inv-sum-gap">
                  {sum.discount > 0 && (
                    <small className="muted">
                      Row discounts {money(sum.rowDiscount)}
                      {sum.coupon > 0 ? ` + coupon ${money(sum.coupon)}` : ''}
                    </small>
                  )}
                </td>
                <th colSpan={sumColspan} scope="row">
                  DISC
                </th>
                <td className="num" data-testid="inv-disc">
                  {sum.discount > 0 ? '−' + money(sum.discount) : money(0)}
                </td>
                <td />
              </tr>
              {sum.tax > 0 && (
                <tr className="inv-sum">
                  <td colSpan={span - sumColspan - 2} className="inv-sum-gap" />
                  <th colSpan={sumColspan} scope="row">
                    TAX ({taxBps / 100}%)
                  </th>
                  <td className="num">{money(sum.tax)}</td>
                  <td />
                </tr>
              )}
              {sum.shipping > 0 && (
                <tr className="inv-sum">
                  <td colSpan={span - sumColspan - 2} className="inv-sum-gap" />
                  <th colSpan={sumColspan} scope="row">
                    SHIPPING
                  </th>
                  <td className="num">{money(sum.shipping)}</td>
                  <td />
                </tr>
              )}
              <tr className="inv-sum inv-grand">
                <td colSpan={span - sumColspan - 2} className="inv-sum-gap" />
                <th colSpan={sumColspan} scope="row">
                  G. TOTAL
                </th>
                <td className="num" data-testid="inv-grand">
                  {money(sum.total)}
                </td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        <div className="inv-grid-foot">
          <button
            type="button"
            className="btn btn-small"
            disabled={rowsDisabled}
            onClick={() => addRow()}
          >
            <Plus size={15} /> Add row
          </button>
          {!editing && needCars.length > 0 && (
            <button
              type="button"
              className="btn btn-small"
              disabled={busy}
              onClick={() => void autoPickAll()}
            >
              Auto-pick the missing numbered cars
            </button>
          )}
          <span className="muted">
            {manager
              ? 'A SKU that is not in the catalogue becomes a typed item: give it a name and price.'
              : 'Pick products from the catalogue; prices follow the catalogue.'}
          </span>
        </div>

        <div className="inv-coupon">
          <span className="inv-label">COUPON</span>
          <input
            className="inv-boxed"
            aria-label="Coupon"
            value={state.coupon}
            disabled={headDisabled || online}
            maxLength={80}
            placeholder="Coupon code or note"
            onChange={(e) => {
              setReview(false);
              setState((s) => ({ ...s, coupon: e.target.value }));
            }}
          />
          <label className="inv-coupon-amount">
            <span className="inv-sr">Coupon discount in rupees</span>
            <span aria-hidden="true">₹ off</span>
            <input
              aria-label="Coupon discount (Rs.)"
              inputMode="decimal"
              className={moneyOk(state.couponAmount) ? '' : 'is-bad'}
              value={state.couponAmount}
              disabled={headDisabled || !manager || linesLocked}
              title={manager ? undefined : 'Only an admin can give a discount'}
              onChange={(e) => {
                setReview(false);
                setState((s) => ({ ...s, couponAmount: e.target.value }));
              }}
            />
          </label>
        </div>

        <div className="inv-pay">
          <span className="inv-label">PAYMENT</span>
          <div className="inv-pay-boxes">
            {(['cash', 'upi', 'card'] as const).map((method) => (
              <label key={method} className="inv-box inv-pay-box">
                <span>{method.toUpperCase()}</span>
                <input
                  aria-label={`${method.toUpperCase()} amount`}
                  inputMode="decimal"
                  className={moneyOk(state.pay[method]) ? '' : 'is-bad'}
                  value={state.pay[method]}
                  disabled={headDisabled || online}
                  placeholder="0"
                  onChange={(e) => typePay(method, e.target.value)}
                />
                <button
                  type="button"
                  className="inv-fill"
                  disabled={headDisabled || online}
                  title={`Put the balance in ${method.toUpperCase()}`}
                  aria-label={`Put the balance in ${method.toUpperCase()}`}
                  onClick={() => fillBalance(method)}
                >
                  ↵ rest
                </button>
              </label>
            ))}
          </div>
          <p
            className={paymentProblem ? 'form-error inv-pay-note' : 'muted inv-pay-note'}
            role="status"
          >
            {online
              ? `Paid online (${invoice?.payment_method}). Payment follows the order.`
              : paymentProblem ||
                (payment.diff === 0
                  ? `Payments match G. TOTAL (${money(sum.total)}).`
                  : state.bank
                    ? 'Bank transfer for the whole bill.'
                    : 'Leave all three blank if the payment mode is not known. Amounts you enter must add up to G. TOTAL.')}
            {!online && paymentProblem && (
              <span className="inv-fixes">
                {' '}
                Put the balance in
                {(['cash', 'upi', 'card'] as const).map((method) => (
                  <button
                    key={method}
                    type="button"
                    className="inv-linkbtn"
                    disabled={headDisabled}
                    onClick={() => fillBalance(method)}
                  >
                    {method.toUpperCase()}
                  </button>
                ))}
              </span>
            )}
            {!online && !state.bank && payment.diff === null && (
              <button
                type="button"
                className="inv-linkbtn"
                disabled={headDisabled}
                onClick={() => setState((s) => ({ ...s, bank: true }))}
              >
                Mark as bank transfer
              </button>
            )}
            {!online && state.bank && (
              <button
                type="button"
                className="inv-linkbtn"
                onClick={() => setState((s) => ({ ...s, bank: false }))}
              >
                Undo
              </button>
            )}
            {event &&
              payment.diff === null &&
              ' On an event bill, a blank payment is recorded as cash.'}
          </p>
        </div>

        {(problems.length > 0 || serverError) && (
          <div className="inv-problems form-error" role="alert">
            {serverError && <p>{serverError}</p>}
            {problems.length > 0 && (
              <ul>
                {problems.map((p, i) => (
                  <li key={i}>{p.message}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {review && (
          <div className="inv-review" role="region" aria-label="Review changes">
            <div>
              <b>
                Save {changes.length} {changes.length === 1 ? 'change' : 'changes'} to{' '}
                {invoice?.invoice_number}?
              </b>
              <ul>
                {changes.slice(0, 40).map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
                {changes.length > 40 && <li>…and {changes.length - 40} more</li>}
                <li>
                  G. TOTAL {money(invoice?.total_paise ?? 0)} → <b>{money(sum.total)}</b>
                </li>
              </ul>
              <small>
                The earlier version is kept in the revision history. Numbered cars that move on or
                off the bill return to or leave stock automatically.
              </small>
              <label className="inv-reason">
                Reason (optional)
                <input
                  value={reason}
                  maxLength={500}
                  placeholder="e.g. Customer changed the model"
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
            </div>
            <div className="inv-review-actions">
              <button type="button" className="btn btn-small" onClick={() => setReview(false)}>
                Keep editing
              </button>
              <button
                type="button"
                className="btn btn-primary btn-small"
                disabled={busy}
                onClick={() => void submit()}
              >
                {busy ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          </div>
        )}

        <div className="inv-actions">
          {!editing && (
            <button
              type="button"
              className="btn inv-clear"
              onClick={clearBill}
              disabled={busy || pending > 0}
            >
              Clear bill
            </button>
          )}
          <button type="button" className="btn inv-big" onClick={() => window.print()}>
            <Printer size={18} /> PRINT
          </button>
          <button
            type="button"
            className="btn btn-primary inv-big"
            disabled={busy || pending > 0 || locked || (editing && !dirty && !review)}
            onClick={() => void submit()}
          >
            {busy ? 'SAVING…' : 'SUBMIT'}
          </button>
        </div>
        {editing && !dirty && !locked && (
          <p className="muted inv-actions-note">
            Change any cell, then SUBMIT to record a revision.
          </p>
        )}
      </div>
    </section>
  );
}

type RowViewProps = {
  row: Row;
  r: number;
  cols: Col[];
  span: number;
  amounts: ReturnType<typeof rowAmounts>;
  filled: boolean;
  needs: boolean;
  bad: boolean;
  manager: boolean;
  disabled: boolean;
  event: boolean;
  onText: (key: string, kind: 'sku' | 'name', value: string) => void;
  onPatch: (key: string, patch: Partial<Row>) => void;
  onPick: (key: string, product: BillingProduct) => void;
  search: (term: string) => Promise<BillingProduct[]>;
  onKeyDown: (event: KeyboardEvent<HTMLElement>, row: number, col: number) => void;
  onPaste: (event: ClipboardEvent<HTMLElement>, row: number, col: number) => void;
  onBlurSku: (key: string) => void;
  onQtyBlur: (key: string) => void;
  onAutoPick: (key: string) => void;
  onRemoveSerial: (code: string) => void;
  onRemove: (key: string) => void;
};

function RowView(p: RowViewProps) {
  const { row, r, cols, amounts, filled } = p;
  const quantity = rowQty(row);
  return (
    <>
      <tr className={`inv-line${filled ? '' : ' is-blank'}${p.bad ? ' is-bad' : ''}`}>
        <td className="inv-sl">{r + 1}</td>
        {cols.map((c, ci) => {
          const common = {
            'data-inv-cell': `${r}:${ci}`,
            'aria-label': `Row ${r + 1} ${c.label}`,
            disabled: p.disabled,
            onKeyDown: (e: KeyboardEvent<HTMLElement>) => p.onKeyDown(e, r, ci),
            onPaste: (e: ClipboardEvent<HTMLElement>) => p.onPaste(e, r, ci),
          };
          if (c.kind === 'sku' || c.kind === 'name')
            return (
              <td key={c.id} className={row.productId ? 'is-linked' : ''}>
                <LookupInput
                  {...common}
                  value={c.kind === 'sku' ? row.sku : row.name}
                  placeholder={
                    r === 0 ? (c.kind === 'sku' ? 'Type a SKU' : 'or search by name') : ''
                  }
                  linked={Boolean(row.productId)}
                  search={p.search}
                  onText={(value) => p.onText(row.key, c.kind as 'sku' | 'name', value)}
                  onPick={(product) => p.onPick(row.key, product)}
                  onBlurText={() => c.kind === 'sku' && p.onBlurSku(row.key)}
                />
              </td>
            );
          const value =
            c.kind === 'qty'
              ? row.qty
              : c.kind === 'price'
                ? row.price
                : c.kind === 'disc'
                  ? row.disc
                  : c.kind === 'hsn'
                    ? row.hsn
                    : (row.custom[c.id] ?? '');
          const readOnly = (c.kind === 'price' || c.kind === 'disc') && !p.manager;
          const invalid = (c.kind === 'price' || c.kind === 'disc') && !moneyOk(value);
          return (
            <td key={c.id} className={c.numeric ? 'num' : ''}>
              <input
                {...common}
                disabled={p.disabled || readOnly}
                type={c.type === 'date' ? 'date' : 'text'}
                inputMode={c.numeric ? 'decimal' : undefined}
                className={`${c.numeric ? 'num' : ''}${invalid ? ' is-bad' : ''}`}
                value={value}
                placeholder={c.kind === 'qty' && hasItem(row) ? '1' : ''}
                title={readOnly ? 'Only an admin can change prices and discounts' : undefined}
                onBlur={c.kind === 'qty' ? () => p.onQtyBlur(row.key) : undefined}
                onChange={(e) => {
                  const next = e.target.value;
                  if (c.kind === 'qty') p.onPatch(row.key, { qty: next.replace(/[^\d]/g, '') });
                  else if (c.kind === 'price') p.onPatch(row.key, { price: next });
                  else if (c.kind === 'disc') p.onPatch(row.key, { disc: next });
                  else if (c.kind === 'hsn')
                    p.onPatch(row.key, { hsn: next.replace(/\D/g, '').slice(0, 8) });
                  else p.onPatch(row.key, { custom: { ...row.custom, [c.id]: next } });
                }}
              />
            </td>
          );
        })}
        <td className="num inv-net" data-testid="inv-net">
          {filled && quantity ? money(amounts.net) : ''}
        </td>
        <td className="inv-rowact">
          <button
            type="button"
            className="icon-btn"
            aria-label={`Remove row ${r + 1}`}
            title="Remove this row"
            disabled={p.disabled}
            onClick={() => p.onRemove(row.key)}
          >
            <X size={15} />
          </button>
        </td>
      </tr>
      {row.productId && row.tracked && (!p.disabled || row.serials.length > 0) && (
        <tr className={`inv-units${p.needs ? ' needs' : ''}`}>
          <td />
          <td colSpan={p.span - 1}>
            <span className="inv-units-label">
              Numbered cars {row.serials.length} of {quantity}
            </span>
            {row.serials.map((code) => (
              <button
                key={code}
                type="button"
                className="btn btn-small inv-chip"
                disabled={p.disabled}
                aria-label={`Remove ${code}`}
                onClick={() => p.onRemoveSerial(code)}
              >
                {code} <Trash2 size={12} />
              </button>
            ))}
            {p.needs && (
              <>
                <span className="inv-units-need">
                  {p.event ? 'Scan' : 'Scan'} {quantity - row.serials.length} more with the barcode
                  box, or
                </span>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={p.disabled}
                  onClick={() => p.onAutoPick(row.key)}
                >
                  Auto-pick {quantity - row.serials.length}
                </button>
              </>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

type LookupProps = {
  value: string;
  placeholder: string;
  linked: boolean;
  search: (term: string) => Promise<BillingProduct[]>;
  onText: (value: string) => void;
  onPick: (product: BillingProduct) => void;
  onBlurText: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLElement>) => void;
  disabled: boolean;
  'aria-label': string;
  'data-inv-cell': string;
};

/** A text cell that suggests catalogue products by SKU or name while you type. */
function LookupInput(props: LookupProps) {
  const { value, search, onText, onPick, onKeyDown, onBlurText, linked, ...rest } = props;
  const [items, setItems] = useState<BillingProduct[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const [box, setBox] = useState<{ top: number; left: number; width: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const typed = useRef(false);
  const listId = useRef('inv-list-' + uuid()).current;

  useEffect(() => {
    const term = value.trim();
    if (!focused || !typed.current || !term || linked) {
      setItems([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const found = await search(term);
        if (controller.signal.aborted) return;
        setItems(found);
        setActive(0);
        setOpen(found.length > 0);
      } catch {
        if (!controller.signal.aborted) setItems([]);
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [value, focused, linked, search]);

  useLayoutEffect(() => {
    if (!open || !input.current) return;
    const rect = input.current.getBoundingClientRect();
    setBox({ top: rect.bottom + 2, left: rect.left, width: Math.max(rect.width, 300) });
    const close = () => setOpen(false);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open, items]);

  function choose(product: BillingProduct) {
    typed.current = false;
    setOpen(false);
    setItems([]);
    onPick(product);
  }
  return (
    <>
      <input
        {...rest}
        ref={input}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        value={value}
        title={linked ? 'From the catalogue. Type to search for a different product.' : undefined}
        className={linked ? 'is-linked' : ''}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          window.setTimeout(() => setOpen(false), 120);
          onBlurText();
        }}
        onChange={(e) => {
          typed.current = true;
          onText(e.target.value);
        }}
        onKeyDown={(e) => {
          if (open && items.length) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
              return;
            }
            if (e.key === 'Enter') {
              e.preventDefault();
              const exact = items.find(
                (p) => !p.scannedSerialCode && p.sku.toUpperCase() === value.trim().toUpperCase(),
              );
              choose(exact ?? items[active] ?? items[0]);
              return;
            }
            if (e.key === 'Escape') {
              setOpen(false);
              return;
            }
          }
          onKeyDown(e);
        }}
      />
      {open && box && (
        <ul
          id={listId}
          role="listbox"
          className="inv-suggest"
          style={{ top: box.top, left: box.left, width: box.width }}
        >
          {items.map((product, index) => (
            <li
              key={product.id + (product.scannedSerialCode ?? '')}
              role="option"
              aria-selected={index === active}
              className={index === active ? 'is-active' : ''}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(product);
              }}
              onMouseEnter={() => setActive(index)}
            >
              <b>{product.name}</b>
              <small>
                {product.scannedSerialCode ? `Car ${product.scannedSerialCode}` : product.sku} ·{' '}
                {money(product.pricePaise)} ·{' '}
                {product.scannedSerialCode
                  ? (product.scannedUnitState ?? '')
                  : `${product.available} in stock`}
              </small>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
