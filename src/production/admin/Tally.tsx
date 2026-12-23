import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Columns3, Download, Plug, RefreshCw, Search } from 'lucide-react';
import { dateTime, mutate } from '../api';
import { Badge, Empty, ErrorPanel, useUI } from '../ui';
import { useResource } from '../useResource';
import { PageHeading, useRole } from './shared';
import { ColumnsToggle, downloadCsv, useHiddenColumns } from './AuditSheetKit';
import './tally.css';

type TallyJob = {
  id: string;
  invoice_id: string;
  invoice_number: string;
  status: 'pending' | 'processing' | 'sent' | 'failed';
  attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
};
type Jobs = {
  items: TallyJob[];
  counts?: Partial<Record<TallyJob['status'], number>>;
  connectorConfigured?: boolean;
};
const states = ['pending', 'processing', 'sent', 'failed'] as const;
const stateWords: Record<string, string> = {
  pending: 'Waiting',
  processing: 'Sending',
  sent: 'In Tally',
  failed: 'Failed',
};
const tone = (status: string) =>
  status === 'sent' ? 'sent' : status === 'failed' ? 'failed' : 'pending';
const columns = [
  { id: 'entity', label: 'Entity' },
  { id: 'status', label: 'Status' },
  { id: 'attempts', label: 'Attempts' },
  { id: 'error', label: 'Last problem' },
  { id: 'queued', label: 'Queued (IST)' },
  { id: 'sent', label: 'Sent (IST)' },
];

export function TallyPage() {
  const ui = useUI();
  const { csrfToken } = useRole();
  const jobs = useResource<Jobs>('/admin/tally-jobs');
  const [filter, setFilter] = useState('');
  const [q, setQ] = useState('');
  const [panel, setPanel] = useState(false);
  const [busy, setBusy] = useState(false);
  const cols = useHiddenColumns('tinykars.tally-hidden-columns');
  const items = jobs.data?.items || [];
  const counts = (state: string) =>
    jobs.data?.counts?.[state as TallyJob['status']] ??
    items.filter((job) => job.status === state).length;
  const needle = q.trim().toLowerCase();
  const shown = items.filter(
    (job) =>
      (!filter || job.status === filter) &&
      (!needle ||
        job.invoice_number.toLowerCase().includes(needle) ||
        (job.last_error ?? '').toLowerCase().includes(needle)),
  );
  const failedCount = counts('failed');
  const inTally = counts('sent');
  const show = cols.isShown;

  async function retry(job: TallyJob) {
    if (
      await ui.run(
        () => mutate(`/admin/tally-jobs/${job.id}/retry`, {}, csrfToken),
        `${job.invoice_number} will be sent again.`,
      )
    )
      jobs.reload();
  }
  async function retryAll() {
    if (!failedCount || busy) return;
    if (
      !window.confirm(
        `Send ${failedCount} failed ${failedCount === 1 ? 'bill' : 'bills'} to Tally again?`,
      )
    )
      return;
    setBusy(true);
    const ok = await ui.run(
      () => mutate('/admin/tally-jobs/retry-failed', {}, csrfToken),
      'All failed bills will be sent again.',
    );
    setBusy(false);
    if (ok) jobs.reload();
  }
  function exportCsv() {
    const picked = columns.filter((c) => show(c.id));
    const cell = (job: TallyJob, id: string) =>
      id === 'entity'
        ? `Invoice ${job.invoice_number}`
        : id === 'status'
          ? stateWords[job.status]
          : id === 'attempts'
            ? String(job.attempts)
            : id === 'error'
              ? (job.last_error ?? '')
              : id === 'queued'
                ? job.created_at
                : (job.sent_at ?? '');
    downloadCsv('tiny-kars-tally-jobs.csv', [
      picked.map((c) => c.label),
      ...shown.map((job) => picked.map((c) => cell(job, c.id))),
    ]);
  }

  return (
    <>
      <PageHeading title="THE TALLY CONNECTION." />
      <div className="panel tally-status">
        <div>
          <span className={`tally-plug${inTally ? ' on' : ''}`}>
            <Plug size={20} />
          </span>
          <div>
            <h2>{inTally ? 'TALLYPRIME / CONNECTED' : 'TALLYPRIME / NOT CONNECTED YET'}</h2>
            <p>
              {inTally
                ? `${inTally} ${inTally === 1 ? 'bill has' : 'bills have'} reached Tally. `
                : jobs.data?.connectorConfigured
                  ? 'The connector key is set on the server, but no bill has reached Tally yet. '
                  : 'No connector has been set up, so nothing has reached Tally. '}
              Every issued bill is queued below and kept safely until the Tally connector on the
              shop’s Windows PC collects it. Nothing is lost while Tally is offline.
            </p>
          </div>
        </div>
        {!inTally && (
          <div className="tally-needs">
            <b>Needed from the client to connect</b>
            <ul>
              <li>TallyPrime version and the company name used in Tally</li>
              <li>Sales voucher type and the sales, customer and tax ledgers</li>
              <li>How each product code maps to a Tally stock item</li>
              <li>Which Windows PC runs Tally, and who looks after it</li>
              <li>Whether Tally or the website is the master for stock</li>
            </ul>
          </div>
        )}
      </div>
      <section className="panel table-panel psheet" aria-label="Tally jobs sheet">
        <div className="tally-chips" role="group" aria-label="Filter by status">
          {states.map((state) => (
            <button
              key={state}
              type="button"
              className={filter === state ? 'active' : ''}
              aria-pressed={filter === state}
              onClick={() => setFilter(filter === state ? '' : state)}
            >
              <Badge status={tone(state)} label={stateWords[state]} />
              <strong>{counts(state)}</strong>
            </button>
          ))}
        </div>
        <div className="kit-bar">
          <div className="kit-filters">
            <div className="search-input">
              <Search size={17} />
              <input
                aria-label="Search Tally jobs"
                placeholder="Bill number or problem"
                value={q}
                onChange={(event) => setQ(event.target.value)}
              />
            </div>
            <select
              aria-label="Filter by status"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="">All statuses</option>
              {states.map((state) => (
                <option key={state} value={state}>
                  {stateWords[state]}
                </option>
              ))}
            </select>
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
              disabled={!shown.length}
            >
              <Download size={15} /> CSV
            </button>
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={!failedCount || busy}
              title={failedCount ? undefined : 'No failed bills to send again.'}
              onClick={() => void retryAll()}
            >
              <RefreshCw size={15} /> Retry all failed{failedCount ? ` (${failedCount})` : ''}
            </button>
          </div>
        </div>
        <p className="muted kit-lock">
          Jobs are a queue the Tally connector works through, so they are not edited or deleted
          here. A failed bill can be sent again.
        </p>
        {panel && (
          <ColumnsToggle
            columns={columns}
            isShown={show}
            onToggle={cols.toggle}
            onClose={() => setPanel(false)}
          />
        )}
        {jobs.error ? (
          <ErrorPanel error={jobs.error} retry={jobs.reload} />
        ) : (
          <div className="table-wrap product-sheet csheet kit-sheet">
            <table>
              <thead>
                <tr>
                  {columns.map(
                    (c) =>
                      show(c.id) && (
                        <th key={c.id} className={c.id === 'attempts' ? 'num' : undefined}>
                          {c.label}
                        </th>
                      ),
                  )}
                  <th>
                    <span className="psheet-sr">Retry</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((job) => (
                  <tr key={job.id}>
                    {show('entity') && (
                      <td>
                        <small>Invoice</small>
                        <Link to={`/admin/billing/invoices/${job.invoice_id}`}>
                          {job.invoice_number}
                        </Link>
                      </td>
                    )}
                    {show('status') && (
                      <td>
                        <Badge status={tone(job.status)} label={stateWords[job.status]} />
                      </td>
                    )}
                    {show('attempts') && <td className="num">{job.attempts}</td>}
                    {show('error') && (
                      <td className={job.last_error ? 'tally-error' : undefined}>
                        {job.last_error || '—'}
                      </td>
                    )}
                    {show('queued') && <td>{dateTime(job.created_at)}</td>}
                    {show('sent') && <td>{job.sent_at ? dateTime(job.sent_at) : '—'}</td>}
                    <td className="psheet-rowact">
                      {job.status === 'failed' && (
                        <button
                          type="button"
                          className="btn btn-small"
                          aria-label={`Retry ${job.invoice_number}`}
                          onClick={() => void retry(job)}
                        >
                          <RefreshCw size={14} /> Retry
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {jobs.loading && <p className="muted psheet-note">Loading…</p>}
        {jobs.data && !shown.length && (
          <Empty
            title={filter || q ? 'No bills match these filters' : 'No bills queued yet'}
            detail={filter || q ? undefined : 'Issued bills appear here for Tally to collect.'}
          />
        )}
      </section>
    </>
  );
}
