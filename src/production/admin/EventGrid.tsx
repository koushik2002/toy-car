import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Columns3, Download, Plus, Trash2, X } from 'lucide-react';
import { request, send } from '../api';
import { useRole } from './shared';
import './events.css';

/* A small Excel-style grid shared by every Events screen. It mirrors the Products spreadsheet:
   real inputs in every cell, Tab / Enter / arrow keys, pasting from Excel, + Add row, a delete
   control per row, a Columns panel, and an "N unsaved · Discard · Save" bar. */

export type GridColumn = {
  id: string;
  label: string;
  kind: 'text' | 'number' | 'date' | 'select' | 'static';
  width?: number;
  options?: { value: string; label: string }[];
  render?: (row: GridRow) => ReactNode;
  /** Plain text used for CSV export and the empty-value dash of static cells. */
  text?: (row: GridRow) => string;
  /** The column always stays visible. */
  pinned?: boolean;
  custom?: boolean;
  editable?: (row: GridRow) => boolean;
};
export type GridRow = {
  key: string;
  values: Record<string, string>;
  draft?: boolean;
  meta?: unknown;
  /** Hide the delete control for this row. */
  keep?: boolean;
  /** Cells of this row cannot be edited. */
  locked?: boolean;
};
export type Edits = Record<string, Record<string, string>>;

export type CustomColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
export type Scope = 'events' | 'stock' | 'expenses';
const changedEvent = 'tinykars-event-columns';
const maxColumns = 30;

/** Owner-defined columns of one sheet, kept in step between screens. */
export function useEventColumns(scope?: Scope) {
  const { csrfToken } = useRole();
  const [custom, setCustom] = useState<CustomColumn[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    const load = () =>
      void request<{ columns: CustomColumn[]; hidden: string[] }>(`/admin/event-columns/${scope}`, {
        signal: controller.signal,
      }).then(
        (result) => {
          setCustom(result.columns);
          setHidden(result.hidden);
        },
        (failure: Error) => {
          if (failure.name !== 'AbortError') setError(failure.message);
        },
      );
    load();
    window.addEventListener(changedEvent, load);
    return () => {
      controller.abort();
      window.removeEventListener(changedEvent, load);
    };
  }, [scope]);
  const save = useCallback(
    async (nextCustom: CustomColumn[], nextHidden: string[]) => {
      if (!scope) return;
      const before = { custom, hidden };
      setCustom(nextCustom);
      setHidden(nextHidden);
      setError('');
      try {
        await send(
          'PUT',
          `/admin/event-columns/${scope}`,
          { columns: nextCustom, hidden: nextHidden },
          csrfToken,
        );
        window.dispatchEvent(new Event(changedEvent));
      } catch (failure) {
        setCustom(before.custom);
        setHidden(before.hidden);
        setError((failure as Error).message);
      }
    },
    [scope, custom, hidden, csrfToken],
  );
  return { custom, hidden, save, error };
}

/** Separates the owner's own columns from the built-in ones in a set of edited cells. */
export function splitCells(cells: Record<string, string>) {
  const fields: Record<string, string> = {};
  const customFields: Record<string, string> = {};
  for (const [key, cell] of Object.entries(cells))
    (key.startsWith('custom-') ? customFields : fields)[key] = cell;
  return { fields, customFields };
}

/** Rupees typed in a cell; blank means "not set". */
export function rupeeCell(cell: string | undefined) {
  const text = (cell ?? '').replace(/[,₹\s]/g, '');
  if (!text) return null;
  const rupees = Number(text);
  if (!Number.isFinite(rupees)) throw new Error(`“${cell}” is not a valid amount.`);
  return Math.round(rupees * 100);
}

export function useGridState() {
  const [edits, setEdits] = useState<Edits>({});
  const [drafts, setDrafts] = useState<GridRow[]>([]);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const counter = useRef(0);
  const filled = (row: GridRow) =>
    row.meta !== undefined || Object.values(row.values).some((cell) => cell.trim());
  const dirty = Object.keys(edits).length + drafts.filter(filled).length + removed.size;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  return {
    edits,
    drafts,
    removed,
    dirty,
    filledDrafts: drafts.filter(filled),
    setCell(row: GridRow, column: string, value: string) {
      if (row.draft)
        setDrafts((old) =>
          old.map((item) =>
            item.key === row.key ? { ...item, values: { ...item.values, [column]: value } } : item,
          ),
        );
      else setEdits((old) => ({ ...old, [row.key]: { ...old[row.key], [column]: value } }));
    },
    addDraft(values: Record<string, string> = {}, meta?: unknown) {
      const key = `draft-${++counter.current}`;
      setDrafts((old) => [...old, { key, values, draft: true, meta }]);
      return key;
    },
    patchDraft(key: string, values: Record<string, string>, meta?: unknown) {
      setDrafts((old) =>
        old.map((item) =>
          item.key === key
            ? {
                ...item,
                values: { ...item.values, ...values },
                ...(meta !== undefined ? { meta } : {}),
              }
            : item,
        ),
      );
    },
    removeRow(row: GridRow) {
      if (row.draft) setDrafts((old) => old.filter((item) => item.key !== row.key));
      else
        setRemoved((old) => {
          const next = new Set(old);
          if (!next.delete(row.key)) next.add(row.key);
          return next;
        });
    },
    clear() {
      setEdits({});
      setDrafts([]);
      setRemoved(new Set());
    },
  };
}
export type GridState = ReturnType<typeof useGridState>;

export const dash = '—';
const csvCell = (text: string) => (/[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

export function EventGrid({
  label,
  columns,
  rows,
  grid,
  scope,
  readOnly = false,
  canAdd = false,
  canDelete = false,
  addLabel = 'Add row',
  onAddRow,
  onSave,
  onCellEnter,
  onPasteMatrix,
  csvName,
  note,
  empty,
  tools,
  noBar = false,
  className = '',
}: {
  label: string;
  columns: GridColumn[];
  rows: GridRow[];
  grid: GridState;
  scope?: Scope;
  readOnly?: boolean;
  canAdd?: boolean;
  canDelete?: boolean;
  addLabel?: string;
  onAddRow?: () => void;
  /** Saves the unsaved changes; throw to show a message. Without it there is no Save bar. */
  onSave?: () => Promise<void>;
  /** Pressing Enter in a cell of an unsaved row (used to look a product up). */
  onCellEnter?: (row: GridRow, column: GridColumn, value: string) => void;
  /** Handle a pasted block yourself; return true when done. */
  onPasteMatrix?: (
    matrix: string[][],
    at: { row: number; col: number },
    visible: GridColumn[],
  ) => boolean;
  csvName?: string;
  note?: ReactNode;
  empty?: ReactNode;
  tools?: ReactNode;
  noBar?: boolean;
  className?: string;
}) {
  const columnState = useEventColumns(scope);
  const [panel, setPanel] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<CustomColumn['type']>('text');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const table = useRef<HTMLTableElement>(null);
  // Sheets without owner columns still let the owner hide columns, for this visit.
  const [localHidden, setLocalHidden] = useState<string[]>([]);

  const customColumns: GridColumn[] = columnState.custom.map((c) => ({
    id: c.id,
    label: c.label,
    kind: c.type,
    custom: true,
    width: 130,
  }));
  const all = [...columns, ...customColumns];
  const customHidden = new Set(columnState.custom.filter((c) => !c.visible).map((c) => c.id));
  const hiddenIds = new Set([...(scope ? columnState.hidden : localHidden), ...customHidden]);
  const visible = all.filter((c) => c.pinned || !hiddenIds.has(c.id));
  const allRows = [...rows, ...grid.drafts];
  const editing = !readOnly;

  const current = (row: GridRow, id: string) => grid.edits[row.key]?.[id] ?? row.values[id] ?? '';
  const isEditable = (row: GridRow, column: GridColumn) =>
    editing &&
    column.kind !== 'static' &&
    !row.locked &&
    !grid.removed.has(row.key) &&
    (column.editable ? column.editable(row) : true);

  function toggleHidden(id: string, show: boolean) {
    const target = columnState.custom.find((c) => c.id === id);
    if (!scope && !target)
      setLocalHidden((old) => (show ? old.filter((x) => x !== id) : [...old, id]));
    else if (target)
      void columnState.save(
        columnState.custom.map((c) => (c.id === id ? { ...c, visible: show } : c)),
        columnState.hidden,
      );
    else
      void columnState.save(
        columnState.custom,
        show ? columnState.hidden.filter((x) => x !== id) : [...columnState.hidden, id],
      );
  }
  const taken = (name: string, except?: string) =>
    all.some((c) => c.id !== except && c.label.trim().toLowerCase() === name.toLowerCase());
  function addColumn() {
    const name = newName.trim().replace(/\s+/g, ' ');
    if (!name) return setProblem('Enter a column name.');
    if (taken(name)) return setProblem('A column with this name already exists.');
    if (columnState.custom.length >= maxColumns) return setProblem(`Up to ${maxColumns} columns.`);
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40);
    setProblem('');
    setNewName('');
    void columnState.save(
      [
        ...columnState.custom,
        {
          id: `custom-${slug || 'field'}-${crypto.randomUUID().slice(0, 6)}`,
          label: name.slice(0, 60),
          type: newType,
          visible: true,
        },
      ],
      columnState.hidden,
    );
  }
  function renameColumn(column: GridColumn, next: string) {
    const name = next.trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!name || name === column.label) return;
    if (taken(name, column.id)) return setProblem('A column with this name already exists.');
    setProblem('');
    void columnState.save(
      columnState.custom.map((c) => (c.id === column.id ? { ...c, label: name } : c)),
      columnState.hidden,
    );
  }

  function move(event: KeyboardEvent<HTMLElement>, row: number, col: number) {
    const delta =
      event.key === 'Enter' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta || event.nativeEvent.isComposing) return;
    // Enter never submits a surrounding form from inside a sheet.
    if (event.key === 'Enter') event.preventDefault();
    const target = table.current?.querySelector<HTMLElement>(`[data-cell="${row + delta}:${col}"]`);
    if (!target) return;
    event.preventDefault();
    target.focus();
    if (target instanceof HTMLInputElement) target.select();
  }
  function paste(event: ClipboardEvent<HTMLElement>, row: number, col: number) {
    const text = event.clipboardData.getData('text');
    if (!text.includes('\t') && !text.includes('\n')) return;
    event.preventDefault();
    const matrix = text
      .replace(/\r/g, '')
      .replace(/\n+$/, '')
      .split('\n')
      .map((line) => line.split('\t'));
    if (onPasteMatrix?.(matrix, { row, col }, visible)) return;
    matrix.forEach((cells, r) => {
      let target = allRows[row + r];
      if (!target) {
        if (!canAdd) return;
        const key = grid.addDraft();
        target = { key, values: {}, draft: true };
      }
      cells.forEach((cell, c) => {
        const column = visible[col + c];
        if (column && isEditable(target, column)) grid.setCell(target, column.id, cell.trim());
      });
    });
  }

  async function save() {
    if (!onSave || busy) return;
    setBusy(true);
    setFailure('');
    try {
      await onSave();
    } catch (reason) {
      setFailure((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function exportCsv() {
    const lines = [
      visible.map((c) => csvCell(c.label)).join(','),
      ...allRows.map((row) =>
        visible
          .map((c) => csvCell(c.text ? c.text(row) : c.kind === 'static' ? '' : current(row, c.id)))
          .join(','),
      ),
    ];
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${csvName ?? 'event'}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const showBar = Boolean(onSave) && !noBar;
  return (
    <section className={`panel esheet ${className}`} aria-label={label}>
      <div className="esheet-bar">
        <div className="esheet-title">
          <b>{label}</b>
          {note && <span>{note}</span>}
        </div>
        <div className="esheet-actions">
          {tools}
          {canAdd && editing && (
            <button
              type="button"
              className="btn btn-small"
              onClick={onAddRow ?? (() => grid.addDraft())}
            >
              <Plus size={15} aria-hidden="true" /> {addLabel}
            </button>
          )}
          {csvName && (
            <button type="button" className="btn btn-small" onClick={exportCsv}>
              <Download size={15} aria-hidden="true" /> CSV
            </button>
          )}
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={panel}
            onClick={() => setPanel(!panel)}
          >
            <Columns3 size={15} aria-hidden="true" /> Columns
          </button>
        </div>
      </div>
      {panel && (
        <div className="esheet-columns" role="group" aria-label={`${label} columns`}>
          <div className="esheet-columns-head">
            <b>Columns</b>
            <button
              type="button"
              className="icon-btn"
              aria-label="Close columns"
              onClick={() => setPanel(false)}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <ul>
            {all.map((c) => (
              <li key={c.id}>
                <input
                  type="checkbox"
                  aria-label={`Show ${c.label}`}
                  disabled={c.pinned}
                  checked={c.pinned || !hiddenIds.has(c.id)}
                  onChange={(e) => toggleHidden(c.id, e.target.checked)}
                />
                {c.custom ? (
                  <>
                    <input
                      aria-label={`Rename ${c.label}`}
                      defaultValue={c.label}
                      key={c.label}
                      maxLength={60}
                      onBlur={(e) => renameColumn(c, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.currentTarget.blur();
                        }
                      }}
                    />
                    <span className="esheet-type">{c.kind}</span>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Delete column ${c.label}`}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Delete the “${c.label}” column? Its values on every row are removed too.`,
                          )
                        )
                          void columnState.save(
                            columnState.custom.filter((x) => x.id !== c.id),
                            columnState.hidden,
                          );
                      }}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </>
                ) : (
                  <span className="esheet-name">{c.label}</span>
                )}
              </li>
            ))}
          </ul>
          {scope && (
            <form
              className="esheet-add"
              onSubmit={(e) => {
                e.preventDefault();
                addColumn();
              }}
            >
              <input
                aria-label="New column name"
                placeholder="New column, e.g. Rack, Notes, Table"
                maxLength={60}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
              <select
                aria-label="New column type"
                value={newType}
                onChange={(e) => setNewType(e.target.value as CustomColumn['type'])}
              >
                <option value="text">Text</option>
                <option value="number">Number</option>
                <option value="date">Date</option>
              </select>
              <button className="btn btn-small" disabled={!newName.trim()}>
                <Plus size={15} aria-hidden="true" /> Add column
              </button>
            </form>
          )}
          {(problem || columnState.error) && (
            <p role="alert" className="form-error">
              {problem || columnState.error}
            </p>
          )}
        </div>
      )}
      {failure && (
        <p role="alert" className="form-error esheet-error">
          {failure}
        </p>
      )}
      <div className="table-wrap esheet-wrap">
        <table ref={table}>
          <thead>
            <tr>
              {visible.map((c) => (
                <th key={c.id} style={{ minWidth: c.width ?? 120 }}>
                  {c.label}
                </th>
              ))}
              {editing && canDelete && <th className="esheet-del" aria-label="Delete row" />}
            </tr>
          </thead>
          <tbody>
            {allRows.map((row, r) => {
              const gone = grid.removed.has(row.key);
              return (
                <tr key={row.key} className={gone ? 'is-removed' : row.draft ? 'is-new' : ''}>
                  {visible.map((c, i) => {
                    const value = current(row, c.id);
                    const edited = grid.edits[row.key]?.[c.id] !== undefined;
                    const cell = `${r}:${i}`;
                    const who =
                      row.values.sku ||
                      row.values.find ||
                      row.values.name ||
                      row.values.description ||
                      row.values.kind ||
                      `Row ${r + 1}`;
                    const name = `${who} ${c.label}`;
                    return (
                      <td
                        key={c.id}
                        className={[
                          edited ? 'sheet-changed' : '',
                          c.kind === 'number' || c.id === 'qty' ? 'num' : '',
                        ].join(' ')}
                        style={{ minWidth: c.width ?? 120 }}
                      >
                        {!isEditable(row, c) ? (
                          <span className="esheet-static">
                            {c.render
                              ? c.render(row)
                              : (c.text
                                  ? c.text(row)
                                  : (c.options?.find((o) => o.value === value)?.label ??
                                    value)) || <i>{dash}</i>}
                          </span>
                        ) : c.kind === 'select' ? (
                          <select
                            aria-label={name}
                            data-cell={cell}
                            value={value}
                            onKeyDown={(e) => move(e, r, i)}
                            onChange={(e) => grid.setCell(row, c.id, e.target.value)}
                          >
                            {c.options?.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            aria-label={name}
                            data-cell={cell}
                            type={c.kind === 'date' ? 'date' : 'text'}
                            inputMode={c.kind === 'number' ? 'decimal' : undefined}
                            className={c.kind === 'number' ? 'num' : undefined}
                            placeholder={dash}
                            value={value}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && row.draft && onCellEnter)
                                onCellEnter(row, c, e.currentTarget.value);
                              move(e, r, i);
                            }}
                            onPaste={(e) => paste(e, r, i)}
                            onChange={(e) => grid.setCell(row, c.id, e.target.value)}
                          />
                        )}
                      </td>
                    );
                  })}
                  {editing && canDelete && (
                    <td className="esheet-del">
                      {!row.keep && (
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={
                            gone
                              ? `Keep row ${r + 1}`
                              : `Delete row ${r + 1}${row.values.name ? ` ${row.values.name}` : ''}`
                          }
                          onClick={() => grid.removeRow(row)}
                        >
                          {gone ? 'Undo' : <X size={15} aria-hidden="true" />}
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        {!allRows.length && <p className="muted esheet-empty">{empty ?? 'No rows yet.'}</p>}
      </div>
      {showBar && grid.dirty > 0 && (
        <div className="esheet-save" role="region" aria-label="Unsaved changes">
          <span className="esheet-count" role="status">
            {grid.dirty} unsaved
          </span>
          <button type="button" className="btn btn-small" disabled={busy} onClick={grid.clear}>
            Discard
          </button>
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={busy}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      )}
    </section>
  );
}
