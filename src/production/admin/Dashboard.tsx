import { Link } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Boxes,
  CalendarDays,
  CheckCircle2,
  IndianRupee,
  MailWarning,
  MessageSquareWarning,
  PackageX,
  ReceiptText,
  RefreshCw,
  ShoppingBag,
  TrendingUp,
  Truck,
  type LucideIcon,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { dateTime, money } from '../api';
import { useResource } from '../useResource';
import { Badge, Empty, ErrorPanel, PageLoading } from '../ui';
import { PageHeading } from './shared';
import { chartColours, useAdminTheme } from './theme';
import './dashboard.css';

type Dashboard = {
  todayOrders: number;
  merchandiseSales30Paise: number;
  knownCost30Paise: number;
  knownGrossProfit30Paise: number;
  unknownCostBills: number;
  recordedPurchaseCost30Paise: number;
  missingPieces: number;
  onlineRevenuePaise: number;
  averageOrderPaise: number;
  offlineRevenueTodayPaise: number;
  offlineBillsToday: number;
  eventRevenueTodayPaise: number;
  eventBillsToday: number;
  liveEvents: {
    id: string;
    name: string | null;
    eventDate: string | null;
    carsTaken: number;
    carsSold: number;
    salesPaise: number;
  }[];
  lowStock: number;
  pendingShipments: number;
  failedTallyJobs: number;
  failedNotifications: number;
  openRequests: number;
  customers: number;
  daily: { day: string; orders: number; revenuePaise: number }[];
  brandSales: { brand: string; revenuePaise: number }[];
  latestOrders: {
    id: string;
    orderNumber: string;
    status: string;
    totalPaise: number;
    createdAt: string;
    customerName: string | null;
  }[];
};

type Tile = {
  label: string;
  value: string | number;
  note?: string;
  Icon: LucideIcon;
  to: string;
  tone: 'red' | 'amber' | 'green' | 'blue' | 'violet';
};

function KpiTile({ tile, large = false }: { tile: Tile; large?: boolean }) {
  const { Icon } = tile;
  return (
    <Link
      to={tile.to}
      className={`kpi dash-kpi tone-${tile.tone}${large ? ' dash-kpi-large' : ''}`}
    >
      <span className="dash-kpi-icon" aria-hidden="true">
        <Icon size={large ? 20 : 18} />
      </span>
      <span className="dash-kpi-text">
        <span className="dash-kpi-label">{tile.label}</span>
        <strong>{tile.value}</strong>
        {tile.note && <small>{tile.note}</small>}
      </span>
      <ArrowUpRight className="dash-kpi-go" size={16} aria-hidden="true" />
    </Link>
  );
}

export function DashboardPage() {
  const data = useResource<Dashboard>('/admin/dashboard');
  const colours = chartColours[useAdminTheme()];
  if (data.loading) return <PageLoading label="Loading the dashboard…" />;
  if (data.error || !data.data)
    return <ErrorPanel error={data.error || new Error('No data.')} retry={data.reload} />;
  const d = data.data;
  const margin =
    d.merchandiseSales30Paise > 0
      ? `${Math.round((d.knownGrossProfit30Paise / d.merchandiseSales30Paise) * 100)}% margin · known costs`
      : 'Known costs only';
  const today: Tile[] = [
    {
      label: 'Orders today',
      value: d.todayOrders,
      Icon: ShoppingBag,
      to: '/admin/orders',
      tone: 'red',
    },
    {
      label: 'Counter sales today',
      value: money(d.offlineRevenueTodayPaise),
      note: `${d.offlineBillsToday} ${d.offlineBillsToday === 1 ? 'bill' : 'bills'}`,
      Icon: ReceiptText,
      to: '/admin/billing',
      tone: 'amber',
    },
    {
      label: 'Event sales today',
      value: money(d.eventRevenueTodayPaise),
      note: `${d.eventBillsToday} ${d.eventBillsToday === 1 ? 'bill' : 'bills'}`,
      Icon: CalendarDays,
      to: '/admin/events',
      tone: 'violet',
    },
    {
      label: 'Waiting to ship',
      value: d.pendingShipments,
      Icon: Truck,
      to: '/admin/orders',
      tone: 'blue',
    },
    {
      label: 'Open customer requests',
      value: d.openRequests,
      Icon: MessageSquareWarning,
      to: '/admin/orders?request=open',
      tone: 'violet',
    },
  ];
  const month: Tile[] = [
    {
      label: 'Merchandise sales',
      value: money(d.merchandiseSales30Paise),
      Icon: IndianRupee,
      to: '/admin/billing',
      tone: 'green',
    },
    {
      label: 'Gross profit',
      value: money(d.knownGrossProfit30Paise),
      note: margin,
      Icon: TrendingUp,
      to: '/admin/billing',
      tone: 'green',
    },
    {
      label: 'Purchase costs',
      value: money(d.recordedPurchaseCost30Paise),
      Icon: Boxes,
      to: '/admin/purchases',
      tone: 'amber',
    },
    {
      label: 'Online revenue',
      value: money(d.onlineRevenuePaise),
      note: `Average order ${money(d.averageOrderPaise)}`,
      Icon: IndianRupee,
      to: '/admin/orders',
      tone: 'blue',
    },
  ];
  const attention = [
    { label: 'Low-stock models', count: d.lowStock, Icon: Boxes, to: '/admin/inventory?low=1' },
    { label: 'Missing pieces', count: d.missingPieces, Icon: PackageX, to: '/admin/inventory' },
    {
      label: 'Bills missing cost data',
      count: d.unknownCostBills,
      Icon: ReceiptText,
      to: '/admin/billing',
    },
    { label: 'Failed Tally syncs', count: d.failedTallyJobs, Icon: RefreshCw, to: '/admin/tally' },
    {
      label: 'Undelivered customer messages',
      count: d.failedNotifications,
      Icon: MailWarning,
      to: '/admin/settings',
    },
  ];
  const needs = attention.filter((item) => item.count > 0).length;
  const daily = d.daily.map((row) => ({
    day: new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' }).format(
      new Date(`${row.day}T00:00:00+05:30`),
    ),
    orders: row.orders,
  }));
  const brands = d.brandSales.map((row) => ({ brand: row.brand, revenue: row.revenuePaise / 100 }));
  const tooltip = {
    background: colours.tooltipBg,
    border: `1px solid ${colours.tooltipBorder}`,
    borderRadius: 8,
    color: colours.tooltipText,
  };
  return (
    <div className="dash">
      <PageHeading title="Dashboard" />

      <section aria-labelledby="dash-today">
        <h2 id="dash-today" className="dash-section-title">
          Today
        </h2>
        <div className="dash-grid dash-grid-4">
          {today.map((tile) => (
            <KpiTile key={tile.label} tile={tile} large />
          ))}
        </div>
        {d.liveEvents.length > 0 && (
          <div className="panel dash-live" aria-label="Live events">
            <h3>
              <span className="live-dot" aria-hidden="true" /> Live events
            </h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Event</th>
                    <th>Date</th>
                    <th className="num">Cars taken</th>
                    <th className="num">Sold</th>
                    <th className="num">Sales so far</th>
                  </tr>
                </thead>
                <tbody>
                  {d.liveEvents.map((event) => (
                    <tr key={event.id}>
                      <td>
                        <Link to={`/admin/events/${event.id}`}>
                          {event.name || 'Untitled event'}
                        </Link>
                      </td>
                      <td>{event.eventDate || '—'}</td>
                      <td className="num">{event.carsTaken}</td>
                      <td className="num">{event.carsSold}</td>
                      <td className="num">
                        <b>{money(event.salesPaise)}</b>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <div className="dash-split">
        <section aria-labelledby="dash-month">
          <h2 id="dash-month" className="dash-section-title">
            Last 30 days
          </h2>
          <div className="dash-grid dash-grid-month">
            {month.map((tile) => (
              <KpiTile key={tile.label} tile={tile} />
            ))}
          </div>
        </section>
        <section className="panel dash-attention" aria-labelledby="dash-attention">
          <h2 id="dash-attention">
            <AlertTriangle size={18} aria-hidden="true" /> Needs attention
            <span className={needs ? 'dash-pill warn' : 'dash-pill ok'}>
              {needs ? `${needs} to check` : 'All clear'}
            </span>
          </h2>
          <ul>
            {attention.map(({ label, count, Icon, to }) => (
              <li key={label}>
                <Link to={to} className={count ? 'is-due' : ''}>
                  <Icon size={17} aria-hidden="true" />
                  <span>{label}</span>
                  <b>{count || <CheckCircle2 size={16} aria-label="None" />}</b>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <div className="charts-grid dash-charts">
        <div className="panel chart-panel">
          <div className="section-top">
            <h2>ORDERS, LAST 30 DAYS</h2>
            <Activity size={19} aria-hidden="true" />
          </div>
          <div className="chart-box">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={daily} margin={{ top: 10, right: 12, bottom: 0, left: -20 }}>
                <defs>
                  <linearGradient id="chart-red" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={colours.line} stopOpacity={0.35} />
                    <stop offset="100%" stopColor={colours.line} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke={colours.grid} vertical={false} />
                <XAxis
                  dataKey="day"
                  tick={{ fill: colours.axis, fontSize: 11 }}
                  interval={6}
                  tickLine={false}
                  axisLine={{ stroke: colours.grid }}
                />
                <YAxis
                  allowDecimals={false}
                  tick={{ fill: colours.axis, fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                />
                <Tooltip contentStyle={tooltip} />
                <Area
                  type="monotone"
                  dataKey="orders"
                  name="Paid orders"
                  stroke={colours.line}
                  fill="url(#chart-red)"
                  strokeWidth={2}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
        <div className="panel chart-panel">
          <h2>SALES BY BRAND</h2>
          <div className="chart-box">
            {brands.length ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={brands} margin={{ top: 20, right: 10, bottom: 20, left: 0 }}>
                  <CartesianGrid stroke={colours.grid} vertical={false} />
                  <XAxis
                    dataKey="brand"
                    tick={{ fill: colours.axis, fontSize: 10 }}
                    angle={-25}
                    textAnchor="end"
                    interval={0}
                    axisLine={{ stroke: colours.grid }}
                    tickLine={false}
                  />
                  <YAxis
                    tickFormatter={(v) => (Number(v) >= 1000 ? `${Number(v) / 1000}k` : String(v))}
                    tick={{ fill: colours.axis, fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    formatter={(value) => money(Number(value) * 100)}
                    contentStyle={tooltip}
                    cursor={{ fill: colours.grid, opacity: 0.5 }}
                  />
                  <Bar dataKey="revenue" name="Sales" fill={colours.bar} radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <Empty title="No sales yet" detail="Paid orders will appear here." />
            )}
          </div>
        </div>
      </div>
      <div className="panel">
        <div className="section-top">
          <h2>LATEST ORDERS</h2>
          <Link className="text-link" to="/admin/orders">
            All orders <ArrowUpRight size={15} />
          </Link>
        </div>
        {d.latestOrders.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Collector</th>
                  <th>Placed</th>
                  <th>Status</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {d.latestOrders.map((order) => (
                  <tr key={order.id}>
                    <td>
                      <Link to={`/admin/orders/${order.id}`}>{order.orderNumber}</Link>
                    </td>
                    <td>{order.customerName || '—'}</td>
                    <td>{dateTime(order.createdAt)}</td>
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
          <Empty title="No orders yet" detail="Paid online orders will appear here." />
        )}
      </div>
    </div>
  );
}
