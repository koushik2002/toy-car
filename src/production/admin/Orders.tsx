import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, MessageSquareWarning, RefreshCw, Search, X } from 'lucide-react';
import { money, request, type OrderSummary } from '../api';
import { Badge, Empty, ErrorPanel, useUI } from '../ui';
import { useRole } from './shared';
import {
  advanceMessage,
  advanceOrder,
  filterFromParams,
  hasOpenRequest,
  orderFilters,
  paymentLabel,
  type AdvanceStatus,
  type OrderFilter,
} from './orderDesk';
import './orders.css';

export { OrderDeskDetail } from './OrderDeskDetail';

const pageSize = 100;

const placedDay = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  timeZone: 'Asia/Kolkata',
});
const placedTime = new Intl.DateTimeFormat('en-IN', {
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});

/** Loads the newest online orders for a search, a page of 100 at a time. */
function useOrderList(q: string) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    items: OrderSummary[];
    loading: boolean;
    error: Error | null;
    more: boolean;
  }>({ items: [], loading: true, error: null, more: false });

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: null }));
    const query = new URLSearchParams();
    if (q) query.set('q', q);
    void request<{ items: OrderSummary[] }>(`/admin/orders?${query}`, {
      signal: controller.signal,
    }).then(
      (data) => {
        if (!controller.signal.aborted)
          setState({
            items: data.items,
            loading: false,
            error: null,
            more: data.items.length === pageSize,
          });
      },
      (error: Error) => {
        if (!controller.signal.aborted) setState({ items: [], loading: false, error, more: false });
      },
    );
    return () => controller.abort();
  }, [q, attempt]);

  const loadMore = useCallback(async () => {
    const query = new URLSearchParams();
    if (q) query.set('q', q);
    query.set('offset', String(state.items.length));
    setState((current) => ({ ...current, loading: true }));
    try {
      const data = await request<{ items: OrderSummary[] }>(`/admin/orders?${query}`);
      setState((current) => {
        const seen = new Set(current.items.map((item) => item.id));
        return {
          items: [...current.items, ...data.items.filter((item) => !seen.has(item.id))],
          loading: false,
          error: null,
          more: data.items.length === pageSize,
        };
      });
    } catch (error) {
      setState((current) => ({ ...current, loading: false, error: error as Error }));
    }
  }, [q, state.items.length]);

  const replace = useCallback((order: OrderSummary) => {
    setState((current) => ({
      ...current,
      items: current.items.map((item) => (item.id === order.id ? { ...item, ...order } : item)),
    }));
  }, []);

  return { ...state, reload: () => setAttempt((value) => value + 1), loadMore, replace };
}

export function OrdersPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const ui = useUI();
  const { staff, manager, csrfToken } = useRole();
  const [q, setQ] = useState(params.get('q') || '');
  const [busyId, setBusyId] = useState('');
  const paramsKey = params.toString();
  useEffect(() => {
    const id = setTimeout(() => {
      const next = new URLSearchParams(paramsKey);
      if (q.trim()) next.set('q', q.trim());
      else next.delete('q');
      if (next.toString() !== paramsKey) setParams(next, { replace: true });
    }, 300);
    return () => clearTimeout(id);
  }, [paramsKey, q, setParams]);

  // Delivery staff land on the parcels they can act on; managers see everything.
  const fallback: OrderFilter = staff ? 'in_transit' : 'all';
  const filter = filterFromParams(params, fallback);
  const active = orderFilters.find((item) => item.key === filter)!;
  const search = params.get('q') || '';
  const list = useOrderList(search);
  const visible = list.items.filter(active.match);

  function pick(key: OrderFilter) {
    const next = new URLSearchParams(params);
    next.delete('status');
    next.delete('request');
    if (key === 'requests') next.set('request', 'open');
    else if (key !== fallback) next.set('status', key);
    setParams(next);
  }

  async function advance(order: OrderSummary, status: AdvanceStatus) {
    setBusyId(order.id);
    await ui.run(async () => {
      list.replace(await advanceOrder(order.id, status, csrfToken));
    }, `${order.orderNumber}: ${advanceMessage[status]}`);
    setBusyId('');
  }

  // "Awaiting payment" only matters when an abandoned checkout exists.
  // Delivery staff get their own parcels first so the active chip is visible on a phone.
  const chips = orderFilters
    .filter((item) => item.key !== 'unpaid' || item.key === filter || list.items.some(item.match))
    .sort((a, b) => (staff ? Number(b.key === 'in_transit') - Number(a.key === 'in_transit') : 0));

  return (
    <div className="od-list-page">
      <div className="od-list-head">
        <div>
          <h1>Orders &amp; delivery</h1>
          <p className="muted">
            {staff
              ? 'Take shipped parcels out for delivery and confirm who received them.'
              : 'Pack, ship and deliver online orders, and answer customer requests.'}
          </p>
        </div>
      </div>

      <div className="od-filters" role="group" aria-label="Filter orders by status">
        {chips.map((item) => {
          const count = list.items.filter(item.match).length;
          return (
            <button
              key={item.key}
              type="button"
              className={`od-chip${item.key === 'requests' && count ? ' od-chip-alert' : ''}`}
              aria-pressed={item.key === filter}
              onClick={() => pick(item.key)}
            >
              {item.label}
              <span className="od-chip-count">
                {list.loading && !list.items.length ? '–' : count}
              </span>
            </button>
          );
        })}
      </div>

      <div className="admin-toolbar od-toolbar">
        <div className="search-input">
          <Search size={16} />
          <input
            aria-label="Search orders"
            value={q}
            onChange={(event) => setQ(event.target.value)}
            placeholder="Order no., customer name, email or tracking"
          />
          {q && (
            <button
              type="button"
              className="od-clear"
              aria-label="Clear search"
              onClick={() => setQ('')}
            >
              <X size={15} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="btn btn-small"
          onClick={list.reload}
          disabled={list.loading}
        >
          <RefreshCw size={14} /> Refresh
        </button>
        <span className="od-count muted" role="status">
          {list.loading && !list.items.length
            ? 'Loading orders…'
            : `${visible.length} ${visible.length === 1 ? 'order' : 'orders'}${
                filter === 'all' ? '' : ` of ${list.items.length}${list.more ? '+' : ''}`
              }`}
        </span>
      </div>

      <div className="panel od-table-panel">
        {list.error ? (
          <ErrorPanel error={list.error} retry={list.reload} />
        ) : !visible.length && !list.loading ? null : (
          <div className="table-wrap od-table-wrap">
            <table className="od-table">
              <thead>
                <tr>
                  <th>Order no.</th>
                  <th>Customer</th>
                  <th>Placed (IST)</th>
                  <th className="num">Items</th>
                  <th className="num">Total</th>
                  <th>Payment</th>
                  <th>Status</th>
                  <th>Next action</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((order) => {
                  const open = hasOpenRequest(order);
                  const payment = paymentLabel(order);
                  const created = new Date(order.createdAt);
                  return (
                    <tr
                      key={order.id}
                      className={open ? 'od-row-request' : undefined}
                      onClick={() => navigate(`/admin/orders/${order.id}`)}
                    >
                      <td className="od-c-order">
                        <Link to={`/admin/orders/${order.id}`} onClick={stop}>
                          {order.orderNumber}
                        </Link>
                        {open && (
                          <span className="od-flag">
                            <MessageSquareWarning size={12} />
                            {order.latestRequest?.kind === 'cancel'
                              ? 'Cancel request'
                              : 'Return request'}
                          </span>
                        )}
                      </td>
                      <td className="od-c-customer">
                        <span className="od-ellipsis">{order.customerName || '—'}</span>
                        <small>{order.city || order.customerEmail}</small>
                      </td>
                      <td className="od-c-placed">
                        {placedDay.format(created)}
                        <small>{placedTime.format(created)}</small>
                      </td>
                      <td className="od-c-items num">
                        <span className="od-items-count">
                          {order.itemCount} {order.itemCount === 1 ? 'item' : 'items'}
                        </span>
                        <small className="od-ellipsis">{order.firstItemName}</small>
                      </td>
                      <td className="od-c-total num">
                        <b>{money(order.totalPaise)}</b>
                      </td>
                      <td className="od-c-pay">
                        <span className={`od-pay od-tone-${payment.tone}`}>{payment.text}</span>
                      </td>
                      <td className="od-c-status">
                        <Badge status={order.status} />
                      </td>
                      <td className="od-c-next">
                        <NextAction
                          order={order}
                          manager={manager}
                          busy={busyId === order.id}
                          onAdvance={(status) => void advance(order, status)}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!list.loading && !list.error && !visible.length && (
          <Empty
            title={search ? `No orders match “${search}”` : active.empty}
            detail={
              search
                ? 'Search looks at order numbers, customer names, emails and tracking numbers.'
                : filter !== 'all'
                  ? 'Try another filter above.'
                  : undefined
            }
          >
            {(search || filter !== fallback) && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  setQ('');
                  setParams(new URLSearchParams(), { replace: true });
                }}
              >
                Show all orders
              </button>
            )}
          </Empty>
        )}
        {list.more && !list.error && (
          <div className="od-more">
            <button
              type="button"
              className="btn btn-small"
              disabled={list.loading}
              onClick={() => void list.loadMore()}
            >
              Load older orders
            </button>
            <small className="muted">Counts above cover the orders loaded so far.</small>
          </div>
        )}
      </div>
    </div>
  );
}

const stop = (event: MouseEvent) => event.stopPropagation();

/** The one thing to do next for an order, as a button when it is a single safe call. */
function NextAction({
  order,
  manager,
  busy,
  onAdvance,
}: {
  order: OrderSummary;
  manager: boolean;
  busy: boolean;
  onAdvance: (status: AdvanceStatus) => void;
}) {
  const open = hasOpenRequest(order);
  const to = `/admin/orders/${order.id}`;
  const link = (label: string, primary = false) => (
    <Link
      className={`btn btn-small od-next-btn${primary ? ' od-next-strong' : ''}`}
      to={to}
      onClick={stop}
    >
      {label} <ArrowRight size={14} />
    </Link>
  );
  const button = (label: string, status: AdvanceStatus) => (
    <button
      type="button"
      className="btn btn-primary btn-small od-next-btn"
      disabled={busy}
      onClick={(event) => {
        event.stopPropagation();
        onAdvance(status);
      }}
    >
      {busy ? 'Saving…' : label}
    </button>
  );
  const note = (text: string) => <span className="od-next-note">{text}</span>;

  if (open && manager) return link('Review request', true);
  switch (order.status) {
    case 'paid':
      return manager ? button('Start packing', 'processing') : note('Waiting to be packed');
    case 'processing':
      return manager ? link('Pack & ship', true) : note('Being packed');
    case 'shipped':
      return open ? note('On hold: request open') : button('Out for delivery', 'out_for_delivery');
    case 'out_for_delivery':
      return link('Confirm delivery', true);
    case 'pending_payment':
      return note('Awaiting payment');
    case 'delivered':
      return note('Done');
    case 'refund_pending':
      return manager ? link('Refund due') : note('Closed');
    default:
      return note('Closed');
  }
}
