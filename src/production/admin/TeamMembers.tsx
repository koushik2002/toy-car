import { Fragment, useEffect, useState, type KeyboardEvent } from 'react';
import {
  Check,
  Columns3,
  Download,
  Pencil,
  Plus,
  Search,
  UserCheck,
  UserCog,
  UserX,
  X,
} from 'lucide-react';
import { date, send } from '../api';
import { Badge, Empty, ErrorPanel, useUI } from '../ui';
import { useResource } from '../useResource';
import { useRole } from './shared';
import {
  isCustomColumn,
  SheetColumnsPanel,
  withBuiltins,
  type SheetColumnDef,
} from './SheetColumnsPanel';
import { downloadCsv } from './AuditSheetKit';
import './team.css';

type Member = {
  id: string;
  name: string;
  email: string;
  role: 'super_admin' | 'admin' | 'staff' | 'seller';
  disabled: boolean;
  verified: boolean;
  createdAt: string;
  notes: string;
  customFields: Record<string, string>;
  self: boolean;
};
type NewRow = { key: string; cells: Record<string, string> };

const roleWords: Record<string, string> = {
  super_admin: 'Super admin',
  admin: 'Admin',
  staff: 'Delivery staff',
  seller: 'Seller',
  customer: 'Remove team access',
};
const roleHelp = [
  ['seller', 'Seller: billing desk only'],
  ['staff', 'Delivery staff: confirm deliveries only'],
  ['admin', 'Admin: products, orders, refunds'],
  ['customer', 'Remove team access'],
] as const;
const builtinLabels: Record<string, string> = {
  email: 'Email',
  role: 'Access',
  status: 'Status',
  notes: 'Notes',
  added: 'Added',
};
const defaultColumns: SheetColumnDef[] = Object.entries(builtinLabels).map(([id, label]) => ({
  id,
  label,
  type: 'text',
  visible: true,
}));
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
type Drafts = Record<string, Record<string, string>>;

/** Team members as an Excel-style sheet. Accounts are disabled, never deleted. */
export function MembersSheet() {
  const { superAdmin, csrfToken } = useRole();
  const ui = useUI();
  const [q, setQ] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [panel, setPanel] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [newRows, setNewRows] = useState<NewRow[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const list = useResource<{ items: Member[] }>('/admin/team');
  const columnsResource = useResource<{ columns: SheetColumnDef[] }>('/admin/team-columns');
  const [defs, setDefs] = useState<SheetColumnDef[]>(defaultColumns);
  useEffect(() => {
    if (columnsResource.data) setDefs(withBuiltins(columnsResource.data.columns, defaultColumns));
  }, [columnsResource.data]);
  const needle = q.trim().toLowerCase();
  const items = (list.data?.items ?? []).filter(
    (m) =>
      (!roleFilter || m.role === roleFilter) &&
      (!needle || `${m.name} ${m.email} ${m.notes}`.toLowerCase().includes(needle)),
  );
  const cols = defs.filter((c) => c.visible);
  const filledNew = newRows.filter((r) => Object.values(r.cells).some((v) => v.trim()));
  const changedCells = Object.values(drafts).reduce((n, d) => n + Object.keys(d).length, 0);
  const changed = changedCells + filledNew.length;
  const changedRows = Object.keys(drafts).length + filledNew.length;

  useEffect(() => {
    if (!changed) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed]);

  const base = (m: Member, key: string) =>
    key === 'name'
      ? m.name
      : key === 'role'
        ? m.role
        : key === 'notes'
          ? m.notes
          : (m.customFields[key] ?? '');
  const value = (m: Member, key: string) => drafts[m.id]?.[key] ?? base(m, key);
  function update(m: Member, key: string, next: string) {
    setDrafts((old) => {
      const row = { ...old[m.id] };
      if (next === base(m, key)) delete row[key];
      else row[key] = next;
      const out = { ...old };
      if (Object.keys(row).length) out[m.id] = row;
      else delete out[m.id];
      return out;
    });
  }
  const setNew = (key: string, cell: string, next: string) =>
    setNewRows((old) =>
      old.map((r) => (r.key === key ? { ...r, cells: { ...r.cells, [cell]: next } } : r)),
    );
  function addRow() {
    setEditing(true);
    setNewRows((old) => [...old, { key: crypto.randomUUID(), cells: { role: 'seller' } }]);
  }
  function onKey(event: KeyboardEvent<HTMLInputElement>, row: number, col: number) {
    const delta =
      event.key === 'Enter' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    const next = document.querySelector<HTMLInputElement>(
      `[data-team-cell="${row + delta}:${col}"]`,
    );
    if (!next) return;
    event.preventDefault();
    next.focus();
    if ('select' in next) next.select();
  }

  async function save() {
    if (saving || !changedRows) return;
    const removing = Object.values(drafts).filter((d) => d.role === 'customer').length;
    if (
      removing &&
      !window.confirm(
        `Remove team access for ${removing} ${removing === 1 ? 'person' : 'people'}? They are signed out and become ordinary customers.`,
      )
    )
      return;
    setSaving(true);
    const failed: Record<string, string> = {};
    let saved = 0;
    for (const [id, cells] of Object.entries(drafts)) {
      const body: Record<string, unknown> = {};
      const custom: Record<string, string> = {};
      for (const [key, text] of Object.entries(cells)) {
        if (key === 'name') body.name = text.trim();
        else if (key === 'role') body.role = text;
        else if (key === 'notes') body.notes = text;
        else custom[key] = text;
      }
      if (Object.keys(custom).length) body.customFields = custom;
      try {
        await send('PATCH', `/admin/team/${id}`, body, csrfToken);
        saved++;
        setDrafts(({ [id]: _done, ...rest }) => rest);
      } catch (error) {
        failed[id] = (error as Error).message;
      }
    }
    for (const row of filledNew) {
      const { email = '', name = '', role = 'seller', notes = '', ...custom } = row.cells;
      if (!emailPattern.test(email.trim())) {
        failed[row.key] = 'Add the email this person signs in with.';
        continue;
      }
      try {
        const made = await send<{ id: string }>(
          'POST',
          '/admin/team',
          {
            email: email.trim().toLowerCase(),
            role,
            ...(name.trim() ? { name: name.trim() } : {}),
            ...(notes.trim() ? { notes: notes.trim() } : {}),
          },
          csrfToken,
        );
        const extra = Object.fromEntries(Object.entries(custom).filter(([, v]) => v.trim()));
        if (Object.keys(extra).length)
          await send('PATCH', `/admin/team/${made.id}`, { customFields: extra }, csrfToken);
        saved++;
        setNewRows((old) => old.filter((r) => r.key !== row.key));
      } catch (error) {
        failed[row.key] = (error as Error).message;
      }
    }
    setErrors(failed);
    setSaving(false);
    const bad = Object.keys(failed).length;
    if (saved) list.reload();
    if (bad) ui.toast(`${saved} saved, ${bad} could not be saved. See the highlighted rows.`, true);
    else ui.toast(`Saved ${saved} team ${saved === 1 ? 'row' : 'rows'}.`);
  }
  async function saveColumns(next: SheetColumnDef[]) {
    await send('PUT', '/admin/team-columns', { columns: next }, csrfToken);
    setDefs(next);
    columnsResource.reload();
  }
  async function toggleDisabled(m: Member) {
    if (
      !window.confirm(
        m.disabled
          ? `Enable ${m.name}? They can sign in again with their old access.`
          : `Disable ${m.name}? They are signed out everywhere and cannot sign in until you enable the account. Nothing is deleted.`,
      )
    )
      return;
    if (
      await ui.run(
        () => send('POST', `/admin/team/${m.id}/status`, { disabled: !m.disabled }, csrfToken),
        `${m.name} ${m.disabled ? 'enabled' : 'disabled'}.`,
      )
    )
      list.reload();
  }
  function exportCsv() {
    const cell = (m: Member, id: string) =>
      id === 'email'
        ? m.email
        : id === 'role'
          ? roleWords[m.role]
          : id === 'status'
            ? m.disabled
              ? 'Disabled'
              : 'Active'
            : id === 'notes'
              ? m.notes
              : id === 'added'
                ? date(m.createdAt)
                : (m.customFields[id] ?? '');
    downloadCsv('tiny-kars-team.csv', [
      ['Name', ...cols.map((c) => c.label)],
      ...items.map((m) => [m.name, ...cols.map((c) => cell(m, c.id))]),
    ]);
  }
  function stopEditing() {
    if (changed && !window.confirm(`Discard ${changed} unsaved changes?`)) return;
    setDrafts({});
    setNewRows([]);
    setErrors({});
    setEditing(false);
  }

  const inputFor = (
    id: string,
    label: string,
    key: string,
    col: number,
    row: number,
    current: string,
    onChange: (next: string) => void,
    kind = 'text',
    placeholder = '—',
  ) => (
    <td className={drafts[id]?.[key] !== undefined ? 'sheet-changed' : undefined}>
      <input
        aria-label={label}
        data-team-cell={`${row}:${col}`}
        type={kind === 'date' ? 'date' : 'text'}
        inputMode={kind === 'number' ? 'decimal' : undefined}
        value={current}
        readOnly={saving}
        maxLength={key === 'name' ? 100 : 500}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => onKey(e, row, col)}
      />
    </td>
  );
  const roleSelect = (
    label: string,
    current: string,
    onChange: (next: string) => void,
    locked: boolean,
    changedCell: boolean,
  ) => (
    <td className={changedCell ? 'sheet-changed' : undefined}>
      <select
        aria-label={label}
        value={current}
        disabled={locked || saving}
        title={locked ? 'A super admin role is not changed here.' : undefined}
        onChange={(e) => onChange(e.target.value)}
      >
        {locked && <option value={current}>{roleWords[current]}</option>}
        {!locked &&
          roleHelp.map(([v, text]) => (
            <option key={v} value={v}>
              {text}
            </option>
          ))}
      </select>
    </td>
  );

  return (
    <section className="panel table-panel psheet" aria-label="Team sheet">
      <h2 className="team-title">
        <UserCog size={18} /> TEAM ACCESS
      </h2>
      <p className="muted team-lede">
        The person first creates and verifies their own account, then you give them access here.
        They must sign in again to see their new screens.
      </p>
      <div className="kit-bar">
        <div className="kit-filters">
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Search team"
              placeholder="Name, email or notes"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <select
            aria-label="Filter by access"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
          >
            <option value="">All access levels</option>
            {['super_admin', 'admin', 'staff', 'seller'].map((r) => (
              <option key={r} value={r}>
                {roleWords[r]}
              </option>
            ))}
          </select>
        </div>
        <div className="psheet-actions">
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
          <button
            type="button"
            className="btn btn-small"
            onClick={exportCsv}
            disabled={!items.length}
          >
            <Download size={15} /> CSV
          </button>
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
          {changed > 0 && (
            <>
              <span className="psheet-count" role="status">
                {changed} {changed === 1 ? 'change' : 'changes'} in {changedRows}{' '}
                {changedRows === 1 ? 'row' : 'rows'}
              </span>
              <button
                type="button"
                className="btn btn-small"
                disabled={saving}
                onClick={() => {
                  setDrafts({});
                  setNewRows([]);
                  setErrors({});
                }}
              >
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
      {panel && superAdmin && (
        <SheetColumnsPanel
          columns={defs}
          onSave={saveColumns}
          onClose={() => setPanel(false)}
          placeholder="New column, e.g. Phone, Shift"
        />
      )}
      {editing && (
        <p className="muted csheet-hint">
          Click a cell and type. Enter moves down. Email is how a person signs in, so it only
          changes for a new row. Accounts are disabled with the button at the end of the row, never
          deleted.
        </p>
      )}
      {list.error ? (
        <ErrorPanel error={list.error} retry={list.reload} />
      ) : (
        <div className="table-wrap product-sheet csheet kit-sheet">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                {cols.map((c) => (
                  <th key={c.id}>{c.label}</th>
                ))}
                <th>
                  <span className="psheet-sr">Account</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((m, row) => {
                const error = errors[m.id];
                const locked = m.self || m.role === 'super_admin';
                return (
                  <Fragment key={m.id}>
                    <tr
                      className={`${error ? 'inv-row-failed' : ''}${m.disabled ? ' team-off' : ''}`}
                    >
                      {editing ? (
                        inputFor(m.id, `${m.name} Name`, 'name', 0, row, value(m, 'name'), (n) =>
                          update(m, 'name', n),
                        )
                      ) : (
                        <td>
                          <b>{m.name}</b>
                          {m.self && <small>you</small>}
                        </td>
                      )}
                      {cols.map((c, i) => {
                        const col = i + 1;
                        if (editing && c.id === 'role')
                          return (
                            <Fragment key={c.id}>
                              {roleSelect(
                                `${m.name} Access`,
                                value(m, 'role'),
                                (n) => update(m, 'role', n),
                                locked,
                                drafts[m.id]?.role !== undefined,
                              )}
                            </Fragment>
                          );
                        if (editing && (c.id === 'notes' || isCustomColumn(c.id)))
                          return (
                            <Fragment key={c.id}>
                              {inputFor(
                                m.id,
                                `${m.name} ${c.label}`,
                                c.id,
                                col,
                                row,
                                value(m, c.id),
                                (n) => update(m, c.id, n),
                                isCustomColumn(c.id) ? c.type : 'text',
                              )}
                            </Fragment>
                          );
                        const shown =
                          c.id === 'email'
                            ? m.email
                            : c.id === 'role'
                              ? roleWords[m.role]
                              : c.id === 'notes'
                                ? m.notes
                                : c.id === 'added'
                                  ? date(m.createdAt)
                                  : isCustomColumn(c.id)
                                    ? (m.customFields[c.id] ?? '')
                                    : '';
                        return (
                          <td key={c.id}>
                            {c.id === 'status' ? (
                              m.disabled ? (
                                <Badge status="failed" label="Disabled" />
                              ) : (
                                <Badge status="sent" label="Active" />
                              )
                            ) : c.id === 'role' ? (
                              <span className="team-role">{shown}</span>
                            ) : (
                              shown || '—'
                            )}
                          </td>
                        );
                      })}
                      <td className="team-act">
                        {superAdmin && (
                          <button
                            type="button"
                            className="btn btn-small"
                            disabled={m.self}
                            title={
                              m.self
                                ? 'You cannot disable your own account.'
                                : m.disabled
                                  ? 'Let this person sign in again'
                                  : 'Sign this person out and block sign-in (nothing is deleted)'
                            }
                            aria-label={`${m.disabled ? 'Enable' : 'Disable'} ${m.name}`}
                            onClick={() => void toggleDisabled(m)}
                          >
                            {m.disabled ? <UserCheck size={14} /> : <UserX size={14} />}{' '}
                            {m.disabled ? 'Enable' : 'Disable'}
                          </button>
                        )}
                      </td>
                    </tr>
                    {error && (
                      <tr className="inv-error-row">
                        <td colSpan={cols.length + 2}>
                          <span role="alert">
                            {m.name} was not saved: {error}
                          </span>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {newRows.map((r, n) => {
                const row = items.length + n;
                const error = errors[r.key];
                const cell = (id: string) => r.cells[id] ?? '';
                return (
                  <Fragment key={r.key}>
                    <tr className="psheet-newrow">
                      {inputFor(
                        r.key,
                        `New row ${n + 1} Name`,
                        'name',
                        0,
                        row,
                        cell('name'),
                        (v) => setNew(r.key, 'name', v),
                        'text',
                        'Name',
                      )}
                      {cols.map((c, i) => {
                        const col = i + 1;
                        if (c.id === 'email')
                          return (
                            <Fragment key={c.id}>
                              {inputFor(
                                r.key,
                                `New row ${n + 1} Email`,
                                'email',
                                col,
                                row,
                                cell('email'),
                                (v) => setNew(r.key, 'email', v),
                                'text',
                                'name@example.com',
                              )}
                            </Fragment>
                          );
                        if (c.id === 'role')
                          return (
                            <Fragment key={c.id}>
                              <td>
                                <select
                                  aria-label={`New row ${n + 1} Access`}
                                  value={cell('role') || 'seller'}
                                  onChange={(e) => setNew(r.key, 'role', e.target.value)}
                                >
                                  {roleHelp
                                    .filter(([v]) => v !== 'customer')
                                    .map(([v, text]) => (
                                      <option key={v} value={v}>
                                        {text}
                                      </option>
                                    ))}
                                </select>
                              </td>
                            </Fragment>
                          );
                        if (c.id === 'notes' || isCustomColumn(c.id))
                          return (
                            <Fragment key={c.id}>
                              {inputFor(
                                r.key,
                                `New row ${n + 1} ${c.label}`,
                                c.id,
                                col,
                                row,
                                cell(c.id),
                                (v) => setNew(r.key, c.id, v),
                                isCustomColumn(c.id) ? c.type : 'text',
                              )}
                            </Fragment>
                          );
                        return <td key={c.id}>—</td>;
                      })}
                      <td className="team-act">
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Remove new row ${n + 1}`}
                          title="Remove this new row"
                          onClick={() => setNewRows((old) => old.filter((x) => x.key !== r.key))}
                        >
                          <X size={15} />
                        </button>
                      </td>
                    </tr>
                    {error && (
                      <tr className="inv-error-row">
                        <td colSpan={cols.length + 2}>
                          <span role="alert">
                            New row {n + 1} was not saved: {error}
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
      {list.loading && <p className="muted psheet-note">Loading team…</p>}
      {!list.loading && !list.error && !items.length && !newRows.length && (
        <Empty title="No team members match" detail="Use Add row to give someone access." />
      )}
      {superAdmin && (
        <div className="psheet-foot">
          <button type="button" className="btn btn-small" onClick={addRow}>
            <Plus size={15} /> Add row
          </button>
          <span className="muted">
            Only an email is needed, and the person must already have a verified account. Name and
            notes can stay empty.
          </span>
        </div>
      )}
    </section>
  );
}
