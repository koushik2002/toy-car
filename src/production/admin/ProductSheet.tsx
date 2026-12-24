import { useState, useEffect, useRef, type ClipboardEvent, type KeyboardEvent } from 'react';
import { Archive, Columns3, Plus, Trash2, X } from 'lucide-react';
import { send, mutate, request } from '../api';
import { useUI } from '../ui';
import { SHOW_STOCK } from './productFlags';
import { useRole } from './shared';
import type { AdminProduct } from './Products';
import './products.css';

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
  width: id === 'name' ? 210 : id === 'sku' ? 156 : 130,
  pinned: id === 'sku',
  options: [],
});
const defaults = [
  base('sku', 'Barcodes'),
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
type NewRow = { key: string; cells: Record<string, string> };
const nullable = ['purchasePricePaise', 'weightGrams', 'lengthMm', 'widthMm', 'heightMm'];
const hasText = (cells: Record<string, string>) => Object.values(cells).some((v) => v.trim());

/** Turns the text of a number cell into the value the API stores; blank means "not set". */
function numberValue(key: string, cell: string, label: string, sku: string) {
  if (!cell.trim() && nullable.includes(key)) return null;
  // A blank price or alert level is simply "not set": no price, or the standard alert of 3.
  if (!cell.trim() && monetary.has(key)) return 0;
  if (!cell.trim() && key === 'lowStockThreshold') return 3;
  const n = Number(cell);
  if (!cell.trim() || !Number.isFinite(n) || n < 0 || (!monetary.has(key) && !Number.isInteger(n)))
    throw new Error(`${sku} · Invalid ${label}`);
  return monetary.has(key) ? Math.round(n * 100) : n;
}
export function ProductSheet({ items, onSaved }: { items: AdminProduct[]; onSaved: () => void }) {
  const { csrfToken } = useRole();
  const ui = useUI();
  const [columns, setColumns] = useState(defaults),
    [changes, setChanges] = useState<Changes>({}),
    [newRows, setNewRows] = useState<NewRow[]>([]);
  const [configure, setConfigure] = useState(false),
    [newColumn, setNewColumn] = useState(''),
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
  // Every visible column is shown at once; SKU and product name stay pinned while scrolling.
  const visible = [
    ...['sku', 'name'].flatMap((id) => columns.filter((c) => c.id === id)),
    ...columns.filter((c) => c.visible && !['sku', 'name'].includes(c.id)),
  ];
  const pinnedLeft = (i: number) => (i === 0 ? 0 : i === 1 ? visible[0].width : undefined);
  const filledNewRows = newRows.filter((row) => hasText(row.cells));
  const changedCount = Object.keys(changes).length + filledNewRows.length;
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
    // Rows pasted below the last model become new models, like typing into new rows.
    const beyond = Math.max(0, row + grid.length - items.length);
    if (beyond)
      setNewRows((old) => {
        const rows = [...old];
        grid.forEach((line, r) => {
          const n = row + r - items.length;
          if (n < 0) return;
          while (rows.length <= n) rows.push({ key: crypto.randomUUID(), cells: {} });
          const cells = { ...rows[n].cells };
          line.forEach((cell, c) => {
            const column = visible[col + c];
            if (column) cells[column.id] = cell;
          });
          rows[n] = { ...rows[n], cells };
        });
        return rows;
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
          values[key] =
            col?.type === 'number' ? numberValue(key, cell, col.label, product.sku) : cell.trim();
        }
        return { id, updatedAt: versions.current[id] ?? product.updatedAt, values, customFields };
      });
      // New rows become new models (only what was typed is sent; everything else stays missing).
      const created: string[] = [];
      try {
        for (const row of filledNewRows) {
          const body: Record<string, unknown> = {};
          const custom: Record<string, string> = {};
          for (const [key, cell] of Object.entries(row.cells)) {
            const col = columns.find((c) => c.id === key);
            if (!cell.trim()) continue;
            if (key.startsWith('custom-')) custom[key] = cell.trim();
            else if (key === 'sku') body.sku = cell.trim().toUpperCase();
            else
              body[key] =
                col?.type === 'number'
                  ? numberValue(key, cell, col.label, row.cells.name?.trim() || 'New row')
                  : cell.trim();
          }
          const made = await mutate<{ product: AdminProduct }>('/admin/products', body, csrfToken);
          created.push(row.key);
          if (Object.keys(custom).length)
            rows.push({
              id: made.product.id,
              updatedAt: made.product.updatedAt,
              values: {},
              customFields: custom,
            });
        }
      } catch (e) {
        // Keep the rows that were not created; the ones that were are already in the list.
        setNewRows((old) => old.filter((row) => !created.includes(row.key)));
        if (created.length) onSaved();
        throw e;
      }
      if (rows.length) await mutate('/admin/product-sheet/save', { rows }, csrfToken);
      setChanges({});
      setNewRows([]);
      versions.current = {};
      setReview(false);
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
  const addRow = () => {
    setNewRows((old) => [...old, { key: crypto.randomUUID(), cells: {} }]);
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(`[data-sheet-cell="${items.length + newRows.length}:1"]`)
        ?.focus(),
    );
  };
  const setNewCell = (key: string, column: string, next: string) => {
    setReview(false);
    setNewRows((old) =>
      old.map((row) =>
        row.key === key ? { ...row, cells: { ...row.cells, [column]: next } } : row,
      ),
    );
  };
  /** Live models are archived (hidden, reversible); never-published drafts are deleted outright. */
  async function removeRow(p: AdminProduct) {
    const live = !!p.published;
    const message = live
      ? `Hide “${p.name}” from the shop? It is archived, not deleted, and can be published again.`
      : `Delete the draft “${p.name}”? This cannot be undone.`;
    if (!window.confirm(message)) return;
    try {
      if (live) await mutate(`/admin/products/${p.id}/archive`, {}, csrfToken);
      else await send('DELETE', `/admin/products/${p.id}`, undefined, csrfToken);
      setChanges(({ [p.id]: _drop, ...rest }) => rest);
      ui.toast(live ? `${p.name} is archived.` : `${p.name} is deleted.`);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function editColumn(i: number, partial: Partial<Column>) {
    setColumns((old) => old.map((c, j) => (i === j ? { ...c, ...partial } : c)));
  }
  function moveFocus(event: KeyboardEvent<HTMLElement>, row: number, col: number) {
    const delta =
      event.key === 'Enter' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    const next = document.querySelector<HTMLElement>(`[data-sheet-cell="${row + delta}:${col}"]`);
    if (!next) return;
    event.preventDefault();
    next.focus();
    if (next instanceof HTMLInputElement) next.select();
  }
  const saveLabel = `Save ${changedCount} ${changedCount === 1 ? 'change' : 'changes'}`;
  return (
    <section className="panel table-panel psheet" aria-label="Product spreadsheet">
      <div className="psheet-bar">
        <span />
        <div className="psheet-actions">
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={configure}
            onClick={() => setConfigure(!configure)}
          >
            <Columns3 size={15} /> Columns
          </button>
          {changedCount > 0 && (
            <span className="psheet-count" role="status">
              {changedCount} unsaved
            </span>
          )}
          <button
            type="button"
            className="btn btn-small"
            disabled={!changedCount || busy}
            onClick={() => {
              setChanges({});
              versions.current = {};
              setReview(false);
            }}
          >
            Discard
          </button>
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={!changedCount || busy}
            onClick={() => setReview(true)}
          >
            {saveLabel}
          </button>
        </div>
      </div>
      {configure && (
        <div className="psheet-columns" role="group" aria-label="Spreadsheet columns">
          <div className="psheet-columns-head">
            <b>Columns</b>
            <button
              type="button"
              className="icon-btn"
              aria-label="Close columns"
              onClick={() => setConfigure(false)}
            >
              <X size={16} />
            </button>
          </div>
          <ul>
            {columns.map((c, i) => {
              const custom = c.id.startsWith('custom-');
              return (
                <li key={c.id}>
                  <input
                    type="checkbox"
                    aria-label={'Show ' + c.label}
                    disabled={['sku', 'name'].includes(c.id)}
                    checked={c.visible || ['sku', 'name'].includes(c.id)}
                    onChange={(e) => editColumn(i, { visible: e.target.checked })}
                  />
                  <input
                    aria-label={'Heading ' + c.id}
                    value={c.label}
                    onChange={(e) => editColumn(i, { label: e.target.value })}
                  />
                  {custom ? (
                    <>
                      <select
                        aria-label={'Type of ' + c.label}
                        value={c.type}
                        onChange={(e) => editColumn(i, { type: e.target.value as Column['type'] })}
                      >
                        {['text', 'number', 'date', 'dropdown'].map((t) => (
                          <option key={t}>{t}</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={'Delete column ' + c.label}
                        onClick={() => setColumns(columns.filter((x) => x.id !== c.id))}
                      >
                        <Trash2 size={15} />
                      </button>
                      {c.type === 'dropdown' && (
                        <input
                          className="psheet-options"
                          aria-label={'Choices for ' + c.label}
                          value={c.options.join(', ')}
                          placeholder="Choices, separated by commas"
                          onChange={(e) =>
                            editColumn(i, {
                              options: e.target.value.split(',').map((x) => x.trim()),
                            })
                          }
                        />
                      )}
                    </>
                  ) : (
                    <span className="psheet-type">{c.type}</span>
                  )}
                </li>
              );
            })}
          </ul>
          <form
            className="psheet-add"
            onSubmit={(e) => {
              e.preventDefault();
              const label = newColumn.trim();
              if (!label) return;
              if (columns.some((c) => c.label.trim().toLowerCase() === label.toLowerCase())) {
                setError(`A column called “${label}” already exists. Choose another name.`);
                return;
              }
              setError('');
              setColumns([
                ...columns,
                { ...base('custom-' + crypto.randomUUID(), label), pinned: false },
              ]);
              setNewColumn('');
            }}
          >
            <input
              aria-label="New column name"
              placeholder="New column, e.g. Shelf, Colour, Supplier code"
              value={newColumn}
              onChange={(e) => setNewColumn(e.target.value)}
            />
            <button className="btn btn-small" disabled={!newColumn.trim()}>
              <Plus size={15} /> Add column
            </button>
          </form>
          <div className="psheet-columns-foot">
            <button
              type="button"
              className="btn btn-small"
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
            <button
              type="button"
              className="btn btn-primary btn-small"
              onClick={() => void saveColumns()}
            >
              Save columns
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {review && (
        <div className="psheet-review" role="region" aria-label="Review changes">
          <div>
            <b>
              Save {changedCount} {changedCount === 1 ? 'change' : 'changes'}?
            </b>
            <ul>
              {filledNewRows.map((row, n) => (
                <li key={row.key}>
                  <b>New model {row.cells.name?.trim() || `row ${n + 1}`}</b> will be created as a
                  draft
                </li>
              ))}
              {Object.entries(changes).map(([id, fields]) => (
                <li key={id}>
                  <b>{items.find((p) => p.id === id)?.name}</b>{' '}
                  {Object.entries(fields)
                    .map(
                      ([k, v]) => `${columns.find((c) => c.id === k)?.label} → ${v || '(empty)'}`,
                    )
                    .join(' · ')}
                </li>
              ))}
            </ul>
            <small>
              A changed SKU keeps the old code for imports and history. Stock stays linked to the
              original pieces.
            </small>
          </div>
          <div className="psheet-review-actions">
            <button type="button" className="btn btn-small" onClick={() => setReview(false)}>
              Keep editing
            </button>
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={busy}
              onClick={() => void save()}
            >
              {busy ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </div>
      )}
      <div className="table-wrap product-sheet">
        <table>
          <thead>
            <tr>
              {visible.map((c, i) => (
                <th
                  key={c.id}
                  style={{
                    minWidth: c.width,
                    ...(i < 2 ? { position: 'sticky', left: pinnedLeft(i) } : {}),
                  }}
                >
                  {c.id === 'sku' ? 'Barcodes' : c.label}
                </th>
              ))}
              {SHOW_STOCK && <th>Available</th>}
              <th className="psheet-rowact">
                <span className="psheet-sr">Row actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((p, r) => (
              <tr key={p.id}>
                {visible.map((c, i) => {
                  const current = changes[p.id]?.[c.id] ?? value(p, c.id);
                  const cell = `${r}:${i}`;
                  if (c.id === 'sku')
                    return (
                      <td
                        key={c.id}
                        className="psheet-barcodes"
                        style={{ minWidth: c.width, position: 'sticky', left: pinnedLeft(i) }}
                      >
                        {(p.barcodes ?? []).length ? (
                          <span title={(p.barcodes ?? []).join(', ')}>
                            {(p.barcodes ?? []).slice(0, 3).join(' · ')}
                            {(p.barcodes?.length ?? 0) > 3 && (
                              <small> +{(p.barcodes?.length ?? 0) - 3} more</small>
                            )}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                    );
                  return (
                    <td
                      key={c.id}
                      className={changes[p.id]?.[c.id] !== undefined ? 'sheet-changed' : ''}
                      style={{
                        minWidth: c.width,
                        ...(i < 2 ? { position: 'sticky', left: pinnedLeft(i) } : {}),
                      }}
                    >
                      {c.type === 'dropdown' ? (
                        <select
                          aria-label={p.sku + ' ' + c.label}
                          data-sheet-cell={cell}
                          value={current}
                          onKeyDown={(e) => moveFocus(e, r, i)}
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
                          data-sheet-cell={cell}
                          type={c.type === 'date' ? 'date' : 'text'}
                          inputMode={c.type === 'number' ? 'decimal' : undefined}
                          className={c.type === 'number' ? 'num' : undefined}
                          value={current}
                          onKeyDown={(e) => moveFocus(e, r, i)}
                          onPaste={(e) => paste(e, r, i)}
                          onChange={(e) => update(p.id, c.id, e.target.value)}
                        />
                      )}
                    </td>
                  );
                })}
                {SHOW_STOCK && <td className="num">{p.available}</td>}
                <td className="psheet-rowact">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`${p.published ? 'Archive' : 'Delete'} ${p.sku}`}
                    title={p.published ? 'Hide from the shop (reversible)' : 'Delete this draft'}
                    onClick={() => void removeRow(p)}
                  >
                    {p.published ? <Archive size={15} /> : <Trash2 size={15} />}
                  </button>
                </td>
              </tr>
            ))}
            {newRows.map((row, n) => {
              const r = items.length + n;
              return (
                <tr key={row.key} className="psheet-newrow">
                  {visible.map((c, i) =>
                    c.id === 'sku' ? (
                      <td
                        key={c.id}
                        className="psheet-barcodes muted"
                        style={{ minWidth: c.width, position: 'sticky', left: pinnedLeft(i) }}
                      >
                        After receiving
                      </td>
                    ) : (
                      <td
                        key={c.id}
                        className={row.cells[c.id]?.trim() ? 'sheet-changed' : ''}
                        style={{
                          minWidth: c.width,
                          ...(i < 2 ? { position: 'sticky', left: pinnedLeft(i) } : {}),
                        }}
                      >
                        {c.type === 'dropdown' ? (
                          <select
                            aria-label={`New row ${n + 1} ${c.label}`}
                            data-sheet-cell={`${r}:${i}`}
                            value={row.cells[c.id] ?? ''}
                            onKeyDown={(e) => moveFocus(e, r, i)}
                            onChange={(e) => setNewCell(row.key, c.id, e.target.value)}
                          >
                            <option value="">—</option>
                            {c.options.map((o) => (
                              <option key={o}>{o}</option>
                            ))}
                          </select>
                        ) : (
                          <input
                            aria-label={`New row ${n + 1} ${c.label}`}
                            data-sheet-cell={`${r}:${i}`}
                            type={c.type === 'date' ? 'date' : 'text'}
                            inputMode={c.type === 'number' ? 'decimal' : undefined}
                            className={c.type === 'number' ? 'num' : undefined}
                            placeholder={
                              c.id === 'sku' ? 'Auto' : c.id === 'name' ? 'New model' : ''
                            }
                            value={row.cells[c.id] ?? ''}
                            onKeyDown={(e) => moveFocus(e, r, i)}
                            onPaste={(e) => paste(e, r, i)}
                            onChange={(e) => setNewCell(row.key, c.id, e.target.value)}
                          />
                        )}
                      </td>
                    ),
                  )}
                  <td className="num">—</td>
                  <td className="psheet-rowact">
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove new row ${n + 1}`}
                      title="Remove this new row"
                      onClick={() => setNewRows((old) => old.filter((x) => x.key !== row.key))}
                    >
                      <X size={15} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="psheet-foot">
        <button type="button" className="btn btn-small" onClick={addRow}>
          <Plus size={15} /> Add row
        </button>
      </div>
      {!items.length && !newRows.length && (
        <p className="muted">No products match the filters above. Use Add row to create one.</p>
      )}
    </section>
  );
}
