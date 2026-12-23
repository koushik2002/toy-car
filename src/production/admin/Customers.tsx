import { Fragment, useEffect, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Check, Columns3, Download, Pencil, Search } from 'lucide-react';
import { date, money, send } from '../api';
import { Badge, Empty, ErrorPanel, Modal, useUI } from '../ui';
import { useResource } from '../useResource';
import { PageHeading, useRole } from './shared';
import {
  isCustomColumn,
  SheetColumnsPanel,
  withBuiltins,
  type SheetColumnDef,
} from './SheetColumnsPanel';

type Customer = {
  id: string;
  name: string;
  email: string;
  phone: string;
  city: string;
  verified: boolean;
  joinedAt: string;
  orders: number;
  lifetimePaise: number;
  customFields?: Record<string, string>;
};
type CustomerDetail = {
  customer: {
    id: string;
    name: string;
    email: string;
    phone: string;
    joinedAt: string;
    loyaltyPoints: number;
    walletPaise: number;
  };
  orders: {
    id: string;
    orderNumber: string;
    status: string;
    totalPaise: number;
    createdAt: string;
  }[];
  addresses: {
    line1: string;
    line2: string;
    city: string;
    state: string;
    postalCode: string;
    isDefault: boolean;
  }[];
};

const initials = (name: string) =>
  name
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('');

const builtinLabels: Record<string, string> = {
  email: 'Email',
  phone: 'Phone',
  city: 'City',
  joined: 'Joined',
  orders: 'Paid orders',
  lifetime: 'Lifetime value',
};
const defaultColumns: SheetColumnDef[] = Object.entries(builtinLabels).map(([id, label]) => ({
  id,
  label,
  type: 'text',
  visible: true,
}));
const phonePattern = /^(\+?[1-9][0-9]{7,14})?$/;
/** Draft text typed into a cell, keyed by customer id, then by column ("name", "phone" or a custom id). */
type Drafts = Record<string, Record<string, string>>;

export function CustomersPage() {
  const { superAdmin, manager, csrfToken } = useRole();
  const ui = useUI();
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState('');
  const [panel, setPanel] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setSearch(q.trim()), 300);
    return () => clearTimeout(id);
  }, [q]);
  const list = useResource<{ items: Customer[] }>(
    `/admin/customers${search ? `?q=${encodeURIComponent(search)}` : ''}`,
  );
  const columnsResource = useResource<{ columns: SheetColumnDef[] }>('/admin/customer-columns');
  const [defs, setDefs] = useState<SheetColumnDef[]>(defaultColumns);
  useEffect(() => {
    if (columnsResource.data) setDefs(withBuiltins(columnsResource.data.columns, defaultColumns));
  }, [columnsResource.data]);
  const items = list.data?.items || [];
  const cols = defs.filter((c) => c.visible);
  const changed = Object.values(drafts).reduce((n, d) => n + Object.keys(d).length, 0);
  const changedRows = Object.keys(drafts).length;

  useEffect(() => {
    if (!changed) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed]);

  const base = (c: Customer, key: string) =>
    key === 'name' ? c.name : key === 'phone' ? c.phone : (c.customFields?.[key] ?? '');
  const value = (c: Customer, key: string) => drafts[c.id]?.[key] ?? base(c, key);
  function update(c: Customer, key: string, next: string) {
    setDrafts((old) => {
      const row = { ...old[c.id] };
      if (next === base(c, key)) delete row[key];
      else row[key] = next;
      const out = { ...old };
      if (Object.keys(row).length) out[c.id] = row;
      else delete out[c.id];
      return out;
    });
  }
  function onKey(event: KeyboardEvent<HTMLInputElement>, row: number, col: number) {
    const delta =
      event.key === 'Enter' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    const next = document.querySelector<HTMLInputElement>(
      `[data-customer-cell="${row + delta}:${col}"]`,
    );
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.select();
  }
  async function save() {
    if (saving || !changedRows) return;
    setSaving(true);
    const failed: Record<string, string> = {};
    let saved = 0;
    for (const [id, cells] of Object.entries(drafts)) {
      const body: Record<string, unknown> = {};
      const custom: Record<string, string> = {};
      for (const [key, text] of Object.entries(cells)) {
        if (key === 'name') body.name = text.trim();
        else if (key === 'phone') body.phone = text.replace(/[\s-]/g, '');
        else custom[key] = text;
      }
      if (typeof body.name === 'string' && !body.name) failed[id] = 'A collector needs a name.';
      else if (typeof body.phone === 'string' && !phonePattern.test(body.phone))
        failed[id] = 'Phone must be digits with an optional + (8 to 15 digits), or blank.';
      else {
        if (Object.keys(custom).length) body.customFields = custom;
        try {
          await send('PATCH', `/admin/customers/${id}`, body, csrfToken);
          saved++;
          setDrafts(({ [id]: _done, ...rest }) => rest);
        } catch (error) {
          failed[id] = (error as Error).message;
        }
      }
    }
    setErrors(failed);
    setSaving(false);
    const bad = Object.keys(failed).length;
    if (saved) list.reload();
    if (bad) ui.toast(`${saved} saved, ${bad} could not be saved. See the highlighted rows.`, true);
    else ui.toast(`Saved ${saved} collector${saved === 1 ? '' : 's'}.`);
  }
  async function saveColumns(next: SheetColumnDef[]) {
    await send('PUT', '/admin/customer-columns', { columns: next }, csrfToken);
    setDefs(next);
    columnsResource.reload();
  }
  function exportCsv() {
    const header = ['Collector', ...cols.map((c) => c.label)];
    const cell = (c: Customer, id: string) =>
      id === 'email'
        ? c.email
        : id === 'phone'
          ? c.phone
          : id === 'city'
            ? c.city
            : id === 'joined'
              ? date(c.joinedAt)
              : id === 'orders'
                ? String(c.orders)
                : id === 'lifetime'
                  ? String(c.lifetimePaise / 100)
                  : (c.customFields?.[id] ?? '');
    const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const csv = [header, ...items.map((c) => [c.name, ...cols.map((col) => cell(c, col.id))])]
      .map((row) => row.map(quote).join(','))
      .join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv' }));
    link.download = 'tiny-kars-customers.csv';
    link.click();
    URL.revokeObjectURL(link.href);
  }
  function stopEditing() {
    if (changed && !window.confirm(`Discard ${changed} unsaved changes?`)) return;
    setDrafts({});
    setErrors({});
    setEditing(false);
  }

  return (
    <>
      <PageHeading title="Customers" />
      <section className="panel table-panel psheet" aria-label="Customers sheet">
        <div className="psheet-bar">
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Search customers"
              placeholder="Name, email or phone"
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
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
            {manager && (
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
                  {changedRows === 1 ? 'collector' : 'collectors'}
                </span>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={saving}
                  onClick={() => {
                    setDrafts({});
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
          <SheetColumnsPanel columns={defs} onSave={saveColumns} onClose={() => setPanel(false)} />
        )}
        {editing && (
          <p className="muted csheet-hint">
            Click a cell and type. Enter moves down. Name, phone and your own columns can be
            changed; email is how a collector signs in, so it stays as it is.
          </p>
        )}
        {list.error ? (
          <ErrorPanel error={list.error} retry={list.reload} />
        ) : (
          <div className="table-wrap product-sheet csheet">
            <table>
              <thead>
                <tr>
                  <th>Collector</th>
                  {cols.map((c) => (
                    <th
                      key={c.id}
                      className={c.id === 'orders' || c.id === 'lifetime' ? 'num' : undefined}
                    >
                      {c.label}
                    </th>
                  ))}
                  <th>
                    <span className="psheet-sr">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((customer, row) => {
                  const error = errors[customer.id];
                  const cellFor = (key: string, col: number, label: string, kind = 'text') => {
                    const draft = drafts[customer.id]?.[key];
                    return (
                      <td className={draft !== undefined ? 'sheet-changed' : undefined}>
                        <input
                          aria-label={`${customer.name} ${label}`}
                          data-customer-cell={`${row}:${col}`}
                          type={kind === 'date' ? 'date' : 'text'}
                          inputMode={kind === 'number' ? 'decimal' : undefined}
                          value={value(customer, key)}
                          readOnly={saving}
                          maxLength={key === 'name' ? 100 : 500}
                          placeholder="—"
                          onChange={(e) => update(customer, key, e.target.value)}
                          onKeyDown={(e) => onKey(e, row, col)}
                        />
                      </td>
                    );
                  };
                  return (
                    <Fragment key={customer.id}>
                      <tr className={error ? 'inv-row-failed' : undefined}>
                        {editing ? (
                          cellFor('name', 0, 'Collector')
                        ) : (
                          <td>
                            <div className="table-customer">
                              <span className="user-avatar">{initials(customer.name)}</span>
                              <span>
                                <b>{customer.name}</b>
                                {!customer.verified && <small>email not verified</small>}
                              </span>
                            </div>
                          </td>
                        )}
                        {cols.map((c, i) => {
                          const col = i + 1;
                          if (editing && (c.id === 'phone' || isCustomColumn(c.id)))
                            return (
                              <Fragment key={c.id}>
                                {cellFor(
                                  c.id,
                                  col,
                                  c.label,
                                  isCustomColumn(c.id) ? c.type : 'text',
                                )}
                              </Fragment>
                            );
                          const shown =
                            c.id === 'email'
                              ? customer.email
                              : c.id === 'phone'
                                ? customer.phone
                                : c.id === 'city'
                                  ? customer.city
                                  : c.id === 'joined'
                                    ? date(customer.joinedAt)
                                    : c.id === 'orders'
                                      ? String(customer.orders)
                                      : c.id === 'lifetime'
                                        ? money(customer.lifetimePaise)
                                        : (customer.customFields?.[c.id] ?? '');
                          return (
                            <td
                              key={c.id}
                              className={
                                c.id === 'orders' || c.id === 'lifetime' ? 'num' : undefined
                              }
                            >
                              {c.id === 'lifetime' ? <b>{shown}</b> : shown || '—'}
                            </td>
                          );
                        })}
                        <td className="psheet-rowact">
                          <button
                            className="btn btn-small"
                            aria-label={`View collector ${customer.name}`}
                            onClick={() => setSelected(customer.id)}
                          >
                            View <ArrowRight size={14} />
                          </button>
                        </td>
                      </tr>
                      {error && (
                        <tr className="inv-error-row">
                          <td colSpan={cols.length + 2}>
                            <span role="alert">
                              {customer.name} was not saved: {error}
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
        {list.loading && <p className="muted psheet-note">Loading collectors…</p>}
        {!list.loading && !list.error && !items.length && (
          <Empty title="No collectors match" detail="Customers appear here after they sign up." />
        )}
      </section>
      {selected && <CustomerDialog id={selected} onClose={() => setSelected('')} />}
    </>
  );
}

function CustomerDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const detail = useResource<CustomerDetail>(`/admin/customers/${id}`);
  const data = detail.data;
  return (
    <Modal title={data?.customer.name || 'Collector'} onClose={onClose} className="wide-modal">
      {detail.error && <p className="form-error">{detail.error.message}</p>}
      {!data && !detail.error && <p className="muted">Loading…</p>}
      {data && (
        <>
          <p>
            {data.customer.email}
            {data.customer.phone && ` · ${data.customer.phone}`} · joined{' '}
            {date(data.customer.joinedAt)}
          </p>
          <div className="cr-mini-stats">
            <div>
              <span>Loyalty points</span>
              <strong>{data.customer.loyaltyPoints}</strong>
            </div>
            <div>
              <span>Store credit</span>
              <strong>{money(data.customer.walletPaise)}</strong>
            </div>
            <div>
              <span>Orders</span>
              <strong>{data.orders.length}</strong>
            </div>
          </div>
          <h3>ORDER HISTORY</h3>
          {data.orders.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Date</th>
                    <th>Status</th>
                    <th>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {data.orders.map((order) => (
                    <tr key={order.id}>
                      <td>
                        <Link to={`/admin/orders/${order.id}`}>{order.orderNumber}</Link>
                      </td>
                      <td>{date(order.createdAt)}</td>
                      <td>
                        <Badge status={order.status} />
                      </td>
                      <td>{money(order.totalPaise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="No orders yet" />
          )}
          <h3>SAVED ADDRESSES</h3>
          {data.addresses.length ? (
            data.addresses.map((address, index) => (
              <p key={index}>
                {[address.line1, address.line2, address.city, address.state, address.postalCode]
                  .filter(Boolean)
                  .join(', ')}
                {address.isDefault && <small> · default</small>}
              </p>
            ))
          ) : (
            <p className="muted">No saved addresses.</p>
          )}
          <Link className="text-link" to={`/admin/finance?customer=${data.customer.id}`}>
            Adjust points or store credit <ArrowRight size={14} />
          </Link>
        </>
      )}
    </Modal>
  );
}
