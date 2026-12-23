import { mutate, type OrderDetail, type OrderStatus, type OrderSummary } from '../api';
import { newKey } from './shared';

/** Filter chips on the order desk. Each maps onto one or more real order statuses. */
export type OrderFilter =
  'all' | 'unpaid' | 'to_pack' | 'packing' | 'in_transit' | 'delivered' | 'requests' | 'closed';

export const hasOpenRequest = (order: Pick<OrderSummary, 'latestRequest'>) =>
  order.latestRequest?.status === 'open';

export const orderFilters: {
  key: OrderFilter;
  label: string;
  match: (order: OrderSummary) => boolean;
  empty: string;
}[] = [
  { key: 'all', label: 'All', match: () => true, empty: 'No online orders yet.' },
  {
    key: 'to_pack',
    label: 'To pack',
    match: (order) => order.status === 'paid',
    empty: 'Nothing waiting to be packed. New paid orders show up here.',
  },
  {
    key: 'packing',
    label: 'Packing',
    match: (order) => order.status === 'processing',
    empty: 'No orders are being packed right now.',
  },
  {
    key: 'in_transit',
    label: 'Shipped / out for delivery',
    match: (order) => order.status === 'shipped' || order.status === 'out_for_delivery',
    empty: 'No parcels on the road. Shipped orders show up here for delivery.',
  },
  {
    key: 'delivered',
    label: 'Delivered',
    match: (order) => order.status === 'delivered',
    empty: 'No delivered orders yet.',
  },
  {
    key: 'requests',
    label: 'Requests & returns',
    match: hasOpenRequest,
    empty: 'No open cancellation or return requests. All caught up.',
  },
  {
    key: 'closed',
    label: 'Cancelled & refunds',
    match: (order) => ['cancelled', 'refund_pending', 'refunded'].includes(order.status),
    empty: 'No cancelled or refunded orders.',
  },
  {
    key: 'unpaid',
    label: 'Awaiting payment',
    match: (order) => order.status === 'pending_payment',
    empty: 'No checkouts are waiting for payment.',
  },
];

const statusToFilter: Partial<Record<OrderStatus, OrderFilter>> = {
  pending_payment: 'unpaid',
  paid: 'to_pack',
  processing: 'packing',
  shipped: 'in_transit',
  out_for_delivery: 'in_transit',
  delivered: 'delivered',
  cancelled: 'closed',
  refund_pending: 'closed',
  refunded: 'closed',
};

/** Reads the filter from the URL; old links with a raw status (or ?request=open) still work. */
export function filterFromParams(params: URLSearchParams, fallback: OrderFilter): OrderFilter {
  if (params.get('request') === 'open') return 'requests';
  const value = params.get('status') || '';
  if (orderFilters.some((filter) => filter.key === value)) return value as OrderFilter;
  return statusToFilter[value as OrderStatus] || fallback;
}

/** Short, plain words for the payment column. */
export function paymentLabel(order: OrderSummary): { text: string; tone: string } {
  if (order.status === 'pending_payment') return { text: 'Awaiting', tone: 'warn' };
  if (order.status === 'refunded') return { text: 'Refunded', tone: 'bad' };
  if (order.status === 'refund_pending') return { text: 'Refund due', tone: 'warn' };
  if (order.status === 'cancelled') return { text: 'Cancelled', tone: 'muted' };
  return order.paidAt ? { text: 'Paid', tone: 'ok' } : { text: 'Unpaid', tone: 'warn' };
}

export type AdvanceStatus = 'processing' | 'shipped' | 'out_for_delivery' | 'delivered';

export async function advanceOrder(
  id: string,
  status: AdvanceStatus,
  csrfToken: string | null,
  extra: Record<string, unknown> = {},
) {
  const result = await mutate<{ order: OrderDetail }>(
    `/admin/orders/${id}/status`,
    { status, idempotencyKey: newKey(), ...extra },
    csrfToken,
  );
  return result.order;
}

export const advanceMessage: Record<AdvanceStatus, string> = {
  processing: 'Order moved to packing.',
  shipped: 'Marked shipped. The customer is emailed their tracking.',
  out_for_delivery: 'Marked out for delivery.',
  delivered: 'Delivery confirmed. The customer is emailed.',
};

/** Digits for tel: and WhatsApp links. Ten-digit Indian numbers get the +91 prefix. */
export function phoneDigits(phone: string | undefined) {
  const digits = (phone || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length === 10 ? `91${digits}` : digits;
}
