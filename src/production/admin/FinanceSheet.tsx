import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, Columns3, Download, Pencil, Plus, X } from 'lucide-react';
import { send } from '../api';
import { Empty, ErrorPanel, useUI } from '../ui';
import { useResource } from '../useResource';
import {
  isCustomColumn,
  SheetColumnsPanel,
  withBuiltins,
  type SheetColumnDef,
} from './SheetColumnsPanel';
import { useRole } from './shared';
import './finance.css';

/** One column of an Excel-style sheet. `text` is the plain value used for editing and CSV. */
export type FCol<R> = {
  id: string;
  label: string;
  num?: boolean;
  text: (row: R) => string;
  show?: (row: R) => ReactNode;
  edit?: {
    type: 'text' | 'number' | 'date' | 'select';
    options?: { value: string; label: string }[];
    enabled?: (row: R) => boolean;
    /** Cell is left out of new rows (default: it is part of them). */
    inNew?: boolean;
    placeholder?: string;
    maxLength?: number;
    title?: string;
  };
  /** Only exists while editing (for example the reason typed with a balance change). */
  editOnly?: boolean;
};
type Custom = { customFields?: Record<string, string> };
type Drafts = Record<string, Record<string, string>>;
type NewRow = { key: string; cells: Record<string, string> };

/** Splits typed cells into the built-in fields and the owner's own columns. */
export function splitCells(cells: Record<string, string>) {
  const fields: Record<string, string> = {};
  const custom: Record<string, string> = {};
  for (const [key, text] of Object.entries(cells))
    (isCustomColumn(key) ? custom : fields)[key] = text;
  return { fields, custom };
}

/** Loads and saves a sheet's column layout (built-in columns shown or hidden, plus custom ones). */
export function useSheetColumns(path: string | null, builtins: { id: string; label: string }[]) {
  const csrf = useRole().csrfToken;
  const resource = useResource<{ columns: SheetColumnDef[] }>(path);
  const defaults: SheetColumnDef[] = builtins.map((b) => ({ ...b, type: 'text', visible: true }));
  const [defs, setDefs] = useState<SheetColumnDef[]>(defaults);
  useEffect(() => {
    if (resource.data) setDefs(withBuiltins(resource.data.columns, defaults));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resource.data]);
  async function save(next: SheetColumnDef[]) {
    if (!path) return;
    await send('PUT', path, { columns: next }, csrf);
    setDefs(next);
    resource.reload();
  }
  return { defs, save };
}
export function FinanceSheet<R extends Custom>({
  noun,
  label,
  csvName,
  rows,
  rowId,
  rowName,
  lead,
  columns,
  defs,
  onSaveColumns,
  filters,
  manager,
  superAdmin,
  editable = true,
  loading,
  error,
  retry,
  onSaveRow,
  onCreate,
  canAdd = false,
  newDefaults,
  confirmSave,
  initialNew,
  rowActions,
  rowClass,
  hint,
  emptyTitle,
  emptyDetail,
  footNote,
}: {
  noun: string;
  label: string;
  csvName: string;
  rows: R[];
  rowId: (row: R) => string;
  rowName: (row: R) => string;
  lead: FCol<R>;
  columns: FCol<R>[];
  defs?: SheetColumnDef[];
  onSaveColumns?: (next: SheetColumnDef[]) => Promise<void>;
  filters?: ReactNode;
  manager: boolean;
  superAdmin: boolean;
  /** False for read-only ledgers: no Edit toggle, no Columns panel. */
  editable?: boolean;
  loading: boolean;
  error: Error | null;
  retry: () => void;
  onSaveRow?: (row: R, cells: Record<string, string>) => Promise<void>;
  onCreate?: (cells: Record<string, string>) => Promise<void>;
  canAdd?: boolean;
  newDefaults?: Record<string, string>;
  confirmSave?: (
    changes: { row: R; cells: Record<string, string> }[],
    created: Record<string, string>[],
  ) => string | null;
  /** A row to open already added, with these cells (for example a refund for one order). */
  initialNew?: Record<string, string>;
  rowActions?: (row: R) => ReactNode;
  rowClass?: (row: R) => string | undefined;
  hint?: ReactNode;
  emptyTitle: string;
  emptyDetail?: string;
  footNote?: ReactNode;
}) {
  const ui = useUI();
  const root = useRef<HTMLElement>(null);
  const [panel, setPanel] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [newRows, setNewRows] = useState<NewRow[]>(() =>
    initialNew ? [{ key: crypto.randomUUID(), cells: { ...newDefaults, ...initialNew } }] : [],
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // The shown columns: built-ins in the saved order, then the owner's own.
  const customs: FCol<R>[] = (defs ?? [])
    .filter((d) => isCustomColumn(d.id))
    .map((d) => ({
      id: d.id,
      label: d.label,
      num: d.type === 'number',
      text: (row: R) => row.customFields?.[d.id] ?? '',
      edit: { type: d.type, maxLength: 500 },
    }));
  const byId = new Map(columns.map((c) => [c.id, c]));
  const shown: FCol<R>[] = defs
    ? defs
        .filter((d) => d.visible)
        .map((d) => (isCustomColumn(d.id) ? customs.find((c) => c.id === d.id) : byId.get(d.id)))
        .filter((c): c is FCol<R> => !!c)
    : columns.filter((c) => !c.editOnly);
  const cols = [...shown, ...(editing ? columns.filter((c) => c.editOnly) : [])].filter(
    (c) => editing || !c.editOnly,
  );
  const all = [lead, ...cols];

  const dirtyNew = newRows.filter((r) =>
    Object.entries(r.cells).some(([key, text]) => text.trim() !== (newDefaults?.[key] ?? '')),
  );
  const changed =
    Object.values(drafts).reduce((n, d) => n + Object.keys(d).length, 0) + dirtyNew.length;
  const changedRows = Object.keys(drafts).length + dirtyNew.length;

  useEffect(() => {
    if (!changed) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed]);

  const value = (row: R, col: FCol<R>) => drafts[rowId(row)]?.[col.id] ?? col.text(row);
  function update(row: R, col: FCol<R>, next: string) {
    const id = rowId(row);
    setDrafts((old) => {
      const mine = { ...old[id] };
      if (next === col.text(row)) delete mine[col.id];
      else mine[col.id] = next;
      const out = { ...old };
      if (Object.keys(mine).length) out[id] = mine;
      else delete out[id];
      return out;
    });
  }
  const setNew = (key: string, id: string, next: string) =>
    setNewRows((old) =>
      old.map((r) => (r.key === key ? { ...r, cells: { ...r.cells, [id]: next } } : r)),
    );
  function onKey(event: KeyboardEvent<HTMLElement>, r: number, c: number) {
    const delta =
      event.key === 'Enter' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    const next = root.current?.querySelector<HTMLInputElement>(`[data-fcell="${r + delta}:${c}"]`);
    if (!next) return;
    event.preventDefault();
    next.focus();
    if ('select' in next) next.select();
  }
  function discard() {
    setDrafts({});
    setNewRows([]);
    setErrors({});
  }
  async function save() {
    if (saving || !changedRows) return;
    const pending = Object.entries(drafts).flatMap(([id, cells]) => {
      const row = rows.find((r) => rowId(r) === id);
      return row ? [{ row, cells }] : [];
    });
    const question = confirmSave?.(
      pending,
      dirtyNew.map((r) => r.cells),
    );
    if (question && !window.confirm(question)) return;
    setSaving(true);
    const failed: Record<string, string> = {};
    let saved = 0;
    for (const { row, cells } of pending) {
      const id = rowId(row);
      try {
        await onSaveRow?.(row, cells);
        saved++;
        setDrafts(({ [id]: _done, ...rest }) => rest);
      } catch (e) {
        failed[id] = (e as Error).message;
      }
    }
    for (const row of dirtyNew) {
      try {
        await onCreate?.(row.cells);
        saved++;
        setNewRows((old) => old.filter((r) => r.key !== row.key));
      } catch (e) {
        failed['new:' + row.key] = (e as Error).message;
      }
    }
    setErrors(failed);
    setSaving(false);
    const bad = Object.keys(failed).length;
    if (saved) retry();
    if (bad) ui.toast(`${saved} saved, ${bad} could not be saved. See the highlighted rows.`, true);
    else ui.toast(`Saved ${saved} ${noun}${saved === 1 ? '' : 's'}.`);
  }
  function exportCsv() {
    const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const csvCols = all.filter((c) => !c.editOnly);
    const csv = [csvCols.map((c) => c.label), ...rows.map((r) => csvCols.map((c) => c.text(r)))]
      .map((row) => row.map(quote).join(','))
      .join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv' }));
    link.download = csvName;
    link.click();
    URL.revokeObjectURL(link.href);
  }
  function stopEditing() {
    if (changed && !window.confirm(`Discard ${changed} unsaved changes?`)) return;
    discard();
    setEditing(false);
  }
  function addRow() {
    setNewRows((old) => [...old, { key: crypto.randomUUID(), cells: { ...newDefaults } }]);
  }

  function input(
    col: FCol<R>,
    c: number,
    r: number,
    text: string,
    onChange: (v: string) => void,
    name: string,
  ) {
    const spec = col.edit!;
    const common = {
      'aria-label': `${name} ${col.label}`,
      'data-fcell': `${r}:${c}`,
      value: text,
      title: spec.title,
      onKeyDown: (e: KeyboardEvent<HTMLElement>) => onKey(e, r, c),
    };
    return spec.type === 'select' ? (
      <select {...common} disabled={saving} onChange={(e) => onChange(e.target.value)}>
        {spec.options?.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    ) : (
      <input
        {...common}
        type={spec.type === 'date' ? 'date' : 'text'}
        inputMode={spec.type === 'number' ? 'decimal' : undefined}
        className={col.num ? 'num' : undefined}
        readOnly={saving}
        maxLength={spec.maxLength ?? 200}
        placeholder={spec.placeholder ?? '—'}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  const withActions = !!rowActions || newRows.length > 0;
  return (
    <section ref={root} className="panel table-panel psheet fsheet" aria-label={label}>
      <div className="psheet-bar">
        <div className="fsheet-filters">{filters}</div>
        <div className="psheet-actions">
          {canAdd && (
            <button type="button" className="btn btn-small" onClick={addRow}>
              <Plus size={15} /> Add row
            </button>
          )}
          {superAdmin && editable && defs && onSaveColumns && (
            <button
              type="button"
              className="btn btn-small"
              aria-expanded={panel}
              onClick={() => setPanel(!panel)}
            >
              <Columns3 size={15} /> Columns
            </button>
          )}
          <button
            type="button"
            className="btn btn-small"
            onClick={exportCsv}
            disabled={!rows.length}
          >
            <Download size={15} /> CSV
          </button>
          {manager && editable && (
            <button
              type="button"
              className={`btn btn-small${editing ? ' is-on' : ''}`}
              aria-pressed={editing}
              disabled={!superAdmin}
              title={
                superAdmin
                  ? undefined
                  : 'Only the super admin can edit in bulk. Sign in as the super admin.'
              }
              onClick={() => (editing ? stopEditing() : setEditing(true))}
            >
              {editing ? <Check size={15} /> : <Pencil size={15} />} {editing ? 'Done' : 'Edit'}
            </button>
          )}
          {changed > 0 && (
            <>
              <span className="psheet-count" role="status">
                {changed} {changed === 1 ? 'change' : 'changes'} in {changedRows}{' '}
                {changedRows === 1 ? 'row' : 'rows'}
              </span>
              <button type="button" className="btn btn-small" disabled={saving} onClick={discard}>
                Discard
              </button>
              <button
                type="button"
                className="btn btn-primary btn-small"
                disabled={saving}
                onClick={() => void save()}
              >
                {saving ? 'Saving…' : 'Save changes'}
              </button>
            </>
          )}
        </div>
      </div>
      {panel && superAdmin && defs && onSaveColumns && (
        <SheetColumnsPanel columns={defs} onSave={onSaveColumns} onClose={() => setPanel(false)} />
      )}
      {editing && hint && <p className="muted csheet-hint">{hint}</p>}
      {error ? (
        <ErrorPanel error={error} retry={retry} />
      ) : (
        <div className="table-wrap product-sheet csheet">
          <table>
            <thead>
              <tr>
                {all.map((c) => (
                  <th key={c.id} className={c.num ? 'num' : undefined}>
                    {c.label}
                  </th>
                ))}
                {withActions && (
                  <th className="psheet-rowact">
                    <span className="psheet-sr">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, r) => {
                const id = rowId(row);
                const failure = errors[id];
                return (
                  <Fragment key={id}>
                    <tr
                      className={
                        [failure ? 'inv-row-failed' : '', rowClass?.(row) ?? ''].join(' ').trim() ||
                        undefined
                      }
                    >
                      {all.map((col, c) => {
                        const spec = col.edit;
                        const open = editing && spec && (spec.enabled ? spec.enabled(row) : true);
                        if (open)
                          return (
                            <td
                              key={col.id}
                              className={
                                drafts[id]?.[col.id] !== undefined ? 'sheet-changed' : undefined
                              }
                            >
                              {input(
                                col,
                                c,
                                r,
                                value(row, col),
                                (v) => update(row, col, v),
                                rowName(row),
                              )}
                            </td>
                          );
                        if (col.editOnly) return <td key={col.id} className="fsheet-na" />;
                        const shownValue = col.show ? col.show(row) : col.text(row) || '—';
                        return (
                          <td
                            key={col.id}
                            className={col.num ? 'num' : undefined}
                            title={editing && spec ? spec.title : undefined}
                          >
                            {shownValue}
                          </td>
                        );
                      })}
                      {withActions && <td className="psheet-rowact">{rowActions?.(row)}</td>}
                    </tr>
                    {failure && (
                      <tr className="inv-error-row">
                        <td colSpan={all.length + (withActions ? 1 : 0)}>
                          <span role="alert">
                            {rowName(row)} was not saved: {failure}
                          </span>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {newRows.map((row, n) => {
                const r = rows.length + n;
                const failure = errors['new:' + row.key];
                return (
                  <Fragment key={row.key}>
                    <tr className={`psheet-newrow${failure ? ' inv-row-failed' : ''}`}>
                      {all.map((col, c) => {
                        const spec = col.edit;
                        if (!spec || spec.inNew === false || col.editOnly)
                          return (
                            <td key={col.id} className="fsheet-na">
                              {col.editOnly ? '' : '—'}
                            </td>
                          );
                        const text = row.cells[col.id] ?? '';
                        return (
                          <td key={col.id} className={text.trim() ? 'sheet-changed' : undefined}>
                            {input(
                              col,
                              c,
                              r,
                              text,
                              (v) => setNew(row.key, col.id, v),
                              `New row ${n + 1}`,
                            )}
                          </td>
                        );
                      })}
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
                    {failure && (
                      <tr className="inv-error-row">
                        <td colSpan={all.length + 1}>
                          <span role="alert">
                            New row {n + 1} was not saved: {failure}
                          </span>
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
      {loading && <p className="muted psheet-note">Loading…</p>}
      {!loading && !error && !rows.length && !newRows.length && (
        <Empty title={emptyTitle} detail={emptyDetail} />
      )}
      {footNote && <p className="muted psheet-note">{footNote}</p>}
    </section>
  );
}
