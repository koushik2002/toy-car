import { useState } from 'react';
import { Link } from 'react-router-dom';
import { money } from '../api';
import { Empty, ErrorPanel } from '../ui';
import { useResource } from '../useResource';
import { PageHeading } from './shared';
import { SupplierReceipt } from './SupplierReceipt';

type Purchase = {
  id: string;
  supplier: string | null;
  invoice_reference: string | null;
  purchase_date: string;
  record_only: boolean;
  items: {
    id: string;
    sku: string;
    name: string;
    quantity: number;
    purchase_price_paise: number | null;
    sticker_price_paise: number;
    selling_price_paise: number;
  }[];
};
export function PurchasesPage() {
  const list = useResource<{ items: Purchase[] }>('/admin/supplier-receipts');
  const [add, setAdd] = useState(false);
  const [query, setQuery] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const purchases = (list.data?.items ?? []).filter(
    (p) =>
      (!from || p.purchase_date >= from) &&
      (!to || p.purchase_date <= to) &&
      [p.supplier, p.invoice_reference, ...p.items.map((i) => i.name + ' ' + i.sku)]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <PageHeading title="Purchases">
        <button className="btn btn-primary" onClick={() => setAdd(true)}>
          Add purchase
        </button>
      </PageHeading>
      <div className="panel">
        <div className="admin-toolbar">
          <input
            aria-label="Search purchases"
            placeholder="Vendor, invoice or product"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <label>
            From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            To <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
        </div>
        {list.error ? (
          <ErrorPanel error={list.error} retry={list.reload} />
        ) : list.loading ? (
          <p role="status">Loading purchases…</p>
        ) : !purchases.length ? (
          <Empty
            title="No matching purchases"
            detail="Add a purchase manually or import a supplier invoice."
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Vendor / invoice</th>
                  <th>Product</th>
                  <th>Qty</th>
                  <th>Cost each</th>
                  <th>Sticker</th>
                  <th>Selling</th>
                  <th>Cost total</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {purchases.flatMap((p) =>
                  p.items.length
                    ? p.items.map((i) => (
                        <tr key={i.id}>
                          <td>{p.purchase_date}</td>
                          <td>
                            {p.supplier || 'Unknown'}
                            <small>{p.invoice_reference}</small>
                          </td>
                          <td>
                            {i.name}
                            <small>{i.sku}</small>
                          </td>
                          <td>{i.quantity}</td>
                          <td>
                            {i.purchase_price_paise === null
                              ? 'Unknown'
                              : money(i.purchase_price_paise)}
                          </td>
                          <td>{money(i.sticker_price_paise)}</td>
                          <td>{money(i.selling_price_paise)}</td>
                          <td>
                            {i.purchase_price_paise === null
                              ? 'Unknown'
                              : money(i.quantity * i.purchase_price_paise)}
                          </td>
                          <td>
                            {p.record_only ? (
                              'Recorded'
                            ) : (
                              <Link className="text-link" to={`/admin/labels?receipt=${p.id}`}>
                                Print received labels
                              </Link>
                            )}
                          </td>
                        </tr>
                      ))
                    : [
                        <tr key={p.id}>
                          <td>{p.purchase_date}</td>
                          <td>
                            {p.supplier || 'Unknown'}
                            <small>{p.invoice_reference}</small>
                          </td>
                          <td colSpan={7}>Earlier receipt · item costs unavailable</td>
                        </tr>,
                      ],
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {add && (
        <SupplierReceipt
          onClose={() => setAdd(false)}
          onDone={list.reload}
          returnLabel="Back to purchases"
        />
      )}
    </>
  );
}
