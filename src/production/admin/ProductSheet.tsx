import { useState, useEffect, useRef, type ClipboardEvent } from 'react';
import { send, mutate, request } from '../api';
import { useRole } from './shared';
import type { AdminProduct } from './Products';

type Column = {
  id: string;
  label: string;
  visible: boolean;
  width: number;
  pinned: boolean;
  type: 'text' | 'number' | 'date' | 'dropdown';
  options: string[];
};
const base = (id: string, label: string, type: Column['type'] = 'text'): Column => ({
  id,
  label,
  type,
  visible: true,
  width: id === 'name' ? 200 : 130,
  pinned: id === 'sku',
  options: [],
});
const defaults = [
  base('sku', 'SKU'),
  base('name', 'Product'),
  base('brand', 'Brand'),
  base('series', 'Series'),
  base('scale', 'Scale'),
  base('condition', 'Condition'),
  base('purchasePricePaise', 'Purchase ₹', 'number'),
  base('mrpPaise', 'Sticker ₹', 'number'),
  base('pricePaise', 'Selling ₹', 'number'),
  base('weightGrams', 'Weight g', 'number'),
  base('lengthMm', 'Length mm', 'number'),
  base('widthMm', 'Width mm', 'number'),
  base('heightMm', 'Height mm', 'number'),
  base('lowStockThreshold', 'Low stock alert', 'number'),
];
const monetary = new Set(['purchasePricePaise', 'mrpPaise', 'pricePaise']);
function value(p: AdminProduct, key: string) {
  if (key.startsWith('custom-')) return p.customFields?.[key] ?? '';
  const raw = (p as unknown as Record<string, unknown>)[key];
  return raw == null ? '' : String(monetary.has(key) ? Number(raw) / 100 : raw);
}
type Changes = Record<string, Record<string, string>>;
export function ProductSheet({ items, onSaved }: { items: AdminProduct[]; onSaved: () => void }) {
  const { csrfToken } = useRole();
  const [columns, setColumns] = useState(defaults),
    [changes, setChanges] = useState<Changes>({}),
    [selected, setSelected] = useState<string[]>([]);
  const [configure, setConfigure] = useState(false),
    [fillColumn, setFillColumn] = useState('pricePaise'),
    [fillValue, setFillValue] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [review, setReview] = useState(false);
  useEffect(() => {
    void request<{ settings: { columns?: Column[] } }>('/admin/product-sheet/settings').then(
      (r) => {
        if (r.settings.columns?.length) setColumns(r.settings.columns);
      },
      (e) => setError(e.message),
    );
  }, []);
  const [columnGroup, setColumnGroup] = useState('prices');
  const groups: Record<string, string[]> = {
    prices: ['purchasePricePaise', 'mrpPaise', 'pricePaise'],
    model: ['brand', 'series', 'scale', 'condition'],
    shipping: ['weightGrams', 'lengthMm', 'widthMm', 'heightMm', 'lowStockThreshold'],
  };
  const visible = columns.filter(
    (c) =>
      ['sku', 'name'].includes(c.id) ||
      (c.visible &&
        (columnGroup === 'all' ||
          (columnGroup === 'custom'
            ? c.id.startsWith('custom-')
            : groups[columnGroup]?.includes(c.id)))),
  );

  const fillOptions = columns.filter((c) => c.visible && c.id !== 'sku');
  const selectedFillColumn = fillOptions.some((c) => c.id === fillColumn)
    ? fillColumn
    : fillOptions[0]?.id;
  const changedCount = Object.keys(changes).length;
  const versions = useRef<Record<string, string | undefined>>({});
  function remember(id: string) {
    if (!Object.hasOwn(versions.current, id))
      versions.current[id] = items.find((p) => p.id === id)?.updatedAt;
  }
  useEffect(() => {
    if (!changedCount) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changedCount]);
  const update = (id: string, key: string, next: string) => {
    remember(id);
    setReview(false);
    setChanges((old) => ({ ...old, [id]: { ...old[id], [key]: next } }));
  };
  function paste(event: ClipboardEvent<HTMLInputElement>, row: number, col: number) {
    const text = event.clipboardData.getData('text');
    if (!text.includes('\t') && !text.includes('\n')) return;
    event.preventDefault();
    const grid = text
      .replace(/\r/g, '')
      .trimEnd()
      .split('\n')
      .map((line) => line.split('\t'));
    for (let i = 0; i < grid.length; i++) {
      const product = items[row + i];
      if (product) remember(product.id);
    }
    setChanges((old) => {
      const next = { ...old };
      grid.forEach((line, r) =>
        line.forEach((cell, c) => {
          const product = items[row + r],
            column = visible[col + c];
          if (product && column) next[product.id] = { ...next[product.id], [column.id]: cell };
        }),
      );
      return next;
    });
    setReview(false);
  }
  function fill() {
    if (!selected.length || !selectedFillColumn) return;
    selected.forEach(remember);
    setChanges((old) => {
      const next = { ...old };
      for (const id of selected) next[id] = { ...next[id], [selectedFillColumn]: fillValue };
      return next;
    });
    setReview(false);
  }
  async function save() {
    if (!review || busy) return;
    setError('');
    setBusy(true);
    try {
      const rows = Object.entries(changes).map(([id, cells]) => {
        const product = items.find((p) => p.id === id);
        if (!product)
          throw new Error(
            'Changed rows are outside the visible page. Restore the filter before saving.',
          );
        const values: Record<string, unknown> = {},
          customFields: Record<string, string> = {};
        for (const [key, cell] of Object.entries(cells)) {
          const col = columns.find((c) => c.id === key);
          if (key.startsWith('custom-')) {
            customFields[key] = cell;
            continue;
          }
          if (col?.type === 'number') {
            if (
              !cell &&
              ['purchasePricePaise', 'weightGrams', 'lengthMm', 'widthMm', 'heightMm'].includes(key)
            )
              values[key] = null;
            else {
              const n = Number(cell);
              if (
                !cell.trim() ||
                !Number.isFinite(n) ||
                n < 0 ||
                (!monetary.has(key) && !Number.isInteger(n))
              )
                throw new Error(product.sku + ' · Invalid ' + col.label);
              values[key] = monetary.has(key) ? Math.round(n * 100) : n;
            }
          } else values[key] = cell.trim();
        }
        return { id, updatedAt: versions.current[id] ?? product.updatedAt, values, customFields };
      });
      await mutate('/admin/product-sheet/save', { rows }, csrfToken);
      setChanges({});
      versions.current = {};
      setReview(false);
      setSelected([]);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function saveColumns() {
    try {
      await send('PUT', '/admin/product-sheet/settings', { columns }, csrfToken);
      setConfigure(false);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function editColumn(i: number, partial: Partial<Column>) {
    setColumns((old) => old.map((c, j) => (i === j ? { ...c, ...partial } : c)));
  }
  function move(i: number, delta: number) {
    setColumns((old) => {
      const next = [...old];
      if (i + delta < 0 || i + delta >= next.length) return old;
      [next[i], next[i + delta]] = [next[i + delta], next[i]];
      return next;
    });
  }
  return (
    <section className="panel table-panel">
      <h2>Product spreadsheet</h2>
      <p>
        Filter products first, then edit cells or paste a rectangle from Excel. Changes are saved
        together.
      </p>
      <div className="sheet-group-tabs" role="group" aria-label="Product spreadsheet columns">
        {[
          ['prices', 'Prices'],
          ['model', 'Model details'],
          ['shipping', 'Weight & dimensions'],
          ['custom', 'Custom fields'],
          ['all', 'All columns'],
        ].map(([key, label]) => (
          <button
            className="btn btn-small"
            type="button"
            key={key}
            aria-pressed={columnGroup === key}
            onClick={() => setColumnGroup(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="sheet-scroll-hint">
        Swipe or scroll inside the table to see more columns. Changes stay when switching column
        groups.
      </p>
      <div className="admin-toolbar">
        <button type="button" className="btn" onClick={() => setConfigure(!configure)}>
          Customize columns
        </button>
        <button
          className="btn"
          disabled={!changedCount || busy}
          onClick={() => {
            setChanges({});
            setReview(false);
          }}
        >
          Discard
        </button>
        <button
          className="btn btn-primary"
          disabled={!changedCount || busy}
          onClick={() => setReview(true)}
        >
          Review {changedCount} changed rows
        </button>
      </div>
      {configure && (
        <div className="panel">
          <h3>Customize columns</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Show</th>
                  <th>Name</th>
                  <th>Width</th>
                  <th>Pin</th>
                  <th>Type</th>
                  <th>Order</th>
                </tr>
              </thead>
              <tbody>
                {columns.map((c, i) => (
                  <tr key={c.id}>
                    <td>
                      <input
                        aria-label={'Show ' + c.label}
                        type="checkbox"
                        disabled={['sku', 'name'].includes(c.id)}
                        checked={c.visible}
                        onChange={(e) => editColumn(i, { visible: e.target.checked })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={'Heading ' + c.id}
                        value={c.label}
                        onChange={(e) => editColumn(i, { label: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={'Width ' + c.id}
                        type="number"
                        min="100"
                        max="500"
                        value={c.width}
                        onChange={(e) => editColumn(i, { width: Number(e.target.value) })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={'Pin ' + c.label}
                        type="checkbox"
                        checked={c.pinned}
                        onChange={(e) => editColumn(i, { pinned: e.target.checked })}
                      />
                    </td>
                    <td>
                      {c.id.startsWith('custom-') ? (
                        <>
                          <select
                            value={c.type}
                            onChange={(e) =>
                              editColumn(i, { type: e.target.value as Column['type'] })
                            }
                          >
                            {['text', 'number', 'date', 'dropdown'].map((t) => (
                              <option key={t}>{t}</option>
                            ))}
                          </select>
                          {c.type === 'dropdown' && (
                            <input
                              aria-label="Dropdown options"
                              value={c.options.join(',')}
                              placeholder="Red, Blue"
                              onChange={(e) =>
                                editColumn(i, {
                                  options: e.target.value.split(',').map((x) => x.trim()),
                                })
                              }
                            />
                          )}
                        </>
                      ) : (
                        c.type
                      )}
                    </td>
                    <td>
                      <button className="btn" onClick={() => move(i, -1)}>
                        ↑
                      </button>
                      <button className="btn" onClick={() => move(i, 1)}>
                        ↓
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="billing-actions">
            <button
              className="btn"
              onClick={() =>
                setColumns([
                  ...columns,
                  { ...base('custom-' + crypto.randomUUID(), 'New field'), pinned: false },
                ])
              }
            >
              Add custom field
            </button>
            <button
              className="btn"
              onClick={() =>
                setColumns([
                  ...defaults,
                  ...columns
                    .filter((c) => c.id.startsWith('custom-'))
                    .map((c) => ({ ...c, visible: false })),
                ])
              }
            >
              Restore defaults
            </button>
            <button className="btn btn-primary" onClick={() => void saveColumns()}>
              Save column layout
            </button>
          </div>
        </div>
      )}
      <div className="admin-toolbar">
        <span>{selected.length} selected</span>
        <select
          aria-label="Fill column"
          value={selectedFillColumn ?? ''}
          onChange={(e) => setFillColumn(e.target.value)}
        >
          {fillOptions.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
        <input
          aria-label="Fill value"
          value={fillValue}
          onChange={(e) => setFillValue(e.target.value)}
          placeholder="Value for selected rows"
        />
        <button
          className="btn"
          disabled={!selected.length || !selectedFillColumn || busy}
          onClick={fill}
        >
          Fill selected rows
        </button>
      </div>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="table-wrap product-sheet">
        <table>
          <thead>
            <tr>
              <th>
                <input
                  aria-label="Select all visible products"
                  type="checkbox"
                  checked={items.length > 0 && selected.length === items.length}
                  onChange={(e) => setSelected(e.target.checked ? items.map((p) => p.id) : [])}
                />
              </th>
              {visible.map((c) => (
                <th key={c.id} style={{ minWidth: c.width }}>
                  {c.label}
                </th>
              ))}
              <th>Available</th>
            </tr>
          </thead>
          <tbody>
            {items.map((p, r) => (
              <tr key={p.id}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={'Select ' + p.name}
                    checked={selected.includes(p.id)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, p.id]
                          : selected.filter((id) => id !== p.id),
                      )
                    }
                  />
                </td>
                {visible.map((c, i) => {
                  const current = changes[p.id]?.[c.id] ?? value(p, c.id);
                  return (
                    <td
                      key={c.id}
                      className={changes[p.id]?.[c.id] !== undefined ? 'sheet-changed' : ''}
                      style={{
                        minWidth: c.width,
                        ...(c.pinned ? { position: 'sticky', left: i === 0 ? 0 : undefined } : {}),
                      }}
                    >
                      {c.type === 'dropdown' ? (
                        <select
                          aria-label={p.sku + ' ' + c.label}
                          value={current}
                          onChange={(e) => update(p.id, c.id, e.target.value)}
                        >
                          <option value="">—</option>
                          {c.options.map((o) => (
                            <option key={o}>{o}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label={p.sku + ' ' + c.label}
                          type={c.type === 'date' ? 'date' : 'text'}
                          inputMode={c.type === 'number' ? 'decimal' : undefined}
                          value={current}
                          onPaste={(e) => paste(e, r, i)}
                          onChange={(e) => update(p.id, c.id, e.target.value)}
                        />
                      )}
                    </td>
                  );
                })}
                <td>{p.available}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {review && (
        <div className="notice">
          <div>
            <b>Save changes to {changedCount} products?</b>
            <p>
              SKU changes retain the old code for import and history. Stock counts stay linked to
              the original pieces.
            </p>
            {Object.entries(changes).map(([id, fields]) => (
              <p key={id}>
                {items.find((p) => p.id === id)?.sku}:{' '}
                {Object.entries(fields)
                  .map(([k, v]) => columns.find((c) => c.id === k)?.label + ' → ' + v)
                  .join(', ')}
              </p>
            ))}
          </div>
          <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>
            Save changes
          </button>
        </div>
      )}
    </section>
  );
}
