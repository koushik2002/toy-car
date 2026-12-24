import { Fragment, useEffect, useState } from 'react';
import { Columns3, Download, LockKeyhole, Printer, Search, UnlockKeyhole } from 'lucide-react';
import { apiBase, dateTime, mutate, request } from '../api';
import { Badge, Empty, useUI } from '../ui';
import { ColumnToggles, useColumnVisibility } from './SettingsColumns';
import { useRole } from './shared';
import { EditableBarcode } from './EditableBarcode';
import './products.css';
import './settings.css';

type Unit = {
  id: string;
  serialCode: string;
  state: string;
  frozenReason: string;
  sku: string;
  name: string;
  brand: string;
  series: string;
  reprintCount: number;
  lastReprintedAt: string | null;
};
const columns = [
  { id: 'model', label: 'Model' },
  { id: 'sku', label: 'SKU' },
  { id: 'series', label: 'Brand / series' },
  { id: 'state', label: 'State' },
  { id: 'reprints', label: 'Reprints' },
];

/** Find a barcode, correct it, reprint a damaged label, or freeze a car (super admin only). */
export function SettingsBarcodes({
  initialQuery,
  onDirty,
}: {
  initialQuery: string;
  onDirty: (dirty: boolean) => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [q, setQ] = useState(initialQuery);
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [busy, setBusy] = useState('');
  const [panel, setPanel] = useState(false);
  const visibility = useColumnVisibility(
    'tinykars.barcodes.columns',
    columns.map((c) => c.id),
  );
  const shown = columns.filter((c) => visibility.isVisible(c.id));
  // Barcodes save the moment they are changed, so there is never unsaved work here.
  useEffect(() => onDirty(false), [onDirty]);

  async function load(value = q.trim()) {
    const result = await request<{ units: Unit[] }>(
      `/admin/units?limit=100${value ? `&q=${encodeURIComponent(value)}` : ''}`,
    );
    setUnits(result.units);
  }
  useEffect(() => {
    const id = setTimeout(() => {
      void load(q.trim()).catch((reason: Error) => ui.toast(reason.message, true));
    }, 250);
    return () => clearTimeout(id);
    // load is intentionally driven by the debounced query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  async function recover(unit: Unit) {
    const reason = window.prompt(`Why is ${unit.serialCode} returning to stock? (optional)`);
    if (reason === null) return;
    setBusy(unit.id);
    if (
      await ui.run(
        () =>
          mutate(
            `/admin/units/${unit.id}/recover`,
            reason.trim() ? { reason: reason.trim() } : {},
            csrfToken,
          ),
        `${unit.serialCode} is available again.`,
      )
    )
      await load();
    setBusy('');
  }
  async function reprint(unit: Unit) {
    const popup = window.open('', '_blank');
    setBusy(unit.id);
    const ok = await ui.run(async () => {
      await mutate(`/admin/units/${unit.id}/reprints`, { reason: 'Damaged label' }, csrfToken);
      if (popup) popup.location.href = `${apiBase}/admin/units/${unit.id}/label.svg`;
      else window.location.assign(`${apiBase}/admin/units/${unit.id}/label.svg`);
      await load();
    }, `Reprint recorded for ${unit.serialCode}.`);
    if (!ok) popup?.close();
    setBusy('');
  }
  async function freeze(unit: Unit, frozen: boolean) {
    const reason = frozen ? window.prompt('Reason for freezing this physical car? (optional)') : '';
    if (frozen && reason === null) return;
    setBusy(unit.id);
    if (
      await ui.run(
        () =>
          mutate(
            `/admin/units/${unit.id}/freeze`,
            { frozen, ...(frozen && reason?.trim() ? { reason: reason.trim() } : {}) },
            csrfToken,
          ),
        frozen ? `${unit.serialCode} is frozen.` : `${unit.serialCode} is available again.`,
      )
    )
      await load();
    setBusy('');
  }
  function exportCsv() {
    const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const csv = [
      ['Barcode', 'Model', 'SKU', 'Brand', 'Series', 'State', 'Reprints'],
      ...(units ?? []).map((u) => [
        u.serialCode,
        u.name,
        u.sku,
        u.brand,
        u.series,
        u.state,
        String(u.reprintCount),
      ]),
    ]
      .map((row) => row.map(quote).join(','))
      .join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv' }));
    link.download = 'tiny-kars-barcodes.csv';
    link.click();
    URL.revokeObjectURL(link.href);
  }

  return (
    <section className="panel table-panel psheet" aria-label="Barcodes sheet">
      <div className="psheet-bar">
        <div className="search-input">
          <Search size={17} />
          <input
            aria-label="Search unique serials"
            placeholder="Scan serial or search model / SKU"
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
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
            disabled={!units?.length}
            onClick={exportCsv}
          >
            <Download size={15} /> CSV
          </button>
        </div>
      </div>
      {panel && (
        <ColumnToggles
          columns={columns}
          isVisible={visibility.isVisible}
          onChange={visibility.set}
          onClose={() => setPanel(false)}
          note="The barcode and the row buttons always show."
        />
      )}
      <div className="table-wrap product-sheet csheet">
        <table>
          <thead>
            <tr>
              <th>Barcode</th>
              {shown.map((c) => (
                <th key={c.id} className={c.id === 'reprints' ? 'num' : undefined}>
                  {c.label}
                </th>
              ))}
              <th>
                <span className="psheet-sr">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {units?.map((unit) => {
              return (
                <Fragment key={unit.id}>
                  <tr>
                    <td>
                      <EditableBarcode
                        unitId={unit.id}
                        serialCode={unit.serialCode}
                        onSaved={() => void load()}
                      />
                    </td>
                    {shown.map((c) => (
                      <td key={c.id} className={c.id === 'reprints' ? 'num' : undefined}>
                        {c.id === 'model' ? (
                          unit.name || '—'
                        ) : c.id === 'sku' ? (
                          unit.sku || '—'
                        ) : c.id === 'series' ? (
                          [unit.brand, unit.series].filter(Boolean).join(' · ') || '—'
                        ) : c.id === 'state' ? (
                          <>
                            <Badge
                              status={unit.state === 'available' ? 'live' : 'pending'}
                              label={unit.state}
                            />
                            {unit.frozenReason && <small>{unit.frozenReason}</small>}
                          </>
                        ) : (
                          <>
                            {unit.reprintCount}
                            {unit.lastReprintedAt && (
                              <small>Last {dateTime(unit.lastReprintedAt)}</small>
                            )}
                          </>
                        )}
                      </td>
                    ))}
                    <td className="set-rowact">
                      <a
                        className="icon-btn"
                        href={`${apiBase}/admin/units/${unit.id}/label.svg`}
                        download={`${unit.serialCode}.svg`}
                        aria-label={`Download ${unit.serialCode}`}
                        title="Download barcode"
                      >
                        <Download size={16} />
                      </a>
                      <button
                        className="btn btn-small"
                        disabled={busy === unit.id}
                        aria-label={`Reprint ${unit.serialCode}`}
                        onClick={() => void reprint(unit)}
                      >
                        <Printer size={15} /> Reprint
                      </button>
                      {unit.state === 'available' && (
                        <button
                          className="btn btn-small"
                          disabled={busy === unit.id}
                          aria-label={`Freeze ${unit.serialCode}`}
                          onClick={() => void freeze(unit, true)}
                        >
                          <LockKeyhole size={15} /> Freeze
                        </button>
                      )}
                      {unit.state === 'frozen' && (
                        <button
                          className="btn btn-small"
                          disabled={busy === unit.id}
                          aria-label={`Unfreeze ${unit.serialCode}`}
                          onClick={() => void freeze(unit, false)}
                        >
                          <UnlockKeyhole size={15} /> Unfreeze
                        </button>
                      )}
                      {unit.state === 'missing' && (
                        <button
                          className="btn btn-small"
                          disabled={busy === unit.id}
                          onClick={() => void recover(unit)}
                        >
                          Return to stock
                        </button>
                      )}
                    </td>
                  </tr>
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {units && !units.length && <Empty title="No serial matches this search" />}
      {!units && <p className="muted psheet-note">Loading unique serials…</p>}
    </section>
  );
}
