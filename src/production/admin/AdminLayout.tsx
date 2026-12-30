import { Suspense, useEffect, useRef, useState } from 'react';
import { Link, Navigate, NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  ArrowUpRight,
  Barcode,
  Boxes,
  CalendarDays,
  CircleDot,
  LayoutDashboard,
  Package,
  ReceiptText,
  RefreshCw,
  ShieldCheck,
  ScrollText,
  ShoppingBag,
  Tags,
  Truck,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { request } from '../api';
import { Empty } from '../ui';
import { useRole } from './shared';

type Role = 'seller' | 'staff' | 'admin' | 'super_admin';
const managers: Role[] = ['admin', 'super_admin'];
/** The menu, grouped by the job at hand (client review, 27 Dec 2026). */
const groups: [
  group: string,
  items: [path: string, label: string, Icon: LucideIcon, roles: Role[]][],
][] = [
  ['', [['', 'Dashboard', LayoutDashboard, managers]]],
  [
    'Sell',
    [
      ['billing', 'Billing desk', ReceiptText, ['seller', ...managers]],
      ['events', 'Events', CalendarDays, ['seller', 'staff', ...managers]],
    ],
  ],
  [
    'Stock',
    [
      ['purchases', 'Stock in', Truck, managers],
      ['inventory', 'Stock sheet', Boxes, managers],
      ['labels', 'Labels', Barcode, managers],
    ],
  ],
  [
    'Website',
    [
      ['products', 'Products', Package, managers],
      ['orders', 'Orders & delivery', ShoppingBag, ['staff', ...managers]],
      ['offers', 'Offers & shipping', Tags, managers],
      ['customers', 'Collectors', Users, managers],
    ],
  ],
  [
    'Admin',
    [
      ['finance', 'Loyalty & refunds', Wallet, managers],
      ['tally', 'Tally sync', RefreshCw, managers],
      ['audit', 'Audit logs', ScrollText, managers],
      ['team', 'Team & codes', ShieldCheck, ['super_admin']],
    ],
  ],
];
const sections = groups.flatMap(([, items]) => items);
const homeFor: Record<Role, string> = {
  seller: '/admin/billing',
  staff: '/admin/orders',
  admin: '/admin',
  super_admin: '/admin',
};
const roleNames: Record<Role, string> = {
  seller: 'Billing desk',
  staff: 'Delivery staff',
  admin: 'Admin',
  super_admin: 'Super admin',
};

export function AdminLayout() {
  const { user, role, manager } = useRole();
  const location = useLocation();
  const navigation = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navigation.current;
    const active = nav?.querySelector('[aria-current="page"]');
    if (nav && active && nav.scrollWidth > nav.clientWidth) {
      const link = active.getBoundingClientRect();
      nav.scrollLeft +=
        link.left - nav.getBoundingClientRect().left - (nav.clientWidth - link.width) / 2;
    }
  }, [location.pathname, role]);
  const [counts, setCounts] = useState<{ failedTallyJobs: number; openRequests: number }>();
  useEffect(() => {
    if (!manager) return;
    void request<{ failedTallyJobs: number; openRequests: number }>('/admin/dashboard').then(
      setCounts,
      () => {},
    );
  }, [manager, location.pathname]);

  if (!user || role === 'customer' || !role)
    return (
      <div className="container page">
        <Empty
          title="This area is for the Tiny Kars team"
          detail="Your collector account and orders live in your account."
        >
          <Link className="btn btn-primary" to="/account">
            Go to my account
          </Link>
        </Empty>
      </div>
    );
  const teamRole = role as Role;
  const section = location.pathname.split('/')[2] || '';
  const current = sections.find(([path]) => path === section);
  if (current && !current[3].includes(teamRole)) return <Navigate replace to={homeFor[teamRole]} />;

  return (
    <div className="container admin-layout">
      <aside className="admin-sidebar">
        <div className="admin-sidebar-title">
          <CircleDot size={23} />
          <div>
            <b>THE CONTROL ROOM</b>
            <small>
              {user.name} · {roleNames[teamRole]}
            </small>
          </div>
        </div>
        <nav ref={navigation} aria-label="Control room navigation">
          {groups.map(([group, items]) => {
            const mine = items.filter(([, , , roles]) => roles.includes(teamRole));
            if (!mine.length) return null;
            return (
              <div className="admin-nav-group" key={group || 'home'}>
                {group && <p className="admin-nav-heading">{group}</p>}
                {mine.map(([path, label, Icon]) => {
                  const count =
                    path === 'tally'
                      ? counts?.failedTallyJobs
                      : path === 'orders'
                        ? counts?.openRequests
                        : 0;
                  return (
                    <NavLink end={!path} key={path} to={`/admin${path ? `/${path}` : ''}`}>
                      <Icon size={18} />
                      {label}
                      {!!count && (
                        <span
                          className="admin-nav-count"
                          aria-label={
                            path === 'tally' ? `${count} failed` : `${count} open requests`
                          }
                        >
                          {count}
                        </span>
                      )}
                    </NavLink>
                  );
                })}
              </div>
            );
          })}
        </nav>
        {manager && (
          <div className="admin-sidebar-note">
            <span className="live-dot offline" />
            Tally: not connected yet
            <small>Needs the client’s TallyPrime details</small>
          </div>
        )}
        <Link className="text-link" to="/shop">
          ← Customer view <ArrowUpRight size={15} />
        </Link>
      </aside>
      <section className="admin-content">
        <Suspense
          fallback={<div className="skeleton skeleton-title" role="status" aria-label="Loading" />}
        >
          <Outlet />
        </Suspense>
      </section>
    </div>
  );
}
