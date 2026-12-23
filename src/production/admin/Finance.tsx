import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Power, Search, Trash2 } from 'lucide-react';
import { date, dateTime, money, send, type OrderSummary } from '../api';
import { Badge, useUI } from '../ui';
import { useResource } from '../useResource';
import { FinanceSheet, splitCells, useSheetColumns, type FCol } from './FinanceSheet';
import { newKey, PageHeading, useRole } from './shared';

type Policy = {
  id: string;
  name: string | null;
  earnPointsPer100Rupees: number;
  redeemPaisePerPoint: number;
  minimumRedeemPoints: number;
  maximumRedeemPoints: number | null;
  active: boolean;
  createdAt: string;
  customFields: Record<string, string>;
};
type Refund = {
  id: string;
  order_id: string;
  order_number: string;
  email: string;
  customer_name: string;
  amount_paise: number;
  method: 'store_credit' | 'source';
  status: string;
  reason: string | null;
  created_at: string;
  custom_fields: Record<string, string>;
  customFields: Record<string, string>;
};
type Balance = { id: string; name: string; email: string; points: number; walletPaise: number };
type Entry = {
  id: string;
  ledger: 'points' | 'credit';
  amount: number;
  kind: string;
  reason: string | null;
  createdAt: string;
  name: string;
  email: string;
  orderNumber: string | null;
  byEmail: string | null;
  customFields?: Record<string, string>;
};

const rupees = (paise: number) => String(paise / 100);
const istDay = (iso: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso));
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const signedMoney = (paise: number) => (paise > 0 ? '+' : '−') + money(Math.abs(paise));
const words = (text: string) => text.replaceAll('_', ' ');
const searchBox = (label: string, placeholder: string, q: string, set: (v: string) => void) => (
  <div className="search-input">
    <Search size={17} />
    <input
      aria-label={label}
      placeholder={placeholder}
      value={q}
      onChange={(e) => set(e.target.value)}
    />
  </div>
);

type Tab = 'refunds' | 'balances' | 'history' | 'rules';
const tabs: [Tab, string][] = [
  ['refunds', 'Refunds'],
  ['balances', 'Points & store credit'],
  ['history', 'Ledger history'],
  ['rules', 'Loyalty rules'],
];

export function FinancePage() {
  const [params] = useSearchParams();
  const [tab, setTab] = useState<Tab>(
    params.get('customer') ? 'balances' : params.get('order') ? 'refunds' : 'refunds',
  );
  return (
    <>
      <PageHeading title="REWARDS, CREDIT & REFUNDS." />
      <p className="muted">
        Every change is saved as a permanent ledger entry and can be traced later. Card, UPI and
        bank details are never stored here.
      </p>
      <div className="fsheet-tabs" role="tablist" aria-label="Loyalty and refunds">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'refunds' && <Refunds />}
      {tab === 'balances' && <Balances />}
      {tab === 'history' && <History />}
      {tab === 'rules' && <Rules />}
    </>
  );
}

function Refunds() {
  const ui = useUI();
  const { superAdmin, manager, csrfToken } = useRole();
  const [params] = useSearchParams();
  const refunds = useResource<{ items: Refund[] }>('/admin/refunds');
  const orders = useResource<{ items: OrderSummary[] }>('/admin/orders');
  const columns = useSheetColumns('/admin/refund-columns', [
    { id: 'collector', label: 'Collector' },
    { id: 'amount', label: 'Amount (₹)' },
    { id: 'method', label: 'Refund to' },
    { id: 'status', label: 'Status' },
    { id: 'reason', label: 'Reason' },
    { id: 'created', label: 'Date' },
  ]);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [method, setMethod] = useState('');
  const refundable = (orders.data?.items || []).filter(
    (o) => !['pending_payment', 'cancelled', 'refunded'].includes(o.status),
  );
  const rows = (refunds.data?.items || [])
    .map((r) => ({ ...r, customFields: r.custom_fields ?? {} }))
    .filter(
      (r) =>
        (!status || r.status === status) &&
        (!method || r.method === method) &&
        (!q.trim() ||
          [r.order_number, r.email, r.customer_name, r.reason ?? '']
            .join(' ')
            .toLowerCase()
            .includes(q.trim().toLowerCase())),
    );
  const orderLabel = (o: OrderSummary) =>
    `${o.orderNumber} · ${o.customerName} · ${money(o.totalPaise)}`;
  const orderParam = params.get('order') ?? '';

  const lead: FCol<Refund> = {
    id: 'order',
    label: 'Order',
    text: (r) => r.order_number,
    show: (r) => <b>{r.order_number}</b>,
    edit: {
      type: 'select',
      enabled: () => false,
      options: refundable.map((o) => ({ value: o.id, label: orderLabel(o) })),
    },
  };
  const cols: FCol<Refund>[] = [
    {
      id: 'collector',
      label: 'Collector',
      text: (r) => r.email,
      show: (r) => r.customer_name || r.email,
      edit: { type: 'text', enabled: () => false, inNew: false },
    },
    {
      id: 'amount',
      label: 'Amount (₹)',
      num: true,
      text: (r) => rupees(r.amount_paise),
      show: (r) => <b>{money(r.amount_paise)}</b>,
      edit: { type: 'number', enabled: () => false, placeholder: 'Amount' },
    },
    {
      id: 'method',
      label: 'Refund to',
      text: (r) => r.method,
      show: (r) => (r.method === 'store_credit' ? 'Store credit' : 'Original method'),
      edit: {
        type: 'select',
        enabled: () => false,
        options: [
          { value: 'store_credit', label: 'Store credit (instant)' },
          { value: 'source', label: 'Original payment (Razorpay)' },
        ],
      },
    },
    {
      id: 'status',
      label: 'Status',
      text: (r) => words(r.status),
      show: (r) => (
        <Badge
          status={
            r.status === 'succeeded' || r.status === 'processed'
              ? 'delivered'
              : r.status === 'failed'
                ? 'failed'
                : 'pending'
          }
          label={words(r.status)}
        />
      ),
    },
    {
      id: 'reason',
      label: 'Reason',
      text: (r) => r.reason ?? '',
      edit: { type: 'text', enabled: () => false, maxLength: 500, placeholder: 'Optional' },
    },
    {
      id: 'created',
      label: 'Date',
      text: (r) => istDay(r.created_at),
      show: (r) => dateTime(r.created_at),
    },
  ];

  async function refresh(refund: Refund) {
    if (
      await ui.run(
        () => send('POST', `/admin/refunds/${refund.id}/refresh`, {}, csrfToken),
        'Refund status refreshed from Razorpay.',
      )
    )
      refunds.reload();
  }

  return (
    <FinanceSheet<Refund>
      noun="refund"
      label="Refunds sheet"
      csvName="tiny-kars-refunds.csv"
      rows={rows}
      rowId={(r) => r.id}
      rowName={(r) => `Refund for ${r.order_number}`}
      lead={lead}
      columns={cols}
      defs={columns.defs}
      onSaveColumns={columns.save}
      manager={manager}
      superAdmin={superAdmin}
      canAdd={manager && refundable.length > 0}
      newDefaults={{ method: 'store_credit' }}
      initialNew={orderParam ? { order: orderParam } : undefined}
      loading={refunds.loading}
      error={refunds.error}
      retry={() => {
        refunds.reload();
        orders.reload();
      }}
      filters={
        <>
          {searchBox('Search refunds', 'Order, collector or reason', q, setQ)}
          <select
            aria-label="Filter by status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="succeeded">Succeeded</option>
            <option value="processing">Processing</option>
            <option value="failed">Failed</option>
          </select>
          <select
            aria-label="Filter by refund method"
            value={method}
            onChange={(e) => setMethod(e.target.value)}
          >
            <option value="">All methods</option>
            <option value="store_credit">Store credit</option>
            <option value="source">Original method</option>
          </select>
        </>
      }
      hint="Amounts, methods and reasons of recorded refunds never change. You can type in your own columns here. Use Add row to record a new refund."
      confirmSave={(_changes, created) => {
        if (!created.length) return null;
        const lines = created.map((c) => {
          const o = refundable.find((x) => x.id === (c.order || refundable[0]?.id));
          return `${o?.orderNumber ?? 'an order'}: ₹${c.amount || '?'} to ${c.method === 'source' ? 'the original payment method' : 'store credit'}`;
        });
        return `Record ${created.length === 1 ? 'this refund' : `${created.length} refunds`}?\n\n${lines.join('\n')}\n\nThis moves money and cannot be undone.`;
      }}
      onSaveRow={async (r, cells) => {
        await send(
          'PATCH',
          `/admin/refunds/${r.id}`,
          { customFields: splitCells(cells).custom },
          csrfToken,
        );
      }}
      onCreate={async (cells) => {
        const orderId = cells.order || refundable[0]?.id;
        if (!orderId) throw new Error('Choose the paid order to refund.');
        const text = (cells.amount ?? '').trim();
        if (!/^\d+(\.\d{1,2})?$/.test(text) || Number(text) <= 0)
          throw new Error('A refund needs an amount above ₹0.');
        const order = refundable.find((o) => o.id === orderId);
        if (order && Number(text) * 100 > order.totalPaise)
          throw new Error(
            `The refund cannot be more than the order total of ${money(order.totalPaise)}.`,
          );
        await send(
          'POST',
          '/admin/refunds',
          {
            orderId,
            amountPaise: Math.round(Number(text) * 100),
            method: cells.method || 'store_credit',
            ...(cells.reason?.trim() ? { reason: cells.reason.trim() } : {}),
            idempotencyKey: newKey(),
          },
          csrfToken,
        );
        orders.reload();
      }}
      rowActions={(r) =>
        r.method === 'source' && r.status === 'processing' ? (
          <button type="button" className="btn btn-small" onClick={() => void refresh(r)}>
            Check status
          </button>
        ) : null
      }
      emptyTitle="No refunds recorded"
      emptyDetail="Use Add row to refund a paid order."
      footNote="Refunds are never deleted: the money has moved, so each one stays as a record."
    />
  );
}

function Balances() {
  const { superAdmin, manager, csrfToken } = useRole();
  const [params, setParams] = useSearchParams();
  const only = params.get('customer') ?? '';
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const id = setTimeout(() => setSearch(q.trim()), 300);
    return () => clearTimeout(id);
  }, [q]);
  const list = useResource<{ items: Balance[] }>(
    `/admin/finance-balances${search ? `?q=${encodeURIComponent(search)}` : ''}`,
  );
  const rows = (list.data?.items || []).filter((b) => !only || b.id === only);

  const lead: FCol<Balance> = {
    id: 'name',
    label: 'Collector',
    text: (b) => b.name,
    show: (b) => <b>{b.name}</b>,
  };
  const cols: FCol<Balance>[] = [
    { id: 'email', label: 'Email', text: (b) => b.email },
    {
      id: 'points',
      label: 'Loyalty points',
      num: true,
      text: (b) => String(b.points),
      edit: {
        type: 'number',
        title: 'Type the new balance. The difference is saved as an adjustment.',
      },
    },
    {
      id: 'wallet',
      label: 'Store credit (₹)',
      num: true,
      text: (b) => rupees(b.walletPaise),
      show: (b) => money(b.walletPaise),
      edit: {
        type: 'number',
        title: 'Type the new balance. The difference is saved as an adjustment.',
      },
    },
    {
      id: 'reason',
      label: 'Reason (optional)',
      text: () => '',
      editOnly: true,
      edit: { type: 'text', maxLength: 500, placeholder: 'Why?' },
    },
  ];

  async function adjust(path: string, body: Record<string, unknown>) {
    await send('POST', path, { ...body, idempotencyKey: newKey() }, csrfToken);
  }
  return (
    <FinanceSheet<Balance & { customFields?: Record<string, string> }>
      noun="collector"
      label="Points and store credit sheet"
      csvName="tiny-kars-balances.csv"
      rows={rows}
      rowId={(b) => b.id}
      rowName={(b) => b.name}
      lead={lead}
      columns={cols}
      manager={manager}
      superAdmin={superAdmin}
      loading={list.loading}
      error={list.error}
      retry={list.reload}
      filters={
        <>
          {searchBox('Search collectors', 'Name or email', q, setQ)}
          {only && (
            <button type="button" className="btn btn-small" onClick={() => setParams({})}>
              Showing one collector · Show all
            </button>
          )}
        </>
      }
      hint="Type the new points or store-credit balance. The difference is saved as an adjustment in the ledger, with your reason if you add one. Store credit cannot go below ₹0."
      confirmSave={(changes) =>
        `Save these adjustments? They are written to the ledger and logged.\n\n${changes
          .map(({ row, cells }) => {
            const parts: string[] = [];
            if ('points' in cells) parts.push(`points ${row.points} → ${cells.points || '?'}`);
            if ('wallet' in cells)
              parts.push(`credit ${money(row.walletPaise)} → ₹${cells.wallet || '?'}`);
            return `${row.name}: ${parts.join(', ') || 'reason only'}`;
          })
          .join('\n')}`
      }
      onSaveRow={async (b, cells) => {
        const reason = cells.reason?.trim();
        let did = 0;
        try {
          if ('points' in cells) {
            const text = cells.points.trim();
            if (!/^\d+$/.test(text)) throw new Error('Points must be a whole number, 0 or more.');
            const delta = Number(text) - b.points;
            if (delta) {
              await adjust('/admin/loyalty-adjustments', {
                customerId: b.id,
                points: delta,
                ...(reason ? { reason } : {}),
              });
              did++;
            }
          }
          if ('wallet' in cells) {
            const text = cells.wallet.trim();
            if (!/^\d+(\.\d{1,2})?$/.test(text))
              throw new Error('Store credit must be a rupee amount, ₹0 or more.');
            const delta = Math.round(Number(text) * 100) - b.walletPaise;
            if (delta) {
              await adjust('/admin/wallet-adjustments', {
                customerId: b.id,
                amountPaise: delta,
                ...(reason ? { reason } : {}),
              });
              did++;
            }
          }
        } catch (error) {
          if (did) list.reload();
          throw error;
        }
        if (!did) throw new Error('Nothing changed: the balance is the same as before.');
      }}
      emptyTitle="No collectors match"
      emptyDetail="Customers appear here after they sign up."
      footNote="Balances come from the ledger, so they are changed with adjustments rather than overwritten. Every adjustment is logged."
    />
  );
}

function History() {
  const { superAdmin, manager } = useRole();
  const list = useResource<{ items: Entry[] }>('/admin/finance-ledger');
  const [q, setQ] = useState('');
  const [ledger, setLedger] = useState('');
  const [kind, setKind] = useState('');
  const all = list.data?.items || [];
  const kinds = [...new Set(all.map((e) => e.kind))];
  const rows = all.filter(
    (e) =>
      (!ledger || e.ledger === ledger) &&
      (!kind || e.kind === kind) &&
      (!q.trim() ||
        [e.name, e.email, e.reason ?? '', e.orderNumber ?? '', e.byEmail ?? '']
          .join(' ')
          .toLowerCase()
          .includes(q.trim().toLowerCase())),
  );
  const amountText = (e: Entry) =>
    e.ledger === 'points' ? signed(e.amount) : signedMoney(e.amount);
  const lead: FCol<Entry> = {
    id: 'when',
    label: 'Date',
    text: (e) => istDay(e.createdAt),
    show: (e) => dateTime(e.createdAt),
  };
  const cols: FCol<Entry>[] = [
    { id: 'who', label: 'Collector', text: (e) => e.email, show: (e) => e.name || e.email },
    {
      id: 'ledger',
      label: 'Ledger',
      text: (e) => (e.ledger === 'points' ? 'Points' : 'Store credit'),
    },
    { id: 'kind', label: 'Entry', text: (e) => words(e.kind) },
    {
      id: 'amount',
      label: 'Amount',
      num: true,
      text: (e) => amountText(e),
      show: (e) => <b>{amountText(e)}</b>,
    },
    { id: 'order', label: 'Order', text: (e) => e.orderNumber ?? '' },
    { id: 'reason', label: 'Reason', text: (e) => e.reason ?? '' },
    { id: 'by', label: 'By', text: (e) => e.byEmail ?? '' },
  ];
  return (
    <FinanceSheet<Entry>
      noun="entry"
      label="Ledger history sheet"
      csvName="tiny-kars-ledger.csv"
      rows={rows}
      rowId={(e) => e.id}
      rowName={(e) => e.name}
      lead={lead}
      columns={cols}
      manager={manager}
      superAdmin={superAdmin}
      editable={false}
      loading={list.loading}
      error={list.error}
      retry={list.reload}
      filters={
        <>
          {searchBox('Search the ledger', 'Collector, order or reason', q, setQ)}
          <select
            aria-label="Filter by ledger"
            value={ledger}
            onChange={(e) => setLedger(e.target.value)}
          >
            <option value="">Points and credit</option>
            <option value="points">Points</option>
            <option value="credit">Store credit</option>
          </select>
          <select
            aria-label="Filter by entry type"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
          >
            <option value="">All entry types</option>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {words(k)}
              </option>
            ))}
          </select>
        </>
      }
      emptyTitle="No ledger entries yet"
      footNote="The ledger is append-only: entries can never be edited or deleted. To correct a balance, add an adjustment on the Points & store credit tab."
    />
  );
}

function Rules() {
  const ui = useUI();
  const { superAdmin, manager, csrfToken } = useRole();
  const list = useResource<{ items: Policy[] }>('/admin/loyalty-policies');
  const columns = useSheetColumns('/admin/loyalty-columns', [
    { id: 'earn', label: 'Points per ₹100' },
    { id: 'value', label: 'Value of 1 point (₹)' },
    { id: 'minimum', label: 'Minimum to redeem' },
    { id: 'maximum', label: 'Maximum per order' },
    { id: 'status', label: 'Status' },
    { id: 'created', label: 'Created' },
  ]);
  const items = list.data?.items || [];
  const label = (p: Policy) => p.name || `${p.earnPointsPer100Rupees} pts per ₹100`;
  const lead: FCol<Policy> = {
    id: 'name',
    label: 'Rule name',
    text: (p) => p.name ?? '',
    show: (p) => <b>{label(p)}</b>,
    edit: { type: 'text', maxLength: 100, placeholder: 'Optional' },
  };
  const cols: FCol<Policy>[] = [
    {
      id: 'earn',
      label: 'Points per ₹100',
      num: true,
      text: (p) => String(p.earnPointsPer100Rupees),
      edit: { type: 'number', placeholder: '0' },
    },
    {
      id: 'value',
      label: 'Value of 1 point (₹)',
      num: true,
      text: (p) => rupees(p.redeemPaisePerPoint),
      show: (p) => money(p.redeemPaisePerPoint),
      edit: { type: 'number', placeholder: 'Required' },
    },
    {
      id: 'minimum',
      label: 'Minimum to redeem',
      num: true,
      text: (p) => (p.minimumRedeemPoints ? String(p.minimumRedeemPoints) : ''),
      show: (p) => (p.minimumRedeemPoints ? `${p.minimumRedeemPoints} pts` : '—'),
      edit: { type: 'number' },
    },
    {
      id: 'maximum',
      label: 'Maximum per order',
      num: true,
      text: (p) => (p.maximumRedeemPoints === null ? '' : String(p.maximumRedeemPoints)),
      show: (p) => (p.maximumRedeemPoints === null ? '—' : `${p.maximumRedeemPoints} pts`),
      edit: { type: 'number', placeholder: 'No limit' },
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
  const whole = (text: string, what: string) => {
    if (!/^\d+$/.test(text.trim())) throw new Error(`${what} must be a whole number.`);
    return Number(text.trim());
  };
  function body(cells: Record<string, string>) {
    const { fields, custom } = splitCells(cells);
    const out: Record<string, unknown> = {};
    if ('name' in fields) out.name = fields.name.trim() || null;
    if ('earn' in fields)
      out.earnPointsPer100Rupees = fields.earn.trim() ? whole(fields.earn, 'Points per ₹100') : 0;
    if ('value' in fields) {
      const text = fields.value.trim();
      if (!/^\d+(\.\d{1,2})?$/.test(text) || Math.round(Number(text) * 100) < 1)
        throw new Error('One point needs a value of at least ₹0.01.');
      out.redeemPaisePerPoint = Math.round(Number(text) * 100);
    }
    if ('minimum' in fields)
      out.minimumRedeemPoints = fields.minimum.trim() ? whole(fields.minimum, 'Minimum') : null;
    if ('maximum' in fields)
      out.maximumRedeemPoints = fields.maximum.trim() ? whole(fields.maximum, 'Maximum') : null;
    if (Object.keys(custom).length) out.customFields = custom;
    return out;
  }
  async function activate(p: Policy) {
    if (
      !window.confirm(
        `Make “${label(p)}” the live loyalty rule? Customers earn and redeem by it straight away.`,
      )
    )
      return;
    if (
      await ui.run(
        () => send('POST', `/admin/loyalty-policies/${p.id}/activate`, {}, csrfToken),
        'Loyalty rule is now live.',
      )
    )
      list.reload();
  }
  async function remove(p: Policy) {
    if (!window.confirm(`Delete the loyalty rule “${label(p)}”? This cannot be undone.`)) return;
    if (
      await ui.run(
        () => send('DELETE', `/admin/loyalty-policies/${p.id}`, undefined, csrfToken),
        'Loyalty rule deleted.',
      )
    )
      list.reload();
  }
  return (
    <FinanceSheet<Policy>
      noun="rule"
      label="Loyalty rules sheet"
      csvName="tiny-kars-loyalty-rules.csv"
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
      confirmSave={(changes) =>
        changes.some((c) => c.row.active)
          ? 'The live loyalty rule is being changed. Customers earn and redeem by the new values straight away. Save?'
          : null
      }
      onSaveRow={async (p, cells) => {
        await send('PATCH', `/admin/loyalty-policies/${p.id}`, body(cells), csrfToken);
      }}
      onCreate={async (cells) => {
        const out = body(cells);
        if (!out.redeemPaisePerPoint)
          throw new Error('A rule needs the value of one point in rupees.');
        await send('POST', '/admin/loyalty-policies', out, csrfToken);
      }}
      hint="Click a cell and type. Leave a limit empty if there is none. Changing the live rule changes what customers earn and redeem at once, and is logged."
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
                  disabled={p.active}
                  title={
                    p.active
                      ? 'This rule is live. Make another rule live first.'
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
      emptyTitle="No loyalty rule yet"
      emptyDetail="Customers earn no points until one is live. Use Add row."
      footNote={
        manager && !superAdmin
          ? 'You can look at loyalty rules here. Only the super admin can change them.'
          : undefined
      }
    />
  );
}
