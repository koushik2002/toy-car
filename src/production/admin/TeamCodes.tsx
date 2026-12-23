import { useState, type FormEvent } from 'react';
import { Columns3, Download, Plus, Search, ShieldCheck } from 'lucide-react';
import { send } from '../api';
import { Empty, ErrorPanel, useUI } from '../ui';
import { useResource } from '../useResource';
import { useRole } from './shared';
import { ColumnsToggle, downloadCsv, useHiddenColumns } from './AuditSheetKit';
import './team.css';

type Code = { brand: string; series: string; prefix: string };
const columns = [
  { id: 'prefix', label: 'Prefix' },
  { id: 'brand', label: 'Brand' },
  { id: 'series', label: 'Series' },
];

/**
 * The permanent six-digit number of every brand and series. A prefix is printed in product codes
 * and serials, so it is never edited or deleted; new rows only register a brand and series.
 */
export function CodesSheet() {
  const ui = useUI();
  const { superAdmin, csrfToken } = useRole();
  const codes = useResource<{ items: Code[] }>('/admin/series-codes');
  const [q, setQ] = useState('');
  const [panel, setPanel] = useState(false);
  const [adding, setAdding] = useState(false);
  const [brand, setBrand] = useState('');
  const [series, setSeries] = useState('');
  const [busy, setBusy] = useState(false);
  const cols = useHiddenColumns('tinykars.team-codes-hidden-columns');
  const needle = q.trim().toLowerCase();
  const items = (codes.data?.items ?? []).filter(
    (c) => !needle || `${c.prefix} ${c.brand} ${c.series}`.toLowerCase().includes(needle),
  );
  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy || !brand.trim() || !series.trim()) return;
    setBusy(true);
    try {
      const made = await send<{ prefix: string; created: boolean }>(
        'POST',
        '/admin/series-codes',
        { brand: brand.trim(), series: series.trim() },
        csrfToken,
      );
      ui.toast(
        made.created
          ? `Prefix ${made.prefix} created for ${brand.trim()} / ${series.trim()}.`
          : `${brand.trim()} / ${series.trim()} already has prefix ${made.prefix}.`,
      );
      setBrand('');
      setSeries('');
      setAdding(false);
      codes.reload();
    } catch (error) {
      ui.toast((error as Error).message, true);
    }
    setBusy(false);
  }
  function exportCsv() {
    const picked = columns.filter((c) => cols.isShown(c.id));
    downloadCsv('tiny-kars-series-codes.csv', [
      picked.map((c) => c.label),
      ...items.map((c) => picked.map((p) => c[p.id as keyof Code])),
    ]);
  }
  return (
    <section className="panel table-panel psheet" aria-label="Series code prefixes sheet">
      <h2 className="team-title">
        <ShieldCheck size={18} /> SERIES CODE PREFIXES
      </h2>
      <p className="muted team-lede">
        Every brand and series gets one permanent six-digit number. Product codes (…-P) and
        numbered-car serials (…-U) start with it, so a prefix can never be edited or deleted.
      </p>
      <div className="kit-bar">
        <div className="kit-filters">
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Search series codes"
              placeholder="Prefix, brand or series"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
        </div>
        <div className="psheet-actions">
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={panel}
            onClick={() => setPanel(!panel)}
          >
            <Columns3 size={15} /> Columns
          </button>
          <button
            type="button"
            className="btn btn-small"
            onClick={exportCsv}
            disabled={!items.length}
          >
            <Download size={15} /> CSV
          </button>
        </div>
      </div>
      {panel && (
        <ColumnsToggle
          columns={columns}
          isShown={cols.isShown}
          onToggle={cols.toggle}
          onClose={() => setPanel(false)}
        />
      )}
      {codes.error ? (
        <ErrorPanel error={codes.error} retry={codes.reload} />
      ) : (
        <div className="table-wrap product-sheet csheet kit-sheet kit-tall">
          <table>
            <thead>
              <tr>{columns.map((c) => cols.isShown(c.id) && <th key={c.id}>{c.label}</th>)}</tr>
            </thead>
            <tbody>
              {items.map((entry) => (
                <tr key={`${entry.brand}:${entry.series}`}>
                  {cols.isShown('prefix') && (
                    <td>
                      <b className="coupon-code">{entry.prefix}</b>
                    </td>
                  )}
                  {cols.isShown('brand') && <td>{entry.brand}</td>}
                  {cols.isShown('series') && <td>{entry.series}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {codes.data && !items.length && (
        <Empty
          title={needle ? 'No prefixes match' : 'No prefixes yet'}
          detail={needle ? undefined : 'They appear when the first product is created.'}
        />
      )}
      {superAdmin &&
        (adding ? (
          <form className="team-add-inline" onSubmit={(e) => void create(e)}>
            <input
              aria-label="New prefix brand"
              placeholder="Brand, e.g. Hot Wheels"
              value={brand}
              maxLength={100}
              onChange={(e) => setBrand(e.target.value)}
            />
            <input
              aria-label="New prefix series"
              placeholder="Series, e.g. Mainline 2026"
              value={series}
              maxLength={100}
              onChange={(e) => setSeries(e.target.value)}
            />
            <button
              className="btn btn-primary btn-small"
              disabled={busy || !brand.trim() || !series.trim()}
            >
              {busy ? 'Creating…' : 'Create prefix'}
            </button>
            <button type="button" className="btn btn-small" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <div className="psheet-foot">
            <button type="button" className="btn btn-small" onClick={() => setAdding(true)}>
              <Plus size={15} /> Add row
            </button>
            <span className="muted">
              Registers a brand and series and gives it its permanent prefix. Only the brand and
              series are needed.
            </span>
          </div>
        ))}
    </section>
  );
}
