import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { request } from '../api';
import { useUI } from '../ui';
import { PageHeading } from './shared';
import { PurchaseSheet, type SavedPurchase } from './PurchaseSheet';
import { PurchaseHistory, type Purchase } from './PurchaseHistory';
import { savedMessage } from './SupplierReceipt';
import './purchases.css';

export function PurchasesPage() {
  const { toast } = useUI();
  const [items, setItems] = useState<Purchase[]>();
  const [error, setError] = useState<Error>();
  const [lastSaved, setLastSaved] = useState<SavedPurchase[]>();
  // Reloads keep the current history on screen so saving never flashes a loading state.
  const load = useCallback(
    () =>
      request<{ items: Purchase[] }>('/admin/supplier-receipts').then(
        (result) => {
          setItems(result.items);
          setError(undefined);
        },
        (failure: Error) => setError(failure),
      ),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const printable = lastSaved?.filter((s) => s.receiptId && !s.recordOnly && !s.alreadyReceived);

  return (
    <>
      <PageHeading title="Purchases" />
      <PurchaseSheet
        onSaved={(saved) => {
          setLastSaved(saved);
          toast(savedMessage(saved));
          void load();
        }}
      />
      {lastSaved && (
        <div className="pg-saved" role="status">
          <span>{savedMessage(lastSaved)}</span>
          {printable?.map((s) => (
            <Link
              key={s.receiptId}
              className="text-link"
              to={`/admin/labels?receipt=${s.receiptId}`}
            >
              Print labels{printable.length > 1 ? ` · ${s.name}` : ''}
            </Link>
          ))}
          <button
            type="button"
            className="pg-iconbtn"
            aria-label="Dismiss"
            onClick={() => setLastSaved(undefined)}
          >
            ×
          </button>
        </div>
      )}
      <PurchaseHistory
        items={items}
        error={error}
        reload={load}
        onChange={(change) => setItems((old) => old?.map(change))}
      />
    </>
  );
}
