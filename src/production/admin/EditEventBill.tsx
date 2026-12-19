import { useState, useRef, type FormEvent } from 'react';
import { money, mutate, request, type Invoice } from '../api';
import { newKey, rupeesToPaise, useRole } from './shared';
import { Modal } from '../ui';
type Piece = { serial: string; name: string; sku: string; price: number };
export function EditEventBill({
  invoice,
  onSaved,
  onClose,
}: {
  invoice: Invoice;
  onSaved: () => void;
  onClose: () => void;
}) {
  const { csrfToken, manager, superAdmin } = useRole();
  const [pieces, setPieces] = useState<Piece[]>(() =>
    invoice.items.flatMap((item) =>
      (item.serial_codes ?? []).map((serial) => ({
        serial,
        name: item.name,
        sku: item.sku,
        price: item.unit_price_paise,
      })),
    ),
  );
  const [name, setName] = useState(invoice.customer_name),
    [phone, setPhone] = useState(invoice.customer_phone);
  const [discount, setDiscount] = useState(String(invoice.discount_paise / 100));
  const [method, setMethod] = useState(invoice.payment_method);
  const [split, setSplit] = useState({
    cash: String((invoice.payment_breakdown?.cash ?? 0) / 100),
    upi: String((invoice.payment_breakdown?.upi ?? 0) / 100),
    card: String((invoice.payment_breakdown?.card ?? 0) / 100),
  });
  const [reason, setReason] = useState(''),
    [confirmed, setConfirmed] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [key] = useState(newKey);
  const scan = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const subtotal = pieces.reduce((sum, piece) => sum + piece.price, 0),
    disc = rupeesToPaise(discount);
  const total =
    subtotal -
    disc +
    Math.floor(((subtotal - disc) * invoice.settings_snapshot.defaultTaxBps) / 10000) +
    invoice.shipping_paise;
  const delta = total - invoice.total_paise;
  const breakdown = {
    cash: rupeesToPaise(split.cash),
    upi: rupeesToPaise(split.upi),
    card: rupeesToPaise(split.card),
  };
  const valid =
    pieces.length > 0 &&
    disc <= subtotal &&
    (method !== 'split' || Object.values(breakdown).reduce((sum, n) => sum + n, 0) === total);
  async function add() {
    const code = scan.current?.value.trim();
    if (!code || busy || running.current) return;
    if (pieces.some((p) => p.serial.toUpperCase() === code.toUpperCase())) {
      setError('This barcode is already on the bill.');
      return;
    }
    running.current = true;
    setBusy(true);
    setError('');
    try {
      const { items } = await request<{
        items: {
          scannedSerialCode?: string;
          scannedUnitState?: string;
          scannedEventId?: string;
          sku: string;
          name: string;
          pricePaise: number;
        }[];
      }>(`/billing/products?q=${encodeURIComponent(code)}`);
      const p = items.find((p) => p.scannedSerialCode?.toUpperCase() === code.toUpperCase());
      if (
        !p?.scannedSerialCode ||
        !(
          (p.scannedUnitState === 'reserved' && p.scannedEventId === invoice.event_id) ||
          (superAdmin && p.scannedUnitState === 'available')
        )
      )
        throw new Error('This car is not available at this event.');
      setPieces((old) => [
        ...old,
        { serial: p.scannedSerialCode!, name: p.name, sku: p.sku, price: p.pricePaise },
      ]);
      setConfirmed(false);
      if (scan.current) scan.current.value = '';
    } catch (error) {
      setError((error as Error).message);
    } finally {
      running.current = false;
      setBusy(false);
      scan.current?.focus();
    }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!valid || !confirmed || busy || running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      await mutate(
        `/billing/invoices/${invoice.id}/revisions`,
        {
          revisionId: key,
          expectedRevision: invoice.revision ?? 0,
          customerName: name.trim(),
          customerPhone: phone.trim(),
          serialCodes: pieces.map((p) => p.serial),
          paymentMethod: method,
          ...(method === 'split' ? { paymentBreakdown: breakdown } : {}),
          discountPaise: disc,
          expectedTotalPaise: total,
          settledDeltaPaise: delta,
          reason: reason.trim(),
        },
        csrfToken,
      );
      onSaved();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      title={`Edit event bill ${invoice.invoice_number}`}
      onClose={onClose}
      className="wide-modal"
    >
      <form onSubmit={save}>
        <label>
          Customer name
          <input required minLength={2} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Customer phone
          <input value={phone} onChange={(e) => setPhone(e.target.value)} />
        </label>
        <label>
          Scan another car
          <input
            ref={scan}
            placeholder="Scan barcode"
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void add();
              }
            }}
          />
        </label>
        <button type="button" className="btn" disabled={busy} onClick={() => void add()}>
          Add barcode
        </button>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Barcode</th>
                <th>SKU / product</th>
                <th>Price</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {pieces.map((piece) => (
                <tr key={piece.serial}>
                  <td>{piece.serial}</td>
                  <td>
                    {piece.name}
                    <small>{piece.sku}</small>
                  </td>
                  <td>{money(piece.price)}</td>
                  <td>
                    <button
                      className="btn btn-small"
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setPieces(pieces.filter((p) => p.serial !== piece.serial));
                        setConfirmed(false);
                      }}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <label>
          Discount (₹)
          <input
            type="number"
            min="0"
            step=".01"
            value={discount}
            disabled={!manager || busy}
            onChange={(e) => {
              setDiscount(e.target.value);
              setConfirmed(false);
            }}
          />
        </label>
        <label>
          Payment method
          <select
            value={method}
            onChange={(e) => {
              setMethod(e.target.value);
              setConfirmed(false);
            }}
          >
            <option value="cash">Cash</option>
            <option value="upi">UPI</option>
            <option value="card">Card</option>
            <option value="split">Split payment</option>
          </select>
        </label>
        {method === 'split' && (
          <div className="billing-field-grid">
            {(['cash', 'upi', 'card'] as const).map((m) => (
              <label key={m}>
                {m.toUpperCase()} (₹)
                <input
                  type="number"
                  min="0"
                  step=".01"
                  value={split[m]}
                  onChange={(e) => {
                    setSplit({ ...split, [m]: e.target.value });
                    setConfirmed(false);
                  }}
                />
              </label>
            ))}
          </div>
        )}
        <p>
          Previous total {money(invoice.total_paise)} · Revised total {money(total)}
        </p>
        <p>
          {delta > 0
            ? `Collect ${money(delta)}`
            : delta < 0
              ? `Refund ${money(-delta)}`
              : 'No amount difference'}
        </p>
        <label>
          Reason for editing
          <input
            required
            minLength={2}
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        <label className="check-row">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          I verified the revised items and payment, including any extra money collected or refunded.
        </label>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <button className="btn btn-primary" disabled={!valid || !confirmed || busy}>
          Save revised bill
        </button>
      </form>
    </Modal>
  );
}
