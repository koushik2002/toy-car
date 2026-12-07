import { useEffect, useState } from 'react';
import { Barcode, Download, LockKeyhole, Printer, Search, UnlockKeyhole } from 'lucide-react';
import { apiBase, dateTime, mutate, request } from '../api';
import { Badge, Empty, useUI } from '../ui';
import { PageHeading, useRole } from './shared';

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

export function SettingsPage() {
  const ui = useUI();
  const { csrfToken, superAdmin } = useRole();
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [busy, setBusy] = useState('');

  async function load(value = search) {
    const result = await request<{ units: Unit[] }>(
      `/admin/units?limit=100${value ? `&q=${encodeURIComponent(value)}` : ''}`,
    );
    setUnits(result.units);
  }
  useEffect(() => {
    const id = setTimeout(() => {
      const value = q.trim();
      setSearch(value);
      void load(value).catch((reason: Error) => ui.toast(reason.message, true));
    }, 250);
    return () => clearTimeout(id);
    // load is intentionally driven by the debounced query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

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
    const reason = frozen ? window.prompt('Reason for freezing this physical car?') : '';
    if (frozen && reason === null) return;
    setBusy(unit.id);
    if (
      await ui.run(
        () =>
          mutate(
            `/admin/units/${unit.id}/freeze`,
            { frozen, ...(frozen ? { reason: reason?.trim() || 'Frozen by super admin' } : {}) },
            csrfToken,
          ),
        frozen ? `${unit.serialCode} is frozen.` : `${unit.serialCode} is available again.`,
      )
    )
      await load();
    setBusy('');
  }

  if (!superAdmin)
    return <Empty title="Super-admin settings" detail="This area is restricted to super admins." />;
  return (
    <>
      <PageHeading title="SETTINGS" />
      <div className="billing-page">
        <section className="panel">
          <span className="eyebrow red">BARCODE CENTRE</span>
          <h2>Every physical car, individually traceable.</h2>
          <p className="muted">
            Find a unique serial, reprint the same damaged label, or freeze one selected car. Use
            the normal print dialog for Windows or macOS cable-connected thermal printers.
          </p>
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Search unique serials"
              placeholder="Scan serial or search model / SKU"
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
          </div>
        </section>
        <section className="panel table-panel">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Unique serial</th>
                  <th>Product</th>
                  <th>Status</th>
                  <th>Reprints</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {units?.map((unit) => (
                  <tr key={unit.id}>
                    <td>
                      <b>{unit.serialCode}</b>
                      <small>{unit.sku}</small>
                    </td>
                    <td>
                      {unit.name}
                      <small>
                        {unit.brand} · {unit.series}
                      </small>
                    </td>
                    <td>
                      <Badge
                        status={unit.state === 'available' ? 'live' : 'pending'}
                        label={unit.state}
                      />
                      {unit.frozenReason && <small>{unit.frozenReason}</small>}
                    </td>
                    <td>
                      {unit.reprintCount}
                      {unit.lastReprintedAt && <small>Last {dateTime(unit.lastReprintedAt)}</small>}
                    </td>
                    <td>
                      <div className="table-actions">
                        <a
                          className="icon-btn"
                          href={`${apiBase}/admin/units/${unit.id}/label.svg`}
                          download={`${unit.serialCode}.svg`}
                          aria-label={`Download ${unit.serialCode}`}
                        >
                          <Download size={16} />
                        </a>
                        <button
                          className="btn btn-small"
                          disabled={busy === unit.id}
                          onClick={() => void reprint(unit)}
                        >
                          <Printer size={15} /> Reprint
                        </button>
                        {unit.state === 'available' && (
                          <button
                            className="btn btn-small"
                            disabled={busy === unit.id}
                            onClick={() => void freeze(unit, true)}
                          >
                            <LockKeyhole size={15} /> Freeze
                          </button>
                        )}
                        {unit.state === 'frozen' && (
                          <button
                            className="btn btn-small"
                            disabled={busy === unit.id}
                            onClick={() => void freeze(unit, false)}
                          >
                            <UnlockKeyhole size={15} /> Unfreeze
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {units && !units.length && <Empty title="No serial matches this search" />}
          {!units && <p className="muted">Loading unique serials…</p>}
        </section>
        <section className="panel">
          <h2>
            <Barcode size={18} /> Label templates
          </h2>
          <p className="muted">
            The supplied Tiny Kars barcode layout remains the active default. The free-form visual
            template editor and direct printer profiles will be added here without changing issued
            serial numbers.
          </p>
        </section>
      </div>
    </>
  );
}
