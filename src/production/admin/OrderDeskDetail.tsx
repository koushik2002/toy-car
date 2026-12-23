import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  MapPin,
  MessageCircle,
  MessageSquareWarning,
  Package,
  Phone,
  ReceiptText,
  RotateCcw,
  Truck,
  X,
} from 'lucide-react';
import {
  dateTime,
  money,
  mutate,
  request,
  statusLabel,
  type OrderDetail,
  type OrderRequest,
} from '../api';
import { Badge, ErrorPanel, Modal, PageLoading, Photo, useUI } from '../ui';
import { newKey, useRole } from './shared';
import {
  advanceMessage,
  advanceOrder,
  paymentLabel,
  phoneDigits,
  type AdvanceStatus,
} from './orderDesk';
import './orders.css';

const couriers = ['Blue Dart', 'Delhivery', 'DTDC', 'India Post', 'Ekart', 'Hand delivery'];

const stageNames: Record<string, string> = {
  placed: 'Placed',
  paid: 'Payment confirmed',
  processing: 'Packing',
  shipped: 'Shipped',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
};
const stages = ['placed', 'paid', 'processing', 'shipped', 'out_for_delivery', 'delivered'];
const terminalStatuses = ['cancelled', 'refund_pending', 'refunded'];

export function OrderDeskDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const ui = useUI();
  const { csrfToken, staff, manager } = useRole();
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [courier, setCourier] = useState('');
  const [tracking, setTracking] = useState('');
  const [recipient, setRecipient] = useState('');
  const [note, setNote] = useState('');
  const [decisionNote, setDecisionNote] = useState('');
  const [confirming, setConfirming] = useState<OrderRequest | null>(null);
  const [packingCode, setPackingCode] = useState('');
  const [scannedPacking, setScannedPacking] = useState<string[]>([]);
  const [packingMessage, setPackingMessage] = useState('');

  const load = useCallback(async () => {
    try {
      setOrder((await request<{ order: OrderDetail }>(`/admin/orders/${id}`)).order);
      setError(null);
    } catch (reason) {
      setError(reason as Error);
    }
  }, [id]);
  useEffect(() => {
    void load();
    setScannedPacking([]);
    setPackingCode('');
    setPackingMessage('');
  }, [load]);

  if (error) return <ErrorPanel error={error} retry={() => void load()} />;
  if (!order) return <PageLoading label="Loading order…" />;
  const current = order;
  const packingSerials = current.packingSerials || [];
  const packed = packingSerials.filter((serial) => scannedPacking.includes(serial)).length;

  function scanPackingCode() {
    const serial = packingSerials.find(
      (value) => value.toUpperCase() === packingCode.trim().toUpperCase(),
    );
    setPackingCode('');
    if (!serial) setPackingMessage('This car is not assigned to this order.');
    else if (scannedPacking.includes(serial))
      setPackingMessage('This car has already been scanned.');
    else {
      setScannedPacking([...scannedPacking, serial]);
      setPackingMessage('Car verified.');
    }
  }

  async function advance(event: FormEvent, status: AdvanceStatus) {
    event.preventDefault();
    setBusy(true);
    const ok = await ui.run(async () => {
      const updated = await advanceOrder(current.id, status, csrfToken, {
        ...(status === 'shipped'
          ? {
              courier: courier.trim(),
              trackingNumber: tracking.trim(),
              packingSerials: scannedPacking,
            }
          : {}),
        ...(status === 'delivered' ? { recipient: recipient.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setOrder({ ...updated, packingSerials });
    }, advanceMessage[status]);
    if (ok) setNote('');
    setBusy(false);
  }

  async function resolve(item: OrderRequest, decision: 'approved' | 'rejected') {
    setBusy(true);
    const ok = await ui.run(
      async () => {
        const result = await mutate<{ order: OrderDetail }>(
          `/admin/order-requests/${item.id}/resolve`,
          { decision, ...(decisionNote.trim() ? { note: decisionNote.trim() } : {}) },
          csrfToken,
        );
        setOrder({ ...result.order, packingSerials });
      },
      decision === 'approved' ? 'Request approved.' : 'Request declined.',
    );
    setBusy(false);
    setConfirming(null);
    if (ok) setDecisionNote('');
    if (ok && decision === 'approved')
      ui.toast(
        item.kind === 'cancel'
          ? 'Cancellation approved and the recorded refund preference was applied.'
          : 'Return approved and the recorded refund preference was applied.',
      );
  }

  async function issueInvoice() {
    setBusy(true);
    await ui.run(async () => {
      const result = await mutate<{ invoice: { id: string } }>(
        '/billing/invoices',
        { channel: 'online', orderId: current.id, idempotencyKey: newKey() },
        csrfToken,
      );
      navigate(`/admin/billing/invoices/${result.invoice.id}`);
    }, 'Invoice issued.');
    setBusy(false);
  }

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      ui.toast(`${what} copied.`);
    } catch {
      ui.toast(`Could not copy the ${what.toLowerCase()}.`, true);
    }
  }

  const terminal = terminalStatuses.includes(current.status);
  const openRequest = current.requests.find((item) => item.status === 'open');
  // Packing and shipping wait for an open request; the server also holds the delivery run for
  // an open cancellation.
  const onHold = !!openRequest && ['paid', 'processing', 'shipped'].includes(current.status);
  const address = current.address;
  const addressLines = [
    address.recipientName,
    [address.line1, address.line2].filter(Boolean).join(', '),
    [address.city, address.state].filter(Boolean).join(', ') +
      (address.postalCode ? ` ${address.postalCode}` : ''),
  ].filter((line) => line && line.trim());
  const phone = phoneDigits(address.phone);
  const mapQuery = encodeURIComponent(addressLines.slice(1).join(', '));
  const payment = paymentLabel(current);

  const eventFor = (stage: string) =>
    [...current.timeline].reverse().find((event) => event.status === stage);
  const stageTime = (stage: string) => {
    if (stage === 'placed') return current.createdAt;
    if (stage === 'paid') return eventFor('paid')?.at || current.paidAt;
    if (stage === 'delivered') return eventFor('delivered')?.at || current.deliveredAt;
    return eventFor(stage)?.at || null;
  };
  const currentStage = current.status === 'pending_payment' ? 'placed' : current.status;
  const history = current.timeline.filter(
    (event) => !stages.includes(event.status) && event.status !== 'pending_payment',
  );

  function nextStep(): ReactNode {
    if (onHold)
      return (
        <p className="od-hold">
          <MessageSquareWarning size={15} />
          {manager
            ? 'Answer the customer’s request above before moving this order on.'
            : 'The customer asked to change this order. An admin will review it first.'}
        </p>
      );
    switch (current.status) {
      case 'pending_payment':
        return <p className="muted">Waiting for the customer to complete payment.</p>;
      case 'paid':
        return manager ? (
          <form onSubmit={(event) => void advance(event, 'processing')}>
            <p className="muted">Payment is confirmed. Start packing when ready.</p>
            <button className="btn btn-primary full" disabled={busy}>
              Start packing <ArrowRight size={16} />
            </button>
          </form>
        ) : (
          <p className="muted">Waiting to be packed. You can take it out once it is shipped.</p>
        );
      case 'processing':
        return manager ? (
          <form onSubmit={(event) => void advance(event, 'shipped')}>
            {!!packingSerials.length && (
              <div className="od-scan">
                <label>
                  Scan a car for this order
                  <input
                    value={packingCode}
                    autoComplete="off"
                    maxLength={80}
                    onChange={(event) => setPackingCode(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        scanPackingCode();
                      }
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={scanPackingCode}
                  disabled={!packingCode.trim()}
                >
                  Verify car
                </button>
                <p
                  role="status"
                  className={packed === packingSerials.length ? 'od-scan-done' : undefined}
                >
                  {packed} of {packingSerials.length} verified. {packingMessage}
                </p>
              </div>
            )}
            <label>
              Courier
              <input
                required
                list="od-couriers"
                maxLength={100}
                placeholder="e.g. Blue Dart, India Post, hand delivery"
                value={courier}
                onChange={(event) => setCourier(event.target.value)}
              />
              <datalist id="od-couriers">
                {couriers.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </label>
            <label>
              Tracking number
              <input
                required
                maxLength={100}
                autoComplete="off"
                value={tracking}
                onChange={(event) => setTracking(event.target.value)}
              />
            </label>
            <button
              className="btn btn-primary full"
              disabled={busy || packed !== packingSerials.length}
            >
              Mark shipped <ArrowRight size={16} />
            </button>
          </form>
        ) : (
          <p className="muted">Being packed. You can take it out once it is shipped.</p>
        );
      case 'shipped':
        return (
          <form onSubmit={(event) => void advance(event, 'out_for_delivery')}>
            <p className="muted">Take the parcel on the final delivery run.</p>
            <button className="btn btn-primary full" disabled={busy}>
              Mark out for delivery <ArrowRight size={16} />
            </button>
          </form>
        );
      case 'out_for_delivery':
        return (
          <form onSubmit={(event) => void advance(event, 'delivered')}>
            <label>
              Received by
              <input
                required
                maxLength={120}
                placeholder="Name of the person who took the parcel"
                value={recipient}
                onChange={(event) => setRecipient(event.target.value)}
              />
            </label>
            <label>
              Delivery note (optional)
              <input
                maxLength={500}
                placeholder="e.g. Left with security, photo taken"
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <button className="btn btn-primary full" disabled={busy}>
              Confirm delivered <Check size={16} />
            </button>
          </form>
        );
      case 'delivered':
        return (
          <p className="od-done">
            <Check size={16} /> Delivered
            {current.deliveredAt ? ` ${dateTime(current.deliveredAt)} IST` : ''}
            {current.deliveryRecipient ? ` · Received by ${current.deliveryRecipient}` : ''}
          </p>
        );
      default:
        return <p className="muted">This order is closed ({statusLabel(current.status)}).</p>;
    }
  }

  return (
    <div className="od-detail">
      <Link className="text-link od-back" to="/admin/orders">
        <ArrowLeft size={15} /> All orders
      </Link>
      <header className="od-detail-head">
        <div className="od-detail-title">
          <h1>{current.orderNumber}</h1>
          <Badge status={current.status} />
          {openRequest && (
            <span className="od-flag">
              <MessageSquareWarning size={12} />
              {openRequest.kind === 'cancel' ? 'Cancel request' : 'Return request'}
            </span>
          )}
        </div>
        <p className="muted">
          Placed {dateTime(current.createdAt)} IST · {current.customerName || 'Guest'}
          {current.customerEmail ? ` · ${current.customerEmail}` : ''}
        </p>
      </header>

      <div className="od-grid">
        <aside className="od-side">
          <section className="panel od-card od-next" aria-labelledby="od-next-title">
            <h2 id="od-next-title">Next step</h2>
            {openRequest && (
              <div className="od-request">
                <b>
                  <MessageSquareWarning size={15} />{' '}
                  {openRequest.kind === 'cancel'
                    ? 'Customer asked to cancel'
                    : 'Customer asked to return'}
                </b>
                <q>{openRequest.reason}</q>
                <small>
                  Refund to{' '}
                  {openRequest.refundPreference === 'store_credit'
                    ? 'Tiny Kars store credit'
                    : 'the original payment method'}{' '}
                  · asked {dateTime(openRequest.createdAt)} IST
                </small>
                {manager ? (
                  <>
                    <label>
                      Reply to the customer (optional)
                      <input
                        maxLength={1000}
                        value={decisionNote}
                        onChange={(event) => setDecisionNote(event.target.value)}
                      />
                    </label>
                    <div className="od-request-actions">
                      <button
                        className="btn btn-small"
                        disabled={busy}
                        onClick={() => setConfirming(openRequest)}
                      >
                        <Check size={15} /> Approve
                      </button>
                      <button
                        className="btn btn-small"
                        disabled={busy}
                        onClick={() => void resolve(openRequest, 'rejected')}
                      >
                        <X size={15} /> Decline
                      </button>
                    </div>
                  </>
                ) : (
                  <small>An admin will review this request.</small>
                )}
              </div>
            )}
            {nextStep()}
            {manager && (
              <div className="od-more-actions">
                {current.invoice ? (
                  <Link
                    className="btn btn-small"
                    to={`/admin/billing/invoices/${current.invoice.id}`}
                  >
                    <ReceiptText size={15} /> Invoice {current.invoice.invoiceNumber}
                  </Link>
                ) : (
                  [
                    'paid',
                    'processing',
                    'shipped',
                    'out_for_delivery',
                    'delivered',
                    'refunded',
                  ].includes(current.status) && (
                    <button
                      className="btn btn-small"
                      disabled={busy}
                      onClick={() => void issueInvoice()}
                    >
                      <ReceiptText size={15} /> Issue invoice
                    </button>
                  )
                )}
                {current.status !== 'pending_payment' && current.status !== 'refunded' && (
                  <Link className="od-danger-link" to={`/admin/finance?order=${current.id}`}>
                    <RotateCcw size={14} /> Refund this order…
                  </Link>
                )}
              </div>
            )}
          </section>

          <section className="panel od-card" aria-labelledby="od-delivery-title">
            <h2 id="od-delivery-title">
              <MapPin size={17} /> Deliver to
            </h2>
            {addressLines.length ? (
              <address className="od-address">
                {addressLines.map((line, index) =>
                  index === 0 ? <b key={line}>{line}</b> : <span key={line}>{line}</span>,
                )}
                {address.phone && <span>{address.phone}</span>}
              </address>
            ) : (
              <p className="muted">No delivery address on this order.</p>
            )}
            {!!addressLines.length && (
              <div className="od-contact">
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() =>
                    void copy(addressLines.concat(address.phone || []).join('\n'), 'Address')
                  }
                >
                  <Copy size={14} /> Copy
                </button>
                {phone && (
                  <a className="btn btn-small" href={`tel:+${phone}`}>
                    <Phone size={14} /> Call
                  </a>
                )}
                {phone && (
                  <a
                    className="btn btn-small"
                    href={`https://wa.me/${phone}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <MessageCircle size={14} /> WhatsApp
                  </a>
                )}
                {mapQuery && (
                  <a
                    className="btn btn-small"
                    href={`https://www.google.com/maps/search/?api=1&query=${mapQuery}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <MapPin size={14} /> Map
                  </a>
                )}
              </div>
            )}
            {(current.courier || current.trackingNumber) && (
              <dl className="od-facts">
                <dt>Courier</dt>
                <dd>{current.courier || '—'}</dd>
                {current.trackingNumber && (
                  <>
                    <dt>Tracking</dt>
                    <dd>
                      <code>{current.trackingNumber}</code>
                      <button
                        type="button"
                        className="od-icon"
                        aria-label="Copy tracking number"
                        onClick={() => void copy(current.trackingNumber, 'Tracking number')}
                      >
                        <Copy size={13} />
                      </button>
                    </dd>
                  </>
                )}
              </dl>
            )}
            {current.deliveryRecipient && (
              <p className="od-received">Received by {current.deliveryRecipient}</p>
            )}
          </section>

          <section className="panel od-card" aria-labelledby="od-timeline-title">
            <h2 id="od-timeline-title">
              <Truck size={17} /> Progress
            </h2>
            <ol className="od-timeline">
              {stages.map((stage) => {
                const at = stageTime(stage);
                const event = eventFor(stage);
                return (
                  <li
                    key={stage}
                    className={`${at ? 'done' : ''}${currentStage === stage ? ' current' : ''}`}
                  >
                    <span className="od-dot" aria-hidden="true">
                      {at && <Check size={11} />}
                    </span>
                    <div>
                      <b>{stageNames[stage]}</b>
                      <small>{at ? `${dateTime(at)} IST` : terminal ? '—' : 'Not yet'}</small>
                      {event?.note && <small className="od-note">{event.note}</small>}
                    </div>
                  </li>
                );
              })}
              {terminal && (
                <li className="done current od-terminal">
                  <span className="od-dot" aria-hidden="true">
                    <X size={11} />
                  </span>
                  <div>
                    <b>{statusLabel(current.status)}</b>
                    {eventFor(current.status) && (
                      <small>{dateTime(eventFor(current.status)!.at)} IST</small>
                    )}
                  </div>
                </li>
              )}
            </ol>
          </section>
        </aside>

        <section className="od-main">
          <div className="panel od-card">
            <h2>
              <Package size={17} /> Items (
              {current.items.reduce((sum, item) => sum + item.quantity, 0)})
            </h2>
            <ul className="od-items">
              {current.items.map((item) => (
                <li key={item.sku}>
                  <Photo url={item.image} alt={item.name} />
                  <div className="od-item-name">
                    <b>{item.name}</b>
                    <small>{[item.brand, item.scale, item.sku].filter(Boolean).join(' · ')}</small>
                  </div>
                  <span className="od-item-qty">× {item.quantity}</span>
                  <span className="od-item-unit">{money(item.unitPricePaise)}</span>
                  <b className="od-item-total">{money(item.lineTotalPaise)}</b>
                </li>
              ))}
            </ul>
            {!staff && (
              <dl className="od-totals">
                <dt>Subtotal</dt>
                <dd>{money(current.subtotalPaise)}</dd>
                {current.voucherDiscountPaise > 0 && (
                  <>
                    <dt>Voucher</dt>
                    <dd className="od-saving">−{money(current.voucherDiscountPaise)}</dd>
                  </>
                )}
                {current.walletAppliedPaise > 0 && (
                  <>
                    <dt>Store credit</dt>
                    <dd className="od-saving">−{money(current.walletAppliedPaise)}</dd>
                  </>
                )}
                {current.loyaltyAppliedPaise > 0 && (
                  <>
                    <dt>Loyalty points</dt>
                    <dd className="od-saving">−{money(current.loyaltyAppliedPaise)}</dd>
                  </>
                )}
                <dt>Shipping</dt>
                <dd>{current.shippingPaise ? money(current.shippingPaise) : 'Free'}</dd>
                {current.taxPaise > 0 && (
                  <>
                    <dt>Tax</dt>
                    <dd>{money(current.taxPaise)}</dd>
                  </>
                )}
                <dt className="od-grand">Total</dt>
                <dd className="od-grand">{money(current.totalPaise)}</dd>
              </dl>
            )}
            <p className="od-payment">
              <span>Payment</span>
              <span className={`od-pay od-tone-${payment.tone}`}>{payment.text}</span>
              {current.paidAt && (
                <small className="muted">{dateTime(current.paidAt)} IST · online</small>
              )}
            </p>
          </div>

          <div className="panel od-card">
            <h2>
              <MessageSquareWarning size={17} /> Customer requests &amp; history
            </h2>
            {!current.requests.length && !history.length ? (
              <p className="muted">No cancellation or return requests on this order.</p>
            ) : (
              <ul className="od-history">
                {current.requests.map((item) => (
                  <li key={item.id}>
                    <div className="od-history-top">
                      <b>{item.kind === 'cancel' ? 'Cancellation request' : 'Return request'}</b>
                      <Badge
                        status={item.status}
                        label={
                          item.status === 'open'
                            ? 'Open'
                            : item.status === 'approved'
                              ? 'Approved'
                              : 'Declined'
                        }
                      />
                    </div>
                    <q>{item.reason}</q>
                    <small className="muted">
                      Asked {dateTime(item.createdAt)} IST · refund to{' '}
                      {item.refundPreference === 'store_credit'
                        ? 'store credit'
                        : 'original payment'}
                      {item.resolvedAt ? ` · answered ${dateTime(item.resolvedAt)} IST` : ''}
                    </small>
                    {item.resolutionNote && <small>Reply: {item.resolutionNote}</small>}
                  </li>
                ))}
                {history.map((event, index) => (
                  <li key={`${event.at}-${index}`} className="od-history-event">
                    <div className="od-history-top">
                      <b>{statusLabel(event.status)}</b>
                      <small className="muted">{dateTime(event.at)} IST</small>
                    </div>
                    {event.note && <small>{event.note}</small>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>

      {confirming && (
        <Modal
          title={confirming.kind === 'cancel' ? 'Approve cancellation?' : 'Approve return?'}
          onClose={() => setConfirming(null)}
          className="od-confirm"
        >
          <p>
            {current.orderNumber} will be {confirming.kind === 'cancel' ? 'cancelled' : 'returned'}{' '}
            and {money(current.totalPaise)} refunded to{' '}
            {confirming.refundPreference === 'store_credit'
              ? 'the customer’s Tiny Kars store credit straight away'
              : 'the original payment method (marked refund in progress)'}
            . This cannot be undone here.
          </p>
          <div className="od-confirm-actions">
            <button className="btn btn-small" onClick={() => setConfirming(null)}>
              Keep the order
            </button>
            <button
              className="btn btn-small od-danger"
              disabled={busy}
              onClick={() => void resolve(confirming, 'approved')}
            >
              <Check size={15} /> Approve and refund
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
