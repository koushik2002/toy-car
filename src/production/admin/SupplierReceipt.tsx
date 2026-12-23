import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Modal } from '../ui';
import { PurchaseSheet, type SavedPurchase } from './PurchaseSheet';
import './purchases.css';

/** Sentence describing what a save did, shared by the Purchases page and this dialog. */
export function savedMessage(saved: SavedPurchase[]) {
  if (saved.every((s) => s.alreadyReceived))
    return 'This supplier invoice has already been received.';
  const units = saved.reduce((sum, s) => sum + (s.alreadyReceived ? 0 : (s.units ?? 0)), 0);
  const fresh = saved.filter((s) => !s.alreadyReceived);
  const skipped = saved.length - fresh.length;
  const base = units
    ? `${units} cars received. Their unique labels are ready to print.`
    : fresh.length === 1
      ? 'Purchase recorded in history.'
      : `${fresh.length} purchases recorded in history.`;
  return skipped ? `${base} ${skipped} already-received invoice skipped.` : base;
}

/** The purchase sheet in a dialog, for the Products page's "Receive PDF" button. */
export function SupplierReceipt({
  onClose,
  onDone,
  returnLabel = 'Back to products',
}: {
  onClose: () => void;
  onDone: () => void;
  returnLabel?: string;
}) {
  const [saved, setSaved] = useState<SavedPurchase[]>();
  const printable = saved?.filter((s) => s.receiptId && !s.recordOnly && !s.alreadyReceived);
  return (
    <Modal title="Add purchase" onClose={onClose} className="pg-modal">
      {saved ? (
        <>
          <p role="status">{savedMessage(saved)}</p>
          <div className="cr-editor-actions">
            {printable?.map((s, index) => (
              <Link
                key={s.receiptId}
                className={`btn ${index === 0 ? 'btn-primary' : ''}`}
                to={`/admin/labels?receipt=${s.receiptId}`}
                onClick={onClose}
              >
                {printable.length === 1 ? 'Print labels for this purchase' : `Print ${s.name}`}
              </Link>
            ))}
            <button type="button" className="btn" onClick={onClose}>
              {returnLabel}
            </button>
          </div>
        </>
      ) : (
        <PurchaseSheet
          onSaved={(result) => {
            setSaved(result);
            onDone();
          }}
        />
      )}
    </Modal>
  );
}
