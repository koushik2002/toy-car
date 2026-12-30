import { FileDown, Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useUI } from '../ui';

export function StockActions({
  disabled,
  exportPdf,
}: {
  disabled: boolean;
  exportPdf: () => Promise<void>;
}) {
  const ui = useUI();
  return (
    <div className="stock-actions">
      <button className="btn btn-small" disabled={disabled} onClick={() => void ui.run(exportPdf)}>
        <FileDown size={15} /> Export PDF
      </button>
      <Link className="btn btn-primary btn-small" to="/admin/purchases/new">
        <Plus size={15} /> Add stock
      </Link>
    </div>
  );
}
