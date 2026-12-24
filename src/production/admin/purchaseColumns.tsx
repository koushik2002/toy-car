import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react';
import { request, send } from '../api';
import { useRole } from './shared';
import './products.css';
import './purchases.css';

/**
 * One purchase sheet column. Built-in columns use fixed ids; owner-defined ones start with
 * "custom-" and keep their values per purchase line under that id.
 */
export type PurchaseColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};

const changed = 'tinykars-purchase-columns';
export const maxColumns = 30;
export const isCustom = (id: string) => id.startsWith('custom-');
/** The invoice-style columns every purchase line has, so they are always shown. */
export const lockedColumns = ['sku', 'name', 'quantity', 'cost', 'costTotal'];
/** A heading without its currency suffix, for labels such as "Cost row 1". */
export const plainLabel = (label: string) => label.replace(/\s*(\(Rs\.\)|₹)$/, '');

const builtin = (
  id: string,
  label: string,
  type: PurchaseColumn['type'] = 'text',
  visible = true,
) => ({ id, label, type, visible });
// New-model details start hidden; the Columns panel shows them when wanted.
export const defaultColumns: PurchaseColumn[] = [
  builtin('sku', 'SKU'),
  builtin('name', 'Product name'),
  builtin('quantity', 'Qty', 'number'),
  builtin('cost', 'Cost (Rs.)', 'number'),
  builtin('costTotal', 'Amount', 'number'),
  builtin('brand', 'Brand', 'text', false),
  builtin('series', 'Series', 'text', false),
  builtin('sticker', 'Sticker (Rs.)', 'number', false),
  builtin('price', 'Selling (Rs.)', 'number', false),
  builtin('stockType', 'Stock type', 'text', false),
  builtin('stockSource', 'Source', 'text', false),
];

/**
 * Applies saved settings to the defaults. Older settings held only custom columns, so any
 * built-in column they lack keeps its default place; built-in headings are never renamed.
 */
export function mergeColumns(saved: PurchaseColumn[]) {
  const known = new Map(defaultColumns.map((column) => [column.id, column]));
  const merged = saved.flatMap((column) =>
    isCustom(column.id)
      ? [column]
      : known.has(column.id)
        ? [{ ...known.get(column.id)!, visible: column.visible }]
        : [],
  );
  defaultColumns.forEach((column, index) => {
    if (merged.some((entry) => entry.id === column.id)) return;
    const before = defaultColumns.slice(0, index).map((entry) => entry.id);
    const at = merged.reduce((last, entry, i) => (before.includes(entry.id) ? i + 1 : last), 0);
    merged.splice(at, 0, column);
  });
  return merged.map((column) =>
    lockedColumns.includes(column.id) ? { ...column, visible: true } : column,
  );
}

/** Loads the shared column list and keeps every open purchase grid in step after a save. */
export function usePurchaseColumns() {
  const { csrfToken } = useRole();
  const [columns, setColumns] = useState<PurchaseColumn[]>(defaultColumns);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      void request<{ columns: PurchaseColumn[] }>('/admin/purchase-columns', {
        signal: controller.signal,
      }).then(
        (result) => setColumns(mergeColumns(result.columns)),
        (failure: Error) => {
          if (failure.name !== 'AbortError') setError(failure.message);
        },
      );
    load();
    window.addEventListener(changed, load);
    return () => {
      controller.abort();
      window.removeEventListener(changed, load);
    };
  }, []);
  async function save(next: PurchaseColumn[]) {
    setError('');
    const result = await send<{ columns: PurchaseColumn[] }>(
      'PUT',
      '/admin/purchase-columns',
      { columns: next },
      csrfToken,
    );
    setColumns(mergeColumns(result.columns));
    window.dispatchEvent(new Event(changed));
  }
  return {
    columns,
    custom: columns.filter((column) => isCustom(column.id)),
    visible: columns.filter((column) => column.visible),
    save,
    error,
  };
}

/** The Products-style column panel: show/hide, order, rename, add and delete columns. */
export function ColumnsPanel({
  columns,
  save,
  onClose,
}: {
  columns: PurchaseColumn[];
  save: (next: PurchaseColumn[]) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(columns);
  const [newColumn, setNewColumn] = useState('');
  const [newType, setNewType] = useState<PurchaseColumn['type']>('text');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const edit = (id: string, partial: Partial<PurchaseColumn>) =>
    setDraft((old) => old.map((c) => (c.id === id ? { ...c, ...partial } : c)));
  const move = (index: number, delta: number) =>
    setDraft((old) => {
      const next = [...old];
      const target = index + delta;
      if (target < 0 || target >= next.length) return old;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  const removed = columns.filter(
    (c) => isCustom(c.id) && !draft.some((entry) => entry.id === c.id),
  );
  async function commit() {
    const labels = draft.map((c) => c.label.trim().toLowerCase());
    if (labels.some((label) => !label)) return setError('Give every column a name.');
    if (new Set(labels).size !== labels.length)
      return setError('Two columns have the same name. Choose another name.');
    setBusy(true);
    setError('');
    try {
      await save(draft.map((c) => ({ ...c, label: c.label.trim().slice(0, 60) })));
      onClose();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="psheet-columns pg-columns"
      role="group"
      aria-label="Purchase columns"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        // Keep a surrounding dialog open; Escape only closes this panel.
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="psheet-columns-head">
        <b>Columns</b>
        <button type="button" className="icon-btn" aria-label="Close columns" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <ul>
        {draft.map((c, i) => {
          const custom = isCustom(c.id);
          const locked = lockedColumns.includes(c.id);
          return (
            <li key={c.id}>
              <input
                type="checkbox"
                aria-label={'Show ' + c.label}
                disabled={locked}
                checked={c.visible || locked}
                onChange={(e) => edit(c.id, { visible: e.target.checked })}
              />
              {custom ? (
                <input
                  aria-label={'Heading ' + c.label}
                  value={c.label}
                  maxLength={60}
                  onChange={(e) => edit(c.id, { label: e.target.value })}
                />
              ) : (
                <span className="pg-colname">{c.label}</span>
              )}
              {custom ? (
                <select
                  aria-label={'Type of ' + c.label}
                  value={c.type}
                  onChange={(e) => edit(c.id, { type: e.target.value as PurchaseColumn['type'] })}
                >
                  <option value="text">text</option>
                  <option value="number">number</option>
                  <option value="date">date</option>
                </select>
              ) : (
                <span className="psheet-type">{c.type}</span>
              )}
              <span className="pg-colmove">
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={'Move ' + c.label + ' earlier'}
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={'Move ' + c.label + ' later'}
                  disabled={i === draft.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown size={14} />
                </button>
              </span>
              {custom && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={'Delete column ' + c.label}
                  onClick={() => setDraft(draft.filter((x) => x.id !== c.id))}
                >
                  <Trash2 size={15} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <form
        className="psheet-add"
        onSubmit={(e) => {
          e.preventDefault();
          const label = newColumn.trim().replace(/\s+/g, ' ');
          if (!label) return;
          if (draft.some((c) => c.label.trim().toLowerCase() === label.toLowerCase())) {
            setError(`A column called “${label}” already exists. Choose another name.`);
            return;
          }
          if (draft.filter((c) => isCustom(c.id)).length >= maxColumns) {
            setError(`Add up to ${maxColumns} columns of your own.`);
            return;
          }
          setError('');
          setDraft([
            ...draft,
            {
              id: 'custom-' + crypto.randomUUID(),
              label: label.slice(0, 60),
              type: newType,
              visible: true,
            },
          ]);
          setNewColumn('');
        }}
      >
        <input
          aria-label="New column name"
          placeholder="New column, e.g. Batch, Shelf"
          value={newColumn}
          maxLength={60}
          onChange={(e) => setNewColumn(e.target.value)}
        />
        <select
          aria-label="New column type"
          value={newType}
          onChange={(e) => setNewType(e.target.value as PurchaseColumn['type'])}
        >
          <option value="text">text</option>
          <option value="number">number</option>
          <option value="date">date</option>
        </select>
        <button className="btn btn-small" disabled={!newColumn.trim()}>
          <Plus size={15} /> Add column
        </button>
      </form>
      {removed.length > 0 && (
        <p className="pg-colhint">
          Saving deletes {removed.map((c) => `“${c.label}”`).join(', ')} and its values on every
          purchase line.
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="psheet-columns-foot">
        <button
          type="button"
          className="btn btn-small"
          onClick={() =>
            setDraft([
              ...defaultColumns,
              ...draft.filter((c) => isCustom(c.id)).map((c) => ({ ...c, visible: false })),
            ])
          }
        >
          Restore defaults
        </button>
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={busy}
          onClick={() => void commit()}
        >
          {busy ? 'Saving…' : 'Save columns'}
        </button>
      </div>
    </div>
  );
}

/** Checks one custom value the way the grid shows it; returns a short message or ''. */
export function customProblem(column: PurchaseColumn, value: string) {
  const text = value.trim();
  if (!text) return '';
  if (text.length > 500) return 'Up to 500 characters';
  if (column.type === 'number' && !Number.isFinite(Number(text.replace(/,/g, ''))))
    return 'Enter a number';
  if (column.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(text)) return 'Use YYYY-MM-DD';
  return '';
}
