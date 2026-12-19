import { useState, type FormEvent } from 'react';
import { mutate } from '../api';
import { Modal } from '../ui';
import { newKey, useRole } from './shared';
import type { AdminProduct } from './Products';
export function CountStock({
  product,
  onClose,
  onSaved,
}: {
  product: AdminProduct;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { csrfToken } = useRole(),
    [count, setCount] = useState(product.available),
    [codes, setCodes] = useState(''),
    [reason, setReason] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [key] = useState(newKey);
  const missing = codes.split(/[,\n\s]+/).filter(Boolean),
    difference = product.available - count;
  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await mutate(
        `/admin/products/${product.id}/count`,
        {
          expected: product.available,
          counted: count,
          missingSerials: missing,
          reason,
          entryId: key,
        },
        csrfToken,
      );
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={'Count stock · ' + product.name} onClose={onClose}>
      <form className="billing-form" onSubmit={save}>
        <p>
          Expected shop stock <strong>{product.available}</strong>
        </p>
        <label>
          Physical count
          <input
            type="number"
            min="0"
            required
            value={count}
            onChange={(e) => setCount(Number(e.target.value))}
          />
        </label>
        {difference > 0 ? (
          <>
            <p>{difference} pieces to check. Enter the exact missing barcodes.</p>
            <label>
              Missing barcodes, one per line
              <textarea value={codes} onChange={(e) => setCodes(e.target.value)} required />
            </label>
            <label>
              Reason
              <input
                value={reason}
                required
                minLength={3}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
          </>
        ) : difference < 0 ? (
          <p>
            Check found stock in Individual pieces or receive verified new pieces through Purchases.
          </p>
        ) : (
          <p>Stock count matches.</p>
        )}
        {error && <p role="alert">{error}</p>}
        <button
          className="btn btn-primary"
          disabled={
            busy ||
            difference <= 0 ||
            missing.length !== difference ||
            new Set(missing).size !== missing.length ||
            !product.serialTracking
          }
        >
          Mark the selected pieces missing
        </button>
      </form>
    </Modal>
  );
}
