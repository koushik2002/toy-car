import {
  useEffect,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Link } from 'react-router-dom';
import { Columns3, Lock, PencilLine, Search } from 'lucide-react';
import { money, send } from '../api';
import { Empty, ErrorPanel, useUI } from '../ui';
import { useRole } from './shared';
import { paymentModes, suggestName, toIsoDate, type PaymentMode } from './PurchaseSheet';
import {
  ColumnsPanel,
  customProblem,
  isCustom,
  plainLabel,
  usePurchaseColumns,
  type PurchaseColumn,
} from './purchaseColumns';
import './products.css';
import './purchases.css';

type Line = {
  id: string;
  sku: string;
  name: string;
  quantity: number | null;
  purchase_price_paise: number | null;
  sticker_price_paise: number | null;
  selling_price_paise: number | null;
  custom_fields?: Record<string, string>;
};
export type Purchase = {
  id: string;
  name?: string | null;
  supplier: string | null;
  invoice_reference: string | null;
  purchase_date: string;
  record_only: boolean;
  paid_paise?: number | null;
  payment_mode?: PaymentMode | null;
  items: Line[];
};
type HeaderField =
  'name' | 'purchaseDate' | 'supplier' | 'invoiceReference' | 'paidPaise' | 'paymentMode';
type Drafts = {
  purchases: Record<string, Partial<Record<HeaderField, string>>>;
  lines: Record<string, Record<string, string>>;
};

const dash = <span className="pg-muted">—</span>;
const titleOf = (p: Purchase) =>
  p.name || suggestName(p.purchase_date, p.supplier, p.items[0]?.name);
const dayHeading = (date: string) => {
  const day = new Date(`${date}T00:00:00Z`);
  const part = (options: Intl.DateTimeFormatOptions) =>
    day.toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' });
  return `${part({ weekday: 'long' })}, ${part({ day: 'numeric', month: 'long', year: 'numeric' })}`;
};
/** Prices saved as 0 or left out are shown as missing rather than free. */
const shownPrice = (paise: number | null) => (paise ? money(paise) : dash);
const lineCost = (i: Line) =>
  i.purchase_price_paise === null || i.quantity === null
    ? null
    : i.purchase_price_paise * i.quantity;
const rupees = (paise: number | null) => (paise === null ? '' : String(paise / 100));
const priceKeys = {
  cost: 'purchasePricePaise',
  sticker: 'stickerPricePaise',
  price: 'sellingPricePaise',
} as const;
const linePaise = (line: Line, key: keyof typeof priceKeys) =>
  key === 'cost'
    ? line.purchase_price_paise
    : key === 'sticker'
      ? line.sticker_price_paise
      : line.selling_price_paise;
const headerValue = (p: Purchase, field: HeaderField) =>
  field === 'name'
    ? (p.name ?? '')
    : field === 'purchaseDate'
      ? p.purchase_date
      : field === 'supplier'
        ? (p.supplier ?? '')
        : field === 'paidPaise'
          ? rupees(p.paid_paise ?? null)
          : field === 'paymentMode'
            ? (p.payment_mode ?? '')
            : (p.invoice_reference ?? '');
/** The value the server holds for a header field, used as the stale-edit check. */
const serverValue = (p: Purchase, field: HeaderField) =>
  field === 'paidPaise'
    ? (p.paid_paise ?? null)
    : field === 'paymentMode'
      ? (p.payment_mode ?? null)
      : headerValue(p, field);
// A sticker or selling price of 0 means "not set", so it edits as an empty cell.
const lineValue = (line: Line, key: string) =>
  key in priceKeys
    ? key !== 'cost' && !linePaise(line, key as keyof typeof priceKeys)
      ? ''
      : rupees(linePaise(line, key as keyof typeof priceKeys))
    : (line.custom_fields?.[key] ?? '');
/** History columns that belong to a purchase line, in the saved order. */
const lineColumns = new Set(['sku', 'quantity', 'cost', 'sticker', 'price', 'costTotal']);
const editableColumns = new Set(['cost', 'sticker', 'price']);
const lockTip = 'Stock changes go through counts';

/** Click-to-edit text: Enter or leaving saves, Escape cancels. Shows a short error in place. */
function InlineEdit({
  value,
  shown,
  label,
  type = 'text',
  maxLength,
  check,
  save,
  className = '',
}: {
  value: string;
  shown: ReactNode;
  label: string;
  type?: 'text' | 'number' | 'date';
  maxLength: number;
  check?: (next: string) => string;
  save: (next: string) => Promise<void>;
  className?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'error'>('idle');
  const [message, setMessage] = useState('');
  async function commit(next: string) {
    setDraft(null);
    if (next.trim() === value) return;
    const problem = check?.(next) ?? '';
    if (problem) {
      setState('error');
      setMessage(problem);
      return;
    }
    setState('saving');
    try {
      await save(next.trim());
      setState('idle');
      setMessage('');
    } catch (error) {
      setState('error');
      setMessage((error as Error).message);
    }
  }
  const tone = `${state === 'error' ? 'pg-bad' : ''} ${state === 'saving' ? 'pg-saving' : ''}`;
  if (draft !== null)
    return (
      <span className={`pg-inline ${className} ${tone}`}>
        <input
          autoFocus
          aria-label={label}
          type={type === 'date' ? 'date' : 'text'}
          inputMode={type === 'number' ? 'decimal' : undefined}
          maxLength={maxLength}
          value={draft}
          onFocus={(event) => event.target.select()}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={(event) => void commit(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              event.currentTarget.blur();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setDraft(null);
            }
          }}
        />
      </span>
    );
  return (
    <span className={`pg-inline ${className} ${tone}`} title={message || undefined}>
      <button
        type="button"
        className="pg-cellbtn"
        aria-label={`Edit ${label}${value ? `: ${value}` : ''}`}
        onClick={() => {
          setState('idle');
          setDraft(value);
        }}
      >
        {shown}
      </button>
      {state === 'error' && <small className="pg-cellmsg">{message}</small>}
    </span>
  );
}

/**
 * Purchase history grouped by day. Managers rename purchases and fill custom cells one at a
 * time; a super admin can switch on Edit to correct saved purchases spreadsheet-style.
 */
export function PurchaseHistory({
  items,
  error,
  reload,
  onChange,
}: {
  items: Purchase[] | undefined;
  error: Error | undefined;
  reload: () => Promise<void>;
  onChange: (change: (p: Purchase) => Purchase) => void;
}) {
  const { csrfToken, superAdmin } = useRole();
  const { toast } = useUI();
  const columns = usePurchaseColumns();
  const [query, setQuery] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [configure, setConfigure] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Drafts>({ purchases: {}, lines: {} });
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);
  const changeCount =
    Object.values(drafts.purchases).reduce((n, d) => n + Object.keys(d).length, 0) +
    Object.values(drafts.lines).reduce((n, d) => n + Object.keys(d).length, 0);
  useEffect(() => {
    if (!changeCount) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changeCount]);

  async function rename(p: Purchase, next: string) {
    const result = await send<{ name: string | null }>(
      'PATCH',
      `/admin/supplier-receipts/${p.id}`,
      { name: next, previous: { name: p.name ?? '' } },
      csrfToken,
    );
    onChange((entry) => (entry.id === p.id ? { ...entry, name: result.name } : entry));
  }
  async function saveField(line: Line, column: PurchaseColumn, next: string) {
    const result = await send<{ customFields: Record<string, string> }>(
      'PATCH',
      `/admin/supplier-receipts/items/${line.id}`,
      {
        customFields: { [column.id]: next },
        previous: { customFields: { [column.id]: line.custom_fields?.[column.id] ?? '' } },
      },
      csrfToken,
    );
    onChange((p) => ({
      ...p,
      items: p.items.map((i) =>
        i.id === line.id ? { ...i, custom_fields: result.customFields } : i,
      ),
    }));
  }

  // ---- Edit mode drafts -------------------------------------------------------------------
  const byId = new Map((items ?? []).map((p) => [p.id, p]));
  const lineById = new Map((items ?? []).flatMap((p) => p.items.map((i) => [i.id, i] as const)));
  function setHeader(p: Purchase, field: HeaderField, value: string) {
    setDrafts((old) => {
      const next = { ...old.purchases[p.id] };
      if (value === headerValue(p, field)) delete next[field];
      else next[field] = value;
      return { ...old, purchases: { ...old.purchases, [p.id]: next } };
    });
  }
  function setLineCells(cells: [Line, string, string][]) {
    setDrafts((old) => {
      const lines = { ...old.lines };
      for (const [line, key, value] of cells) {
        const next = { ...lines[line.id] };
        if (value.trim() === lineValue(line, key)) delete next[key];
        else next[key] = value;
        lines[line.id] = next;
      }
      return { ...old, lines };
    });
  }
  const draftHeader = (p: Purchase, field: HeaderField) =>
    drafts.purchases[p.id]?.[field] ?? headerValue(p, field);
  const draftLine = (line: Line, key: string) =>
    drafts.lines[line.id]?.[key] ?? lineValue(line, key);
  const isChanged = (line: Line, key: string) => drafts.lines[line.id]?.[key] !== undefined;

  async function saveEdits() {
    setSaveError('');
    const problems: string[] = [];
    const purchases = Object.entries(drafts.purchases).flatMap(([id, fields]) => {
      const p = byId.get(id);
      if (!p || !Object.keys(fields).length) return [];
      const changes: Record<string, string | number | null> = {};
      const previous: Record<string, string | number | null> = {};
      for (const [field, value] of Object.entries(fields) as [HeaderField, string][]) {
        let next: string | number | null = value.trim();
        if (field === 'purchaseDate' && next) {
          next = toIsoDate(next);
          if (!next) problems.push(`${titleOf(p)}: use a date like 19/12/2026`);
        }
        if (field === 'paidPaise') {
          const text = next.replace(/[₹,\s]/g, '');
          if (text && !/^\d{1,8}(\.\d{1,2})?$/.test(text))
            problems.push(`${titleOf(p)}: enter the paid amount as a number`);
          next = text ? Math.round(Number(text) * 100) : null;
        }
        if (field === 'paymentMode') next = next || null;
        changes[field] = next;
        previous[field] = serverValue(p, field);
      }
      return [{ id, ...changes, previous }];
    });
    const lines = Object.entries(drafts.lines).flatMap(([id, cells]) => {
      const line = lineById.get(id);
      if (!line || !Object.keys(cells).length) return [];
      const edit: Record<string, unknown> = {};
      const previous: Record<string, unknown> = {};
      const customFields: Record<string, string> = {};
      const previousFields: Record<string, string> = {};
      for (const [key, value] of Object.entries(cells)) {
        if (key in priceKeys) {
          const text = value.replace(/[₹,\s]/g, '');
          const field = priceKeys[key as keyof typeof priceKeys];
          if (text && !/^\d{1,8}(\.\d{1,2})?$/.test(text)) {
            problems.push(`${line.name}: enter an amount for ${key === 'price' ? 'selling' : key}`);
            continue;
          }
          edit[field] = text ? Math.round(Number(text) * 100) : null;
          previous[field] = linePaise(line, key as keyof typeof priceKeys);
        } else {
          const column = columns.custom.find((c) => c.id === key);
          const problem = column ? customProblem(column, value) : '';
          if (problem) problems.push(`${line.name}: ${column!.label} · ${problem}`);
          customFields[key] = value.trim();
          previousFields[key] = line.custom_fields?.[key] ?? '';
        }
      }
      if (Object.keys(customFields).length) {
        edit.customFields = customFields;
        previous.customFields = previousFields;
      }
      return [{ id, ...edit, previous }];
    });
    if (problems.length) return setSaveError(problems.slice(0, 4).join(' · '));
    if (!purchases.length && !lines.length) return;
    setBusy(true);
    try {
      const result = await send<{ lines: { unitsUpdated: number }[] }>(
        'PATCH',
        '/admin/supplier-receipts',
        { ...(purchases.length ? { purchases } : {}), ...(lines.length ? { lines } : {}) },
        csrfToken,
      );
      const units = result.lines.reduce((n, l) => n + l.unitsUpdated, 0);
      setDrafts({ purchases: {}, lines: {} });
      await reload();
      toast(
        `Saved ${changeCount} ${changeCount === 1 ? 'change' : 'changes'}` +
          (units
            ? `; cost updated on ${units} ${units === 1 ? 'piece' : 'pieces'} in stock.`
            : '.'),
      );
    } catch (failure) {
      setSaveError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // ---- Filtering and layout ---------------------------------------------------------------
  const needle = query.trim().toLowerCase();
  const purchases = (items ?? []).filter(
    (p) =>
      (!from || p.purchase_date >= from) &&
      (!to || p.purchase_date <= to) &&
      [
        titleOf(p),
        p.supplier,
        p.invoice_reference,
        ...p.items.map(
          (i) => `${i.name} ${i.sku} ${Object.values(i.custom_fields ?? {}).join(' ')}`,
        ),
      ]
        .join(' ')
        .toLowerCase()
        .includes(needle),
  );
  const days = new Map<string, Purchase[]>();
  for (const p of purchases) days.set(p.purchase_date, [...(days.get(p.purchase_date) ?? []), p]);
  const flatLines = purchases.flatMap((p) => p.items);
  const totalQty = flatLines.reduce((sum, i) => sum + (i.quantity ?? 0), 0);
  const totalCost = flatLines.reduce((sum, i) => sum + (lineCost(i) ?? 0), 0);
  // Product stays first and pinned; the rest follow the saved column order and visibility.
  const keys = [
    'name',
    ...columns.visible.map((c) => c.id).filter((id) => lineColumns.has(id) || isCustom(id)),
  ];
  const labelOf = (key: string) =>
    key === 'name' ? 'Product' : (columns.columns.find((c) => c.id === key)?.label ?? key);
  const columnOf = (key: string) => columns.custom.find((c) => c.id === key);
  const editable = (key: string) => editableColumns.has(key) || isCustom(key);
  const numeric = (key: string) =>
    ['quantity', 'cost', 'sticker', 'price', 'costTotal'].includes(key) ||
    columnOf(key)?.type === 'number';
  const span = keys.length;

  function move(event: KeyboardEvent<HTMLElement>, row: number, col: number) {
    const delta =
      event.key === 'Enter' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    const next = document.querySelector<HTMLElement>(`[data-hcell="${row + delta}:${col}"]`);
    if (!next) return;
    event.preventDefault();
    next.focus();
    if (next instanceof HTMLInputElement) next.select();
  }
  function paste(event: ClipboardEvent<HTMLInputElement>, row: number, col: number) {
    const text = event.clipboardData.getData('text');
    if (!text.includes('\t') && !text.includes('\n')) return;
    event.preventDefault();
    const cells: [Line, string, string][] = [];
    text
      .replace(/\r/g, '')
      .replace(/\n+$/, '')
      .split('\n')
      .forEach((line, r) =>
        line.split('\t').forEach((value, c) => {
          const target = flatLines[row + r];
          const key = keys[col + c];
          if (target && key && editable(key)) cells.push([target, key, value]);
        }),
      );
    setLineCells(cells);
  }

  function cellFor(line: Line, key: string, row: number, col: number) {
    const column = columnOf(key);
    if (editing && editable(key))
      return (
        <td
          key={key}
          className={`pg-editcell ${numeric(key) ? 'pg-num' : ''} ${isChanged(line, key) ? 'pg-changed' : ''}`}
        >
          <input
            data-hcell={`${row}:${col}`}
            aria-label={`${plainLabel(labelOf(key))} for ${line.name}`}
            type={column?.type === 'date' ? 'date' : 'text'}
            inputMode={numeric(key) ? 'decimal' : undefined}
            maxLength={500}
            value={draftLine(line, key)}
            onChange={(e) => setLineCells([[line, key, e.target.value]])}
            onKeyDown={(e) => move(e, row, col)}
            onPaste={(e) => paste(e, row, col)}
          />
        </td>
      );
    const lock = editing && (key === 'quantity' || key === 'sku') && (
      <span className="pg-lock" title={lockTip} aria-label={lockTip}>
        <Lock size={11} />
      </span>
    );
    switch (key) {
      case 'name':
        return (
          <td key={key} className="pg-pin pg-clip" title={line.name}>
            {line.name}
          </td>
        );
      case 'sku':
        return (
          <td key={key} className="pg-mono">
            {line.sku} {lock}
          </td>
        );
      case 'quantity':
        return (
          <td key={key} className="pg-num">
            {lock} {line.quantity ?? dash}
          </td>
        );
      case 'cost':
        return (
          <td key={key} className="pg-num">
            {line.purchase_price_paise === null ? dash : money(line.purchase_price_paise)}
          </td>
        );
      case 'sticker':
        return (
          <td key={key} className="pg-num">
            {shownPrice(line.sticker_price_paise)}
          </td>
        );
      case 'price':
        return (
          <td key={key} className="pg-num">
            {shownPrice(line.selling_price_paise)}
          </td>
        );
      case 'costTotal': {
        const total = lineCost(line);
        return (
          <td key={key} className="pg-num">
            {total === null ? dash : money(total)}
          </td>
        );
      }
      default: {
        if (!column) return <td key={key} />;
        const value = line.custom_fields?.[key] ?? '';
        return (
          <td key={key} className={`pg-custom ${column.type === 'number' ? 'pg-num' : ''}`}>
            <InlineEdit
              label={`${column.label} for ${line.name}`}
              type={column.type}
              value={value}
              shown={value || <span className="pg-placeholder">Add</span>}
              maxLength={500}
              check={(next) => customProblem(column, next)}
              save={(next) => saveField(line, column, next)}
            />
          </td>
        );
      }
    }
  }

  function headerInput(p: Purchase, field: HeaderField, label: string, extra = '') {
    const changed = drafts.purchases[p.id]?.[field] !== undefined;
    if (field === 'paymentMode')
      return (
        <label className={`pg-headedit ${extra} ${changed ? 'pg-changed' : ''}`}>
          <span>{label}</span>
          <select
            value={draftHeader(p, field)}
            onChange={(e) => setHeader(p, field, e.target.value)}
          >
            <option value="">—</option>
            {paymentModes.map((mode) => (
              <option key={mode} value={mode}>
                {mode.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
      );
    return (
      <label className={`pg-headedit ${extra} ${changed ? 'pg-changed' : ''}`}>
        <span>{label}</span>
        <input
          inputMode={field === 'paidPaise' ? 'decimal' : undefined}
          type={field === 'purchaseDate' ? 'date' : 'text'}
          value={draftHeader(p, field)}
          maxLength={field === 'invoiceReference' ? 120 : 160}
          placeholder={
            field === 'name' ? suggestName(p.purchase_date, p.supplier, p.items[0]?.name) : '—'
          }
          onChange={(e) => setHeader(p, field, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
        />
      </label>
    );
  }

  let rowIndex = -1;
  return (
    <section className="panel pg-panel psheet-host" aria-labelledby="pg-history-title">
      <div className="admin-toolbar pg-toolbar">
        <h2 id="pg-history-title" className="pg-section-title">
          Purchase history
        </h2>
        <div className="search-input">
          <Search size={16} />
          <input
            aria-label="Search purchases"
            placeholder="Search name, supplier, bill no., product"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <label className="pg-date">
          From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="pg-date">
          To <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        {(query || from || to) && (
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              setQuery('');
              setFrom('');
              setTo('');
            }}
          >
            Clear
          </button>
        )}
        <span className="pg-spacer" />
        <button
          type="button"
          className="btn btn-small"
          aria-expanded={configure}
          onClick={() => setConfigure(!configure)}
        >
          <Columns3 size={15} /> Columns
        </button>
        {superAdmin && (
          <button
            type="button"
            className={`btn btn-small ${editing ? 'is-on' : ''}`}
            aria-pressed={editing}
            onClick={() => {
              if (editing && changeCount && !window.confirm('Discard your unsaved changes?'))
                return;
              setEditing(!editing);
              setDrafts({ purchases: {}, lines: {} });
              setSaveError('');
            }}
          >
            <PencilLine size={15} /> {editing ? 'Done editing' : 'Edit'}
          </button>
        )}
      </div>
      {configure && (
        <ColumnsPanel
          columns={columns.columns}
          save={columns.save}
          onClose={() => setConfigure(false)}
        />
      )}
      {editing && (
        <div className="psheet-bar pg-editbar">
          <p>
            <b>Editing saved purchases.</b> Qty and SKU are locked.
          </p>
          <div className="psheet-actions">
            {changeCount > 0 && (
              <span className="psheet-count" role="status">
                {changeCount} unsaved
              </span>
            )}
            <button
              type="button"
              className="btn btn-small"
              disabled={!changeCount || busy}
              onClick={() => {
                setDrafts({ purchases: {}, lines: {} });
                setSaveError('');
              }}
            >
              Discard
            </button>
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={!changeCount || busy}
              onClick={() => void saveEdits()}
            >
              {busy ? 'Saving…' : `Save ${changeCount} ${changeCount === 1 ? 'change' : 'changes'}`}
            </button>
          </div>
        </div>
      )}
      {saveError && (
        <p className="form-error pg-message" role="alert">
          {saveError}
        </p>
      )}
      {error && !items ? (
        <ErrorPanel error={error} retry={() => void reload()} />
      ) : !items ? (
        <p role="status">Loading purchases…</p>
      ) : !purchases.length ? (
        <Empty
          title={items.length ? 'No matching purchases' : 'No purchases yet'}
          detail={items.length ? 'Try another search or date range.' : undefined}
        />
      ) : (
        <div className="pg-scroll pg-list-scroll" tabIndex={0} aria-label="Purchase history">
          <table className={`pg-table pg-history ${editing ? 'pg-editing' : ''}`}>
            <thead>
              <tr>
                {keys.map((key) => (
                  <th
                    key={key}
                    className={`${key === 'name' ? 'pg-pin' : ''} ${numeric(key) ? 'pg-num' : ''}`}
                  >
                    {labelOf(key)}
                    {editing && (key === 'quantity' || key === 'sku') && (
                      <span className="pg-lock" title={lockTip} aria-label={lockTip}>
                        {' '}
                        <Lock size={11} />
                      </span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            {[...days].map(([day, group]) => (
              <tbody key={day}>
                <tr className="pg-dayrow">
                  <th colSpan={span} scope="rowgroup">
                    <span className="pg-sticky">
                      {dayHeading(day)}
                      <small>
                        {group.length} {group.length === 1 ? 'purchase' : 'purchases'} ·{' '}
                        {money(
                          group
                            .flatMap((p) => p.items)
                            .reduce((sum, i) => sum + (lineCost(i) ?? 0), 0),
                        )}
                      </small>
                    </span>
                  </th>
                </tr>
                {group.flatMap((p) => {
                  const qty = p.items.reduce((sum, i) => sum + (i.quantity ?? 0), 0);
                  const cost = p.items.reduce((sum, i) => sum + (lineCost(i) ?? 0), 0);
                  return [
                    <tr key={p.id} className="pg-purchaserow">
                      <td colSpan={span}>
                        {editing ? (
                          <span className="pg-sticky pg-purchasehead pg-headedits">
                            {headerInput(p, 'name', 'Name', 'pg-headname')}
                            {headerInput(p, 'purchaseDate', 'Date')}
                            {headerInput(p, 'supplier', 'Supplier')}
                            {headerInput(p, 'invoiceReference', 'Bill no.')}
                            {headerInput(p, 'paidPaise', 'Paid')}
                            {headerInput(p, 'paymentMode', 'Payment')}
                          </span>
                        ) : (
                          <span className="pg-sticky pg-purchasehead">
                            <InlineEdit
                              className="pg-name"
                              label="Purchase name"
                              value={p.name ?? ''}
                              shown={titleOf(p)}
                              maxLength={160}
                              save={(next) => rename(p, next)}
                            />
                            <span className="pg-meta">
                              {[
                                p.supplier,
                                p.invoice_reference && `Bill ${p.invoice_reference}`,
                                `${qty} ${qty === 1 ? 'car' : 'cars'}`,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                            <span className="pg-money">
                              Total <b>{money(cost)}</b> · Paid{' '}
                              <b>{p.paid_paise == null ? '—' : money(p.paid_paise)}</b> · Balance{' '}
                              <b>
                                {p.paid_paise == null && !p.payment_mode
                                  ? '—'
                                  : money(cost - (p.paid_paise ?? 0))}
                              </b>
                              {p.payment_mode && (
                                <span className="pg-chip pg-paychip">
                                  {p.payment_mode.toUpperCase()}
                                </span>
                              )}
                            </span>
                            {p.record_only ? (
                              <span className="pg-chip">Recorded only</span>
                            ) : (
                              <Link className="text-link" to={`/admin/labels?receipt=${p.id}`}>
                                Print labels
                              </Link>
                            )}
                          </span>
                        )}
                      </td>
                    </tr>,
                    ...(p.items.length
                      ? p.items.map((line) => {
                          rowIndex += 1;
                          const row = rowIndex;
                          return (
                            <tr key={line.id}>
                              {keys.map((key, col) => cellFor(line, key, row, col))}
                            </tr>
                          );
                        })
                      : [
                          <tr key={`${p.id}-empty`}>
                            <td className="pg-pin pg-muted" colSpan={span}>
                              Earlier receipt · item costs unavailable
                            </td>
                          </tr>,
                        ]),
                  ];
                })}
              </tbody>
            ))}
            <tfoot>
              <tr>
                {keys.map((key) => (
                  <td
                    key={key}
                    className={`${key === 'name' ? 'pg-pin' : ''} ${numeric(key) ? 'pg-num' : ''}`}
                  >
                    {key === 'name'
                      ? `${purchases.length} purchases · ${flatLines.length} lines`
                      : key === 'quantity'
                        ? totalQty
                        : key === 'costTotal'
                          ? money(totalCost)
                          : ''}
                  </td>
                ))}
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}
