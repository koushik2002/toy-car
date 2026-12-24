import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Check, Columns3, Pencil, Plus, RotateCcw, Tag, Trash2, X } from 'lucide-react';
import { apiBase, money, mutate, send, request } from '../api';
import { Badge, Modal, ErrorPanel, Empty, useUI } from '../ui';
import { useResource } from '../useResource';
import { newKey, rupeesToPaise, useRole } from './shared';
import { RowMenu, type RowMenuItem } from './InventoryRowMenu';
import { EditableBarcode } from './EditableBarcode';
import './inventory.css';

type Unit = {
  id: string;
  productId: string;
  rack: string;
  notes: string;
  conditionNote: string;
  saleReference: string | null;
  serialCode: string;
  name: string;
  sku: string;
  state: string;
  stockType: string;
  stockSource: string;
  purchasePricePaise: number | null;
  customFields?: Record<string, string>;
};

/** The editable columns (saved with PATCH /admin/units/:id/details), in on-screen order. */
const sources = ['Vendor', 'Other', 'Unknown', 'Opened pack'];
const stockTypes = ['Regular', 'Custom'];
/** One column of the sheet: a built-in editable field, or one of the owner's own columns. */
type Col = {
  key: string;
  label: string;
  max: number;
  kind: 'select' | 'cost' | 'text' | 'number' | 'date';
  options?: readonly string[];
};
type SheetColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
const builtinCols: Record<string, Col> = {
  stockType: { key: 'stockType', label: 'Type', max: 10, kind: 'select', options: stockTypes },
  stockSource: { key: 'stockSource', label: 'Source', max: 20, kind: 'select', options: sources },
  cost: { key: 'cost', label: 'Cost ₹', max: 12, kind: 'cost' },
};
const defaultColumns: SheetColumn[] = Object.values(builtinCols).map((c) => ({
  id: c.key,
  label: c.label,
  type: 'text',
  visible: true,
}));
const isCustom = (id: string) => id.startsWith('custom-');
type Field = string;
const MAX_COST_RUPEES = 1_000_000;

/** Visible columns in saved order; built-ins missing from the saved layout are added back. */
function toCols(defs: SheetColumn[]): Col[] {
  const known = new Set(defs.map((d) => d.id));
  return [...defs, ...defaultColumns.filter((d) => !known.has(d.id))].flatMap((d) =>
    !d.visible
      ? []
      : isCustom(d.id)
        ? [{ key: d.id, label: d.label, max: 500, kind: d.type } as Col]
        : builtinCols[d.id]
          ? [builtinCols[d.id]]
          : [],
  );
}

/** What a cell shows for a piece: the source name, or the cost in rupees (blank when unknown). */
function cellValue(u: Unit, f: Field) {
  if (isCustom(f)) return u.customFields?.[f] ?? '';
  if (f === 'cost') return u.purchasePricePaise == null ? '' : String(u.purchasePricePaise / 100);
  return f === 'stockType' ? u.stockType : u.stockSource;
}

/** Cost text from a cell as paise: null for blank (unknown), undefined when it is not a valid amount. */
function costPaise(text: string): number | null | undefined {
  const t = text.trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > MAX_COST_RUPEES) return undefined;
  return Math.round(n * 100);
}
type Draft = { base: Unit; values: Record<Field, string> };
const SAVE_CONCURRENCY = 3;

const stateTone: Record<string, string> = {
  available: 'available',
  reserved: 'shipped',
  sold: 'confirmed',
  frozen: 'frozen',
  quarantine: 'pending',
  missing: 'missing',
};
const stateLabel = (state: string) => state.charAt(0).toUpperCase() + state.slice(1);

function matchOption(options: readonly string[], text: string) {
  return options.find((o) => o.toLowerCase() === text.trim().toLowerCase());
}

export function InventoryPieces({
  search,
  searchBox,
  onDirtyChange,
}: {
  search: string;
  searchBox: ReactNode;
  onDirtyChange?: (changes: number) => void;
}) {
  const { superAdmin, manager, csrfToken } = useRole();
  const ui = useUI();
  const resource = useResource<{ units: Unit[] }>(
    `/admin/units?limit=100&q=${encodeURIComponent(search)}`,
  );
  const columnsResource = useResource<{ columns: SheetColumn[] }>('/admin/inventory-columns');
  const [defs, setDefs] = useState<SheetColumn[]>(defaultColumns);
  const [panel, setPanel] = useState(false);
  const [newColumn, setNewColumn] = useState('');
  const [newType, setNewType] = useState<SheetColumn['type']>('text');
  const [columnError, setColumnError] = useState('');
  useEffect(() => {
    if (columnsResource.data) setDefs(columnsResource.data.columns);
  }, [columnsResource.data]);
  const cols = toCols(defs);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  // Values saved in this session, applied over the loaded list until it is fetched again.
  const [saved, setSaved] = useState<{ data: unknown; units: Record<string, Partial<Unit>> }>({
    data: null,
    units: {},
  });
  const [pack, setPack] = useState<Unit | null>(null);
  const [transfer, setTransfer] = useState<Unit | null>(null);
  const table = useRef<HTMLTableElement>(null);

  const loaded = resource.data?.units ?? [];
  const units =
    saved.data === resource.data
      ? loaded.map((u) => (saved.units[u.id] ? { ...u, ...saved.units[u.id] } : u))
      : loaded;
  const changes = Object.values(drafts).reduce((n, d) => n + Object.keys(d.values).length, 0);
  const changedRows = Object.keys(drafts).length;

  useEffect(() => onDirtyChange?.(changes), [changes, onDirtyChange]);
  useEffect(() => {
    if (!changes) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    // In-app links (sidebar, row menus) skip beforeunload, so confirm those clicks too.
    const leave = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.('a[href]');
      if (!link || link.getAttribute('target') === '_blank') return;
      if (!window.confirm(`Leave without saving ${changes} inventory changes?`)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', leave, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', leave, true);
    };
  }, [changes]);

  const value = (u: Unit, f: Field) => drafts[u.id]?.values[f] ?? cellValue(u, f);

  const update = useCallback((u: Unit, f: Field, next: string) => {
    setDrafts((old) => {
      const draft = old[u.id] ?? { base: u, values: {} };
      const values = { ...draft.values };
      if (next === cellValue(draft.base, f)) delete values[f];
      else values[f] = next;
      const result = { ...old };
      if (Object.keys(values).length) result[u.id] = { base: draft.base, values };
      else delete result[u.id];
      return result;
    });
  }, []);

  function focusCell(row: number, col: number) {
    const cell = table.current?.querySelector<HTMLInputElement | HTMLSelectElement>(
      `[data-cell="${row}:${col}"]`,
    );
    if (!cell) return false;
    cell.focus();
    if (cell instanceof HTMLInputElement) cell.select();
    return true;
  }

  function onCellKey(event: KeyboardEvent<HTMLElement>, row: number, col: number) {
    const u = units[row];
    if (event.key === 'Tab') {
      const linear = row * cols.length + col + (event.shiftKey ? -1 : 1);
      if (linear < 0 || linear >= units.length * cols.length) return;
      event.preventDefault();
      focusCell(Math.floor(linear / cols.length), linear % cols.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      focusCell(row + (event.shiftKey ? -1 : 1), col);
    } else if (event.key === 'Escape' && u) {
      event.preventDefault();
      const base = drafts[u.id]?.base ?? u;
      update(u, cols[col].key, cellValue(base, cols[col].key));
    } else if (
      event.target instanceof HTMLInputElement &&
      (event.key === 'ArrowDown' || event.key === 'ArrowUp')
    ) {
      if (focusCell(row + (event.key === 'ArrowDown' ? 1 : -1), col)) event.preventDefault();
    }
  }

  function onCellPaste(event: ClipboardEvent<HTMLElement>, row: number, col: number) {
    const text = event.clipboardData.getData('text');
    if (!text.includes('\t') && !text.includes('\n')) {
      if (event.target instanceof HTMLSelectElement) {
        event.preventDefault();
        const field = cols[col];
        const options = field.options ?? [];
        const match = matchOption(options, text);
        if (match && units[row]) update(units[row], field.key, match);
        else setNotice(`“${text.trim()}” is not valid here. Use ${options.join(', ')}.`);
      }
      return;
    }
    event.preventDefault();
    const grid = text
      .replace(/\r/g, '')
      .replace(/\n+$/, '')
      .split('\n')
      .map((line) => line.split('\t'));
    let applied = 0,
      skipped = 0;
    grid.forEach((line, r) =>
      line.forEach((cell, c) => {
        const u = units[row + r],
          field = cols[col + c];
        if (!u || !field) return void skipped++;
        let next: string | undefined = cell;
        if (field.options) next = matchOption(field.options, cell);
        else if (field.kind === 'cost')
          next = costPaise(cell) === undefined || u.state === 'sold' ? undefined : cell;
        else if (field.kind === 'number' && cell.trim() && !Number.isFinite(Number(cell)))
          next = undefined;
        else if (cell.length > field.max) next = undefined;
        if (next === undefined) return void skipped++;
        update(u, field.key, next);
        applied++;
      }),
    );
    setNotice(
      `Pasted ${applied} cell${applied === 1 ? '' : 's'}` +
        (skipped
          ? ` · ${skipped} skipped (outside the table, not a valid source or amount, or a sold piece)`
          : '.'),
    );
  }

  function discard() {
    setDrafts({});
    setErrors({});
    setNotice('');
  }

  async function save() {
    if (saving || !changedRows) return;
    setSaving(true);
    setNotice('');
    const queue = Object.entries(drafts);
    const failed: Record<string, string> = {};
    const done: Record<string, Partial<Unit>> = {};
    async function worker() {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [id, { base, values }] = next;
        const body: Record<string, unknown> = {};
        const result: Partial<Unit> = {};
        if (values.stockType !== undefined) {
          body.stockType = values.stockType;
          body.previousStockType = base.stockType;
          result.stockType = values.stockType;
        }
        if (values.stockSource !== undefined) {
          body.stockSource = values.stockSource;
          body.previousSource = base.stockSource;
          result.stockSource = values.stockSource;
        }
        const customBody: Record<string, string> = {};
        const customProblem = Object.entries(values).find(([key, val]) => {
          if (!isCustom(key)) return false;
          customBody[key] = val.trim();
          const kind =
            cols.find((c) => c.key === key)?.kind ?? defs.find((d) => d.id === key)?.type;
          return kind === 'number' && val.trim() !== '' && !Number.isFinite(Number(val));
        });
        if (customProblem) {
          failed[id] =
            `“${defs.find((d) => d.id === customProblem[0])?.label ?? 'A column'}” needs a number.`;
          continue;
        }
        if (Object.keys(customBody).length) {
          const merged = { ...(base.customFields ?? {}) };
          for (const [key, val] of Object.entries(customBody))
            if (val) merged[key] = val;
            else delete merged[key];
          result.customFields = merged;
        }
        if (values.cost !== undefined) {
          const paise = costPaise(values.cost);
          if (paise === undefined) {
            failed[id] =
              `Cost must be an amount from 0 to ${MAX_COST_RUPEES.toLocaleString('en-IN')} rupees, or blank if unknown.`;
            continue;
          }
          body.purchasePricePaise = paise;
          body.previousPurchasePricePaise = base.purchasePricePaise;
          result.purchasePricePaise = paise;
        }
        try {
          if (Object.keys(body).length)
            await send('PATCH', `/admin/units/${id}/details`, body, csrfToken);
          if (Object.keys(customBody).length)
            await send(
              'PATCH',
              `/admin/units/${id}/custom-fields`,
              { customFields: customBody },
              csrfToken,
            );
          done[id] = result;
        } catch (error) {
          failed[id] = (error as Error).message;
        }
      }
    }
    await Promise.all(Array.from({ length: SAVE_CONCURRENCY }, worker));
    setSaved((old) => ({
      data: resource.data,
      units: { ...(old.data === resource.data ? old.units : {}), ...done },
    }));
    setDrafts((old) => {
      const rest = { ...old };
      for (const id of Object.keys(done)) delete rest[id];
      return rest;
    });
    setErrors(failed);
    setSaving(false);
    const ok = Object.keys(done).length,
      bad = Object.keys(failed).length;
    if (bad) ui.toast(`${ok} saved, ${bad} could not be saved. See the highlighted rows.`, true);
    else ui.toast(`Saved ${ok} piece${ok === 1 ? '' : 's'}.`);
  }

  const saveDefs = async (next: SheetColumn[]) => {
    setColumnError('');
    try {
      await send('PUT', '/admin/inventory-columns', { columns: next }, csrfToken);
      setDefs(next);
      columnsResource.reload();
    } catch (error) {
      setColumnError((error as Error).message);
    }
  };
  function addColumn() {
    const label = newColumn.trim();
    if (!label) return;
    const taken = [...defs, ...defaultColumns].some(
      (d) => d.label.trim().toLowerCase() === label.toLowerCase(),
    );
    if (taken) {
      setColumnError(`A column called “${label}” already exists. Choose another name.`);
      return;
    }
    setNewColumn('');
    void saveDefs([
      ...(defs.length ? defs : defaultColumns),
      { id: 'custom-' + crypto.randomUUID(), label, type: newType, visible: true },
    ]);
  }
  function removeColumn(column: SheetColumn) {
    if (!window.confirm(`Delete the column “${column.label}” and everything typed in it?`)) return;
    setDrafts((old) =>
      Object.fromEntries(
        Object.entries(old).flatMap(([id, d]) => {
          const values = Object.fromEntries(
            Object.entries(d.values).filter(([key]) => key !== column.id),
          );
          return Object.keys(values).length ? [[id, { ...d, values }]] : [];
        }),
      ),
    );
    void saveDefs(defs.filter((d) => d.id !== column.id));
  }

  function stopEditing() {
    if (changes && !window.confirm(`Discard ${changes} unsaved changes?`)) return;
    discard();
    setEditing(false);
  }

  function revertRow(id: string) {
    setDrafts(({ [id]: _drop, ...rest }) => rest);
    setErrors(({ [id]: _drop, ...rest }) => rest);
  }

  const columns = 4 + cols.length;
  return (
    <>
      <div className="admin-toolbar inv-toolbar">
        {searchBox}
        <span className="inv-toolbar-meta muted">
          {!resource.data
            ? ''
            : units.length === 100
              ? 'Showing the first 100 pieces'
              : `${units.length} piece${units.length === 1 ? '' : 's'}`}
        </span>
        {superAdmin && (
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={panel}
            onClick={() => setPanel(!panel)}
          >
            <Columns3 size={15} /> Columns
          </button>
        )}
        {manager && (
          <button
            type="button"
            className={`btn btn-small inv-edit-toggle${editing ? ' active' : ''}`}
            aria-pressed={editing}
            disabled={!superAdmin}
            title={
              superAdmin
                ? undefined
                : 'Only the super admin can edit in bulk. Sign in as the super admin.'
            }
            onClick={() => (editing ? stopEditing() : setEditing(true))}
          >
            {editing ? <Check size={15} /> : <Pencil size={15} />}
            {editing ? 'Done' : 'Edit'}
          </button>
        )}
      </div>
      {panel && superAdmin && (
        <div className="psheet-columns inv-columns" role="group" aria-label="Spreadsheet columns">
          <div className="psheet-columns-head">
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
            {(defs.length
              ? [...defs, ...defaultColumns.filter((d) => !defs.some((x) => x.id === d.id))]
              : defaultColumns
            ).map((c) => (
              <li key={c.id}>
                <input
                  type="checkbox"
                  aria-label={'Show ' + c.label}
                  checked={c.visible}
                  onChange={(e) =>
                    void saveDefs(
                      (defs.length ? defs : defaultColumns)
                        .concat(defaultColumns.filter((d) => !defs.some((x) => x.id === d.id)))
                        .map((d) => (d.id === c.id ? { ...d, visible: e.target.checked } : d)),
                    )
                  }
                />
                {isCustom(c.id) ? (
                  <>
                    <input
                      aria-label={'Heading ' + c.id}
                      defaultValue={c.label}
                      onBlur={(e) => {
                        const label = e.target.value.trim();
                        if (label && label !== c.label)
                          void saveDefs(defs.map((d) => (d.id === c.id ? { ...d, label } : d)));
                      }}
                    />
                    <span className="psheet-type">{c.type}</span>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={'Delete column ' + c.label}
                      onClick={() => removeColumn(c)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </>
                ) : (
                  <span className="psheet-type">{c.label} (built in)</span>
                )}
              </li>
            ))}
          </ul>
          <form
            className="psheet-add"
            onSubmit={(e) => {
              e.preventDefault();
              addColumn();
            }}
          >
            <input
              aria-label="New column name"
              placeholder="New column, e.g. Shelf, Box no., Grade"
              value={newColumn}
              onChange={(e) => setNewColumn(e.target.value)}
            />
            <select
              aria-label="New column type"
              value={newType}
              onChange={(e) => setNewType(e.target.value as SheetColumn['type'])}
            >
              <option value="text">Text</option>
              <option value="number">Number</option>
              <option value="date">Date</option>
            </select>
            <button className="btn btn-small" disabled={!newColumn.trim()}>
              <Plus size={15} /> Add column
            </button>
          </form>
          {columnError && (
            <p role="alert" className="form-error">
              {columnError}
            </p>
          )}
        </div>
      )}
      {resource.error ? (
        <ErrorPanel error={resource.error} retry={resource.reload} />
      ) : (
        <section className={`panel table-panel inv-panel${editing ? ' is-editing' : ''}`}>
          {resource.loading ? (
            <p role="status">Loading pieces…</p>
          ) : !units.length ? (
            <Empty title="No matching pieces" />
          ) : (
            <div className="table-wrap inv-table-wrap">
              <table ref={table} className={`inv-table${editing ? ' product-sheet' : ''}`}>
                <colgroup>
                  <col className="inv-col-code" />
                  <col className="inv-col-product" />
                  <col className="inv-col-state" />
                  {cols.map((f) => (
                    <col
                      key={f.key}
                      className={
                        f.key === 'stockType'
                          ? 'inv-col-type'
                          : f.kind === 'select'
                            ? 'inv-col-source'
                            : f.kind === 'cost'
                              ? 'inv-col-cost'
                              : 'inv-col-custom'
                      }
                    />
                  ))}
                  <col className="inv-col-actions" />
                </colgroup>
                <thead>
                  <tr>
                    <th className="inv-sticky-col">Barcode</th>
                    <th>Product / SKU</th>
                    <th>State</th>
                    {cols.map((f) => (
                      <th
                        key={f.key}
                        className={f.kind === 'cost' || f.kind === 'number' ? 'inv-num' : undefined}
                      >
                        {f.label}
                      </th>
                    ))}
                    <th>
                      <span className="inv-sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {units.map((u, row) => {
                    const draft = drafts[u.id];
                    const error = errors[u.id];
                    const menu: RowMenuItem[] = [];
                    if (superAdmin)
                      menu.push({
                        label: 'Barcode & freeze',
                        to: `/admin/settings?serial=${encodeURIComponent(u.serialCode)}`,
                      });
                    if (u.state === 'available')
                      menu.push({ label: 'Open pack', onSelect: () => setPack(u) });
                    if (superAdmin && u.state === 'available')
                      menu.push({ label: 'Move to another model', onSelect: () => setTransfer(u) });
                    return (
                      <Fragment key={u.id}>
                        <tr className={error ? 'inv-row-failed' : draft ? 'inv-row-dirty' : ''}>
                          <td className="inv-sticky-col inv-code">
                            <EditableBarcode
                              unitId={u.id}
                              serialCode={u.serialCode}
                              onSaved={() => resource.reload()}
                            />
                          </td>
                          <td className="inv-product">
                            <span className="inv-ellipsis" title={u.name}>
                              {u.name}
                            </span>
                            <small>{u.sku}</small>
                          </td>
                          <td>
                            <Badge
                              status={stateTone[u.state] ?? u.state}
                              label={stateLabel(u.state)}
                            />
                          </td>
                          {cols.map((f, col) => {
                            const current = value(u, f.key);
                            const changed = draft?.values[f.key] !== undefined;
                            const name = `${u.serialCode} ${f.label}`;
                            const numeric = f.kind === 'cost' || f.kind === 'number';
                            const locked = f.kind === 'cost' && u.state === 'sold';
                            if (!editing || locked)
                              return (
                                <td key={f.key} className={numeric ? 'inv-num' : undefined}>
                                  {f.kind === 'cost' ? (
                                    u.purchasePricePaise == null ? (
                                      <span className="muted">Unknown</span>
                                    ) : (
                                      <span
                                        title={locked ? 'Sold pieces keep their cost' : undefined}
                                      >
                                        {money(u.purchasePricePaise)}
                                      </span>
                                    )
                                  ) : (
                                    <span className="inv-ellipsis" title={current || undefined}>
                                      {current || <span className="muted">—</span>}
                                    </span>
                                  )}
                                </td>
                              );
                            return (
                              <td
                                key={f.key}
                                className={[
                                  changed ? 'sheet-changed' : '',
                                  numeric ? 'inv-num' : '',
                                ]
                                  .filter(Boolean)
                                  .join(' ')}
                              >
                                {f.options ? (
                                  <select
                                    aria-label={name}
                                    data-cell={`${row}:${col}`}
                                    value={current}
                                    disabled={saving}
                                    onChange={(e) => update(u, f.key, e.target.value)}
                                    onKeyDown={(e) => onCellKey(e, row, col)}
                                    onPaste={(e) => onCellPaste(e, row, col)}
                                  >
                                    {!f.options.includes(current) && <option>{current}</option>}
                                    {f.options.map((s) => (
                                      <option key={s}>{s}</option>
                                    ))}
                                  </select>
                                ) : (
                                  <input
                                    aria-label={name}
                                    data-cell={`${row}:${col}`}
                                    value={current}
                                    maxLength={f.max}
                                    readOnly={saving}
                                    type={f.kind === 'date' ? 'date' : 'text'}
                                    inputMode={numeric ? 'decimal' : undefined}
                                    placeholder={f.kind === 'cost' ? 'Unknown' : '—'}
                                    onChange={(e) => update(u, f.key, e.target.value)}
                                    onKeyDown={(e) => onCellKey(e, row, col)}
                                    onPaste={(e) => onCellPaste(e, row, col)}
                                  />
                                )}
                              </td>
                            );
                          })}
                          <td>
                            <div className="inv-actions">
                              <a
                                className="icon-btn inv-icon-btn"
                                href={`${apiBase}/admin/units/${u.id}/label.svg`}
                                target="_blank"
                                rel="noreferrer"
                                aria-label={`View label for ${u.serialCode}`}
                                title="View label"
                              >
                                <Tag size={15} />
                              </a>
                              <RowMenu label={`More actions for ${u.serialCode}`} items={menu} />
                            </div>
                          </td>
                        </tr>
                        {error && (
                          <tr className="inv-error-row">
                            <td colSpan={columns}>
                              <span role="alert">
                                {u.serialCode} was not saved: {error}
                              </span>
                              {draft && (
                                <button
                                  type="button"
                                  className="btn btn-small"
                                  onClick={() => revertRow(u.id)}
                                >
                                  <RotateCcw size={13} /> Revert row
                                </button>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {editing && (
            <div className="inv-savebar" role="region" aria-label="Unsaved inventory changes">
              <span aria-live="polite">
                {changes
                  ? `${changes} change${changes === 1 ? '' : 's'} in ${changedRows} piece${changedRows === 1 ? '' : 's'}`
                  : 'No changes yet'}
                {notice && <span className="inv-notice"> · {notice}</span>}
              </span>
              <div className="inv-savebar-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={!changes || saving}
                  onClick={discard}
                >
                  Discard
                </button>
                <button
                  type="button"
                  className="btn btn-small btn-primary"
                  disabled={!changes || saving}
                  onClick={() => void save()}
                >
                  {saving ? 'Saving…' : 'Save changes'}
                </button>
              </div>
            </div>
          )}
        </section>
      )}
      {pack && (
        <PackDialog
          unit={pack}
          onClose={() => setPack(null)}
          onSaved={() => {
            setPack(null);
            resource.reload();
          }}
        />
      )}
      {transfer && (
        <TransferDialog
          unit={transfer}
          onClose={() => setTransfer(null)}
          onSaved={() => {
            setTransfer(null);
            resource.reload();
          }}
        />
      )}
    </>
  );
}

function PackDialog({
  unit,
  onClose,
  onSaved,
}: {
  unit: Unit;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { csrfToken } = useRole();
  const [count, setCount] = useState(6);
  const createRows = (quantity: number) =>
    Array.from({ length: quantity }, (_, i) => ({
      name: `${unit.name} · piece ${i + 1}`,
      price: '',
      cost:
        unit.purchasePricePaise === null
          ? ''
          : String(
              (Math.floor(unit.purchasePricePaise / quantity) +
                (i < unit.purchasePricePaise % quantity ? 1 : 0)) /
                100,
            ),
    }));
  const [rows, setRows] = useState(() => createRows(6));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [entryId] = useState(newKey);
  const total = rows.reduce((sum, row) => sum + rupeesToPaise(row.cost), 0);
  const valid = unit.purchasePricePaise === null || total === unit.purchasePricePaise;
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      await mutate(
        `/admin/units/${unit.id}/open-pack`,
        {
          entryId,
          children: rows.map((row) => ({
            name: row.name.trim(),
            sellingPricePaise: rupeesToPaise(row.price),
            purchasePricePaise: unit.purchasePricePaise === null ? null : rupeesToPaise(row.cost),
          })),
        },
        csrfToken,
      );
      onSaved();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Open a pack" onClose={onClose} className="wide-modal">
      <form onSubmit={save}>
        <p>
          {unit.name} · {unit.serialCode}
        </p>
        <label>
          Number of loose cars
          <input
            type="number"
            min="2"
            max="50"
            value={count}
            required
            disabled={busy}
            onChange={(e) => {
              const number = Number(e.target.value);
              setCount(number);
              if (Number.isInteger(number) && number >= 2 && number <= 50)
                setRows(createRows(number));
            }}
          />
        </label>
        <p>
          Pack cost {unit.purchasePricePaise === null ? 'Unknown' : money(unit.purchasePricePaise)}{' '}
          · allocated {unit.purchasePricePaise === null ? 'Unknown' : money(total)}
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Piece name</th>
                <th>Purchase price (₹)</th>
                <th>Selling price (₹)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i}>
                  <td>
                    <input
                      aria-label={`Piece ${i + 1} name`}
                      value={row.name}
                      required
                      minLength={2}
                      maxLength={200}
                      onChange={(e) =>
                        setRows(rows.map((r, j) => (j === i ? { ...r, name: e.target.value } : r)))
                      }
                    />
                  </td>
                  <td>
                    <input
                      aria-label={`Piece ${i + 1} cost`}
                      type="number"
                      min="0"
                      step=".01"
                      disabled={unit.purchasePricePaise === null || busy}
                      required={unit.purchasePricePaise !== null}
                      value={row.cost}
                      placeholder="Unknown"
                      onChange={(e) =>
                        setRows(rows.map((r, j) => (j === i ? { ...r, cost: e.target.value } : r)))
                      }
                    />
                  </td>
                  <td>
                    <input
                      aria-label={`Piece ${i + 1} selling price`}
                      required
                      type="number"
                      min="0"
                      step=".01"
                      value={row.price}
                      onChange={(e) =>
                        setRows(rows.map((r, j) => (j === i ? { ...r, price: e.target.value } : r)))
                      }
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!valid && <p role="alert">The child costs must equal the pack cost.</p>}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <p>
          Review: one pack leaves stock, {rows.length} individually numbered custom cars enter
          stock.
        </p>
        <button className="btn btn-primary" disabled={busy || !valid || count !== rows.length}>
          Confirm pack opening
        </button>
      </form>
    </Modal>
  );
}

/** Moves an available piece to the correct model (POST /admin/units/:id/transfer). */
function TransferDialog({
  unit,
  onClose,
  onSaved,
}: {
  unit: Unit;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { csrfToken } = useRole(),
    [target, setTarget] = useState(''),
    [targetSku, setTargetSku] = useState(''),
    [targetName, setTargetName] = useState(''),
    [reason, setReason] = useState(''),
    [key] = useState(newKey),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function find() {
    setError('');
    try {
      const result = await request<{ items: { id: string; sku: string; name: string }[] }>(
        `/admin/products?q=${encodeURIComponent(targetSku)}`,
      );
      const match = result.items.find(
        (p) => p.sku.toUpperCase() === targetSku.trim().toUpperCase(),
      );
      if (!match) throw new Error('Enter an existing SKU.');
      setTarget(match.id);
      setTargetName(match.name);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function transfer(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await mutate(
        `/admin/units/${unit.id}/transfer`,
        { targetProductId: target, previousProductId: unit.productId, reason, entryId: key },
        csrfToken,
      );
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={`Move ${unit.serialCode} to another model`} onClose={onClose}>
      <form className="billing-form" onSubmit={transfer}>
        <p className="muted">
          Currently {unit.name} · {unit.sku}
        </p>
        <label>
          New model SKU
          <input
            value={targetSku}
            onChange={(e) => {
              setTargetSku(e.target.value);
              setTarget('');
              setTargetName('');
            }}
          />
        </label>
        <button type="button" className="btn" onClick={() => void find()}>
          Find model
        </button>
        {targetName && (
          <p>
            Move {unit.serialCode} from {unit.name} to {targetName}.
          </p>
        )}
        <label>
          Reason (optional)
          <input value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        <button className="btn btn-primary" disabled={!target || target === unit.productId || busy}>
          Confirm transfer
        </button>
      </form>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
    </Modal>
  );
}
