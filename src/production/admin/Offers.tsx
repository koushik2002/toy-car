import { useState } from 'react';
import { Ban, Info, Power, Search, Trash2 } from 'lucide-react';
import { date, money, send } from '../api';
import { Badge, useUI } from '../ui';
import { useResource } from '../useResource';
import { FinanceSheet, splitCells, useSheetColumns, type FCol } from './FinanceSheet';
import { PageHeading, useRole } from './shared';

type Voucher = {
  id: string;
  code: string;
  kind: 'fixed' | 'percent';
  value: number;
  minimumSubtotalPaise: number;
  maxDiscountPaise: number | null;
  useScope: 'global_once' | 'once_per_customer';
  startsAt: string;
  expiresAt: string | null;
  active: boolean;
  redemptions: number;
  createdAt: string;
  customFields: Record<string, string>;
};
type Rate = { prefix: string; amountPaise: number; name?: string };
type ShippingPolicy = {
  id: string;
  name: string | null;
  mode: 'flat' | 'postcode';
  basePaise: number;
  freeAbovePaise: number | null;
  postcodeRates: Rate[];
  active: boolean;
  createdAt: string;
  orders: number;
  customFields: Record<string, string>;
};

const rupees = (paise: number) => String(paise / 100);
/** The calendar day in India for a timestamp, as a date input expects it. */
const istDay = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso)) : '';
const toPaise = (text: string, what: string) => {
  const clean = text.trim().replace(/^₹/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(clean))
    throw new Error(`${what} must be a rupee amount such as 49 or 49.50.`);
  return Math.round(Number(clean) * 100);
};
const startOfDay = (day: string) => new Date(`${day}T00:00:00+05:30`).toISOString();
const endOfDay = (day: string) => new Date(`${day}T23:59:59+05:30`).toISOString();
const voucherState = (v: Voucher) =>
  !v.active
    ? 'Disabled'
    : v.expiresAt && new Date(v.expiresAt) < new Date()
      ? 'Expired'
      : new Date(v.startsAt) > new Date()
        ? 'Scheduled'
        : 'Active';

export function OffersPage() {
  return (
    <>
      <PageHeading title="A LITTLE EXTRA JOY." />
      <div className="panel cr-info">
        <Info size={20} />
        <div>
          <h2>AUTOMATIC BUNDLE OFFERS</h2>
          <p>
            The demo showed “Any 3 for ₹550” and “Buy 2, get 1 free”. These are waiting for the
            client to confirm the exact rules (which models, how they combine with vouchers, points
            and refunds). Until then, products can carry an offer label, but no automatic discount
            is applied at checkout.
          </p>
        </div>
      </div>
      <div className="fsheet-section-head">
        <h2>DISCOUNT VOUCHERS</h2>
        <p className="muted">
          “Once in total” means the first customer to use a code uses it up; “once per customer”
          lets every customer use it once. A code that has been used is kept for the records, so
          disable it instead of deleting it.
        </p>
      </div>
      <Vouchers />
      <div className="fsheet-section-head">
        <h2>SHIPPING CHARGES</h2>
        <p className="muted">
          Exactly one rule is live at checkout. Add a rule as a draft, check it, then use Make live.
        </p>
      </div>
      <Shipping />
    </>
  );
}

function Vouchers() {
  const ui = useUI();
  const { superAdmin, manager, csrfToken } = useRole();
  const list = useResource<{ items: Voucher[] }>('/admin/vouchers');
  const columns = useSheetColumns('/admin/voucher-columns', [
    { id: 'kind', label: 'Type' },
    { id: 'value', label: 'Discount' },
    { id: 'cap', label: 'Max discount (₹)' },
    { id: 'minimum', label: 'Minimum order (₹)' },
    { id: 'scope', label: 'One-use rule' },
    { id: 'starts', label: 'Starts' },
    { id: 'expires', label: 'Expires' },
    { id: 'status', label: 'Status' },
    { id: 'used', label: 'Used' },
    { id: 'created', label: 'Created' },
  ]);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [kind, setKind] = useState('');
  const items = (list.data?.items || []).filter(
    (v) =>
      (!q.trim() || v.code.toLowerCase().includes(q.trim().toLowerCase())) &&
      (!status || voucherState(v) === status) &&
      (!kind || v.kind === kind),
  );

  const lead: FCol<Voucher> = {
    id: 'code',
    label: 'Code',
    text: (v) => v.code,
    show: (v) => <b className="coupon-code">{v.code}</b>,
    edit: {
      type: 'text',
      maxLength: 32,
      placeholder: 'Auto',
      enabled: (v) => v.redemptions === 0,
      title: 'A code that has been used cannot be renamed. Disable it and add a new one.',
    },
  };
  const cols: FCol<Voucher>[] = [
    {
      id: 'kind',
      label: 'Type',
      text: (v) => v.kind,
      show: (v) => (v.kind === 'fixed' ? 'Fixed ₹' : 'Percent'),
      edit: {
        type: 'select',
        options: [
          { value: 'fixed', label: 'Fixed ₹' },
          { value: 'percent', label: 'Percent' },
        ],
      },
    },
    {
      id: 'value',
      label: 'Discount',
      num: true,
      text: (v) => rupees(v.value),
      show: (v) => (v.kind === 'fixed' ? money(v.value) : `${v.value / 100}%`),
      edit: { type: 'number', placeholder: '₹ or %' },
    },
    {
      id: 'cap',
      label: 'Max discount (₹)',
      num: true,
      text: (v) => (v.maxDiscountPaise ? rupees(v.maxDiscountPaise) : ''),
      show: (v) => (v.maxDiscountPaise ? money(v.maxDiscountPaise) : '—'),
      edit: { type: 'number', title: 'Percent codes only' },
    },
    {
      id: 'minimum',
      label: 'Minimum order (₹)',
      num: true,
      text: (v) => (v.minimumSubtotalPaise ? rupees(v.minimumSubtotalPaise) : ''),
      show: (v) => (v.minimumSubtotalPaise ? money(v.minimumSubtotalPaise) : '—'),
      edit: { type: 'number' },
    },
    {
      id: 'scope',
      label: 'One-use rule',
      text: (v) => v.useScope,
      show: (v) => (v.useScope === 'global_once' ? 'Once in total' : 'Once per customer'),
      edit: {
        type: 'select',
        options: [
          { value: 'global_once', label: 'Once in total' },
          { value: 'once_per_customer', label: 'Once per customer' },
        ],
      },
    },
    {
      id: 'starts',
      label: 'Starts',
      text: (v) => istDay(v.startsAt),
      show: (v) => date(v.startsAt),
      edit: { type: 'date' },
    },
    {
      id: 'expires',
      label: 'Expires',
      text: (v) => istDay(v.expiresAt),
      show: (v) => (v.expiresAt ? date(v.expiresAt) : '—'),
      edit: { type: 'date' },
    },
    {
      id: 'status',
      label: 'Status',
      text: (v) => (v.active ? 'active' : 'disabled'),
      show: (v) => {
        const s = voucherState(v);
        return (
          <Badge
            status={s === 'Active' ? 'live' : s === 'Scheduled' ? 'draft' : 'cancelled'}
            label={s}
          />
        );
      },
      edit: {
        type: 'select',
        inNew: false,
        options: [
          { value: 'active', label: 'Active' },
          { value: 'disabled', label: 'Disabled' },
        ],
      },
    },
    { id: 'used', label: 'Used', num: true, text: (v) => String(v.redemptions) },
    {
      id: 'created',
      label: 'Created',
      text: (v) => istDay(v.createdAt),
      show: (v) => date(v.createdAt),
    },
  ];

  /** Turns typed cells into the API body, throwing a plain-language message for a bad cell. */
  function body(cells: Record<string, string>, creating: boolean) {
    const { fields, custom } = splitCells(cells);
    const out: Record<string, unknown> = {};
    if ('code' in fields) {
      const code = fields.code.trim().toUpperCase();
      if (code && !/^[A-Za-z0-9-]{4,32}$/.test(code))
        throw new Error('A code is 4 to 32 letters, digits or dashes.');
      if (code) out.code = code;
      else if (!creating) throw new Error('A voucher needs a code.');
    }
    if ('kind' in fields) out.kind = fields.kind;
    if ('value' in fields || 'kind' in fields) {
      const text = (fields.value ?? '').trim();
      if (!text) throw new Error('A voucher needs a discount value.');
      if (!/^\d+(\.\d{1,2})?$/.test(text) || Number(text) <= 0)
        throw new Error('The discount must be a number above 0.');
      out.value = Math.round(Number(text) * 100);
    }
    if ('cap' in fields)
      out.maxDiscountPaise = fields.cap.trim() ? toPaise(fields.cap, 'Max discount') : null;
    if ('minimum' in fields)
      out.minimumSubtotalPaise = fields.minimum.trim()
        ? toPaise(fields.minimum, 'Minimum order')
        : null;
    if ('scope' in fields) out.useScope = fields.scope;
    if ('starts' in fields) out.startsAt = fields.starts ? startOfDay(fields.starts) : null;
    if ('expires' in fields) out.expiresAt = fields.expires ? endOfDay(fields.expires) : null;
    if ('status' in fields) out.active = fields.status === 'active';
    if (Object.keys(custom).length) out.customFields = custom;
    return out;
  }

  async function removeRow(v: Voucher) {
    if (v.redemptions === 0) {
      if (
        !window.confirm(
          `Delete the voucher ${v.code}? It has never been used. This cannot be undone.`,
        )
      )
        return;
      if (
        await ui.run(
          () => send('DELETE', `/admin/vouchers/${v.id}`, undefined, csrfToken),
          `${v.code} deleted.`,
        )
      )
        list.reload();
    } else if (v.active) {
      if (
        !window.confirm(
          `${v.code} was used on ${v.redemptions} order(s), so it is kept for the records. Disable it?`,
        )
      )
        return;
      if (
        await ui.run(
          () => send('PATCH', `/admin/vouchers/${v.id}`, { active: false }, csrfToken),
          `${v.code} disabled.`,
        )
      )
        list.reload();
    }
  }

  return (
    <FinanceSheet<Voucher>
      noun="voucher"
      label="Vouchers sheet"
      csvName="tiny-kars-vouchers.csv"
      rows={items}
      rowId={(v) => v.id}
      rowName={(v) => v.code}
      lead={lead}
      columns={cols}
      defs={columns.defs}
      onSaveColumns={columns.save}
      manager={manager}
      superAdmin={superAdmin}
      canAdd={superAdmin}
      loading={list.loading}
      error={list.error}
      retry={list.reload}
      newDefaults={{ kind: 'fixed', scope: 'global_once' }}
      onSaveRow={async (v, cells) => {
        const merged =
          'kind' in cells && !('value' in cells) ? { ...cells, value: rupees(v.value) } : cells;
        await send('PATCH', `/admin/vouchers/${v.id}`, body(merged, false), csrfToken);
      }}
      onCreate={async (cells) => {
        const out = body({ ...cells }, true);
        if (!('value' in out)) throw new Error('A voucher needs a discount value.');
        await send('POST', '/admin/vouchers', out, csrfToken);
      }}
      filters={
        <>
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Search vouchers"
              placeholder="Search codes"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <select
            aria-label="Filter by status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All statuses</option>
            <option>Active</option>
            <option>Scheduled</option>
            <option>Expired</option>
            <option>Disabled</option>
          </select>
          <select
            aria-label="Filter by type"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
          >
            <option value="">Fixed and percent</option>
            <option value="fixed">Fixed ₹</option>
            <option value="percent">Percent</option>
          </select>
        </>
      }
      hint="Click a cell and type. Enter moves down. Leave a date or limit empty if it does not apply. Percent codes are capped at 50% and ₹100."
      rowActions={
        superAdmin
          ? (v) =>
              v.redemptions === 0 ? (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Delete ${v.code}`}
                  title="Delete (never used)"
                  onClick={() => void removeRow(v)}
                >
                  <Trash2 size={15} />
                </button>
              ) : v.active ? (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Disable ${v.code}`}
                  title="Used on orders, so it is kept. Disable it instead."
                  onClick={() => void removeRow(v)}
                >
                  <Ban size={15} />
                </button>
              ) : null
          : undefined
      }
      emptyTitle="No vouchers match"
      emptyDetail="Use Add row to create a code."
      footNote={
        manager && !superAdmin
          ? 'You can look at vouchers here. Only the super admin can change them.'
          : undefined
      }
    />
  );
}

const zonesText = (rates: Rate[]) =>
  rates
    .map((r) =>
      [r.prefix, rupees(r.amountPaise), r.name]
        .filter((x) => x !== undefined && x !== '')
        .join(','),
    )
    .join('; ');
function parseZones(text: string): Rate[] {
  return text
    .split(/[;\n]/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [prefix, amount, name, extra] = line.split(',').map((v) => v.trim());
      if (
        extra !== undefined ||
        !/^[1-9][0-9]{0,5}$/.test(prefix ?? '') ||
        !/^\d+(\.\d{1,2})?$/.test(amount ?? '')
      )
        throw new Error(
          'Each zone is PIN prefix, rupees and an optional name, such as 560,49,Bengaluru. Separate zones with a semicolon.',
        );
      return { prefix, amountPaise: Math.round(Number(amount) * 100), ...(name ? { name } : {}) };
    });
}

function Shipping() {
  const ui = useUI();
  const { superAdmin, manager, csrfToken } = useRole();
  const list = useResource<{ items: ShippingPolicy[] }>('/admin/shipping-policies');
  const columns = useSheetColumns('/admin/shipping-columns', [
    { id: 'mode', label: 'Charged' },
    { id: 'base', label: 'Charge (₹)' },
    { id: 'free', label: 'Free from (₹)' },
    { id: 'zones', label: 'PIN zones' },
    { id: 'status', label: 'Status' },
    { id: 'created', label: 'Created' },
  ]);
  const [status, setStatus] = useState('');
  const items = (list.data?.items || []).filter(
    (p) => !status || (status === 'live' ? p.active : !p.active),
  );
  const label = (p: ShippingPolicy) => p.name || (p.mode === 'flat' ? 'Flat rate' : 'By PIN code');

  const lead: FCol<ShippingPolicy> = {
    id: 'name',
    label: 'Rule name',
    text: (p) => p.name ?? '',
    show: (p) => <b>{label(p)}</b>,
    edit: { type: 'text', maxLength: 100, placeholder: 'Optional' },
  };
  const cols: FCol<ShippingPolicy>[] = [
    {
      id: 'mode',
      label: 'Charged',
      text: (p) => p.mode,
      show: (p) => (p.mode === 'flat' ? 'Same everywhere' : 'By PIN code'),
      edit: {
        type: 'select',
        options: [
          { value: 'flat', label: 'Same everywhere' },
          { value: 'postcode', label: 'By PIN code' },
        ],
      },
    },
    {
      id: 'base',
      label: 'Charge (₹)',
      num: true,
      text: (p) => rupees(p.basePaise),
      show: (p) => money(p.basePaise) + (p.mode === 'postcode' ? ' default' : ''),
      edit: { type: 'number', placeholder: '0' },
    },
    {
      id: 'free',
      label: 'Free from (₹)',
      num: true,
      text: (p) => (p.freeAbovePaise === null ? '' : rupees(p.freeAbovePaise)),
      show: (p) => (p.freeAbovePaise === null ? '—' : money(p.freeAbovePaise)),
      edit: { type: 'number', placeholder: 'No free shipping' },
    },
    {
      id: 'zones',
      label: 'PIN zones',
      text: (p) => zonesText(p.postcodeRates),
      show: (p) =>
        p.postcodeRates.length
          ? p.postcodeRates
              .map((r) => `${r.name ? r.name + ' · ' : ''}${r.prefix}… ${money(r.amountPaise)}`)
              .join(' · ')
          : '—',
      edit: { type: 'text', maxLength: 2000, placeholder: '560,49,Bengaluru; 110,99,Delhi' },
    },
    {
      id: 'status',
      label: 'Status',
      text: (p) => (p.active ? 'live' : 'draft'),
      show: (p) => (
        <Badge status={p.active ? 'live' : 'draft'} label={p.active ? 'Live' : 'Draft'} />
      ),
    },
    {
      id: 'created',
      label: 'Created',
      text: (p) => istDay(p.createdAt),
      show: (p) => date(p.createdAt),
    },
  ];

  function body(cells: Record<string, string>) {
    const { fields, custom } = splitCells(cells);
    const out: Record<string, unknown> = {};
    if ('name' in fields) out.name = fields.name.trim() || null;
    if ('mode' in fields) out.mode = fields.mode;
    if ('base' in fields)
      out.basePaise = fields.base.trim() ? toPaise(fields.base, 'The charge') : null;
    if ('free' in fields)
      out.freeAbovePaise = fields.free.trim() ? toPaise(fields.free, 'Free from') : null;
    if ('zones' in fields || fields.mode === 'flat')
      out.postcodeRates = fields.mode === 'flat' ? [] : parseZones(fields.zones ?? '');
    if (Object.keys(custom).length) out.customFields = custom;
    return out;
  }

  async function activate(p: ShippingPolicy) {
    if (
      !window.confirm(
        `Make “${label(p)}” the live shipping rule? Checkout will use it straight away.`,
      )
    )
      return;
    if (
      await ui.run(
        () => send('POST', `/admin/shipping-policies/${p.id}/activate`, {}, csrfToken),
        'This shipping rule is now used at checkout.',
      )
    )
      list.reload();
  }
  async function remove(p: ShippingPolicy) {
    if (!window.confirm(`Delete the shipping rule “${label(p)}”? This cannot be undone.`)) return;
    if (
      await ui.run(
        () => send('DELETE', `/admin/shipping-policies/${p.id}`, undefined, csrfToken),
        'Shipping rule deleted.',
      )
    )
      list.reload();
  }

  return (
    <FinanceSheet<ShippingPolicy>
      noun="rule"
      label="Shipping rules sheet"
      csvName="tiny-kars-shipping.csv"
      rows={items}
      rowId={(p) => p.id}
      rowName={label}
      lead={lead}
      columns={cols}
      defs={columns.defs}
      onSaveColumns={columns.save}
      manager={manager}
      superAdmin={superAdmin}
      canAdd={superAdmin}
      loading={list.loading}
      error={list.error}
      retry={list.reload}
      newDefaults={{ mode: 'flat' }}
      confirmSave={(changes) =>
        changes.some((c) => c.row.active)
          ? 'The live shipping rule is being changed. Customers will be charged the new amounts straight away. Save?'
          : null
      }
      onSaveRow={async (p, cells) => {
        await send('PATCH', `/admin/shipping-policies/${p.id}`, body(cells), csrfToken);
      }}
      onCreate={async (cells) => {
        await send('POST', '/admin/shipping-policies', { mode: 'flat', ...body(cells) }, csrfToken);
      }}
      filters={
        <select
          aria-label="Filter shipping rules"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">Live and draft</option>
          <option value="live">Live</option>
          <option value="draft">Draft</option>
        </select>
      }
      hint="Click a cell and type. For PIN zones write prefix, rupees and an optional name, and separate zones with a semicolon. The longest matching prefix wins."
      rowActions={
        superAdmin
          ? (p) => (
              <>
                {!p.active && (
                  <button type="button" className="btn btn-small" onClick={() => void activate(p)}>
                    <Power size={14} /> Make live
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Delete ${label(p)}`}
                  disabled={p.active || p.orders > 0}
                  title={
                    p.active
                      ? 'This rule is live. Make another rule live first.'
                      : p.orders > 0
                        ? 'Orders were charged with this rule, so it is kept for the records.'
                        : 'Delete this draft'
                  }
                  onClick={() => void remove(p)}
                >
                  <Trash2 size={15} />
                </button>
              </>
            )
          : undefined
      }
      emptyTitle="No shipping rule yet"
      emptyDetail="Checkout stays closed until one is live. Use Add row."
      footNote={
        manager && !superAdmin
          ? 'You can look at shipping rules here. Only the super admin can change them.'
          : undefined
      }
    />
  );
}
