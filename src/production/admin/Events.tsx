import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  CalendarDays,
  Download,
  LogIn,
  LogOut,
  Plus,
  Radio,
  ScanBarcode,
  Undo2,
} from 'lucide-react';
import { apiBase, dateTime, money, mutate, request, send } from '../api';
import { Badge, Empty, ErrorPanel, Modal, PageLoading, useUI } from '../ui';
import { useResource } from '../useResource';
import { newKey, PageHeading, useRole } from './shared';
import { EventMessage, eventDates, eventLine, type EventAnnouncement } from '../EventMessage';

export type EventSummary = {
  id: string;
  name: string;
  venue: string;
  startsOn: string;
  endsOn: string;
  /** Start and end in India time, 2026-12-27T10:00. */
  startsAt: string;
  endsAt: string;
  autoClosed: boolean;
  status: 'planned' | 'live' | 'closed';
  homeMessage: string;
  showMessage: boolean;
  stall: string;
  mapUrl: string;
  timings: string;
  highlight: string;
  version: number;
  atStall: number;
  sold: number;
};
type BoardRow = {
  productId: string;
  code: string;
  sku: string;
  name: string;
  pricePaise: number;
  store: number;
  atStall: number;
  taken: number;
  returned: number;
  sold: number;
  writtenOff: number;
};
type Recent = {
  kind: 'out' | 'back' | 'sold' | 'written_off' | 'returned';
  quantity: number;
  at: string;
  reason: string;
  name: string;
  code: string;
  by: string | null;
};
type ScanReply =
  | { replay: true }
  | {
      product: { id: string; code: string; name: string };
      unitCode: string | null;
      storeAvailable: number;
      atEvent: number;
    };

const statusWords = { planned: 'Packing', live: 'Live', closed: 'Closed' } as const;
const kindWords = {
  out: 'Taken out',
  back: 'Brought back',
  sold: 'Sold',
  written_off: 'Written off',
  returned: 'Sale cancelled, back at the stall',
} as const;
/** "27 Dec, 10:00 am" from the India-time value the server sends. */
export function whenText(local: string) {
  const [day, time] = local.split('T');
  const [year, month, date] = day.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
  const clock = `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'am' : 'pm'}`;
  return `${date} ${months[month - 1]} ${year}, ${clock}`;
}
const dates = (event: { startsAt: string; endsAt: string }) =>
  `${whenText(event.startsAt)} → ${whenText(event.endsAt)}`;

export function EventsPage() {
  const ui = useUI();
  const { csrfToken, manager } = useRole();
  const events = useResource<{ items: EventSummary[] }>('/events');
  const [creating, setCreating] = useState(false);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (
      await ui.run(
        () =>
          mutate(
            '/events',
            {
              name: String(data.get('name') || '').trim(),
              venue: String(data.get('venue') || '').trim(),
              startsAt: String(data.get('startsAt')),
              endsAt: String(data.get('endsAt')),
            },
            csrfToken,
          ),
        'Event created. Open it to start packing.',
      )
    ) {
      setCreating(false);
      events.reload();
    }
  }

  return (
    <>
      <PageHeading title="EVENTS & STALLS.">
        {manager && (
          <button className="btn btn-primary btn-small" onClick={() => setCreating(true)}>
            <Plus size={15} /> New event
          </button>
        )}
      </PageHeading>
      <p className="muted">
        Scan items out to an event and they stop being sold on the website straight away. Sell them
        at the stall from the billing desk, then scan back what returns.
      </p>
      {events.error ? (
        <ErrorPanel error={events.error} retry={events.reload} />
      ) : !events.data ? (
        <PageLoading label="Loading events…" />
      ) : events.data.items.length ? (
        <div className="panel table-panel">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Dates</th>
                  <th>Status</th>
                  <th>At the stall</th>
                  <th>Sold</th>
                  <th>Home page message</th>
                </tr>
              </thead>
              <tbody>
                {events.data.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <Link to={`/admin/events/${item.id}`}>
                        <b>{item.name}</b>
                      </Link>
                      <small>{item.venue}</small>
                    </td>
                    <td>{dates(item)}</td>
                    <td>
                      <Badge
                        status={
                          item.status === 'live'
                            ? 'live'
                            : item.status === 'closed'
                              ? 'draft'
                              : 'pending'
                        }
                        label={statusWords[item.status]}
                      />
                    </td>
                    <td>{item.atStall}</td>
                    <td>{item.sold}</td>
                    <td>{item.showMessage ? 'On' : 'Off'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <Empty
          title="No events yet"
          detail={
            manager ? 'Create one to start packing stock for it.' : 'An admin creates events.'
          }
        />
      )}
      {creating && (
        <Modal title="New event" onClose={() => setCreating(false)}>
          <form onSubmit={create}>
            <label>
              Event name
              <input
                name="name"
                required
                minLength={2}
                maxLength={120}
                placeholder="Comic Con Hyderabad"
              />
            </label>
            <label>
              Venue and stall
              <input name="venue" maxLength={200} placeholder="HITEX Hall 3, Stall 12" />
            </label>
            <div className="billing-field-grid">
              <label>
                Starts
                <input name="startsAt" type="datetime-local" required />
              </label>
              <label>
                Ends
                <input name="endsAt" type="datetime-local" required />
              </label>
            </div>
            <p className="muted">
              Sales open at the start time. At the end time the event closes by itself: every piece
              not sold goes back on the website, and the report is ready on the event page.
            </p>
            <p className="muted">
              The super admin adds the stall, map link and timings for the website message on the
              event page.
            </p>
            <div className="cr-editor-actions">
              <button type="button" className="btn" onClick={() => setCreating(false)}>
                Cancel
              </button>
              <button className="btn btn-primary">Create event</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

export function EventDetailPage() {
  const { id = '' } = useParams();
  const ui = useUI();
  const { csrfToken, manager, superAdmin } = useRole();
  const [data, setData] = useState<{
    event: EventSummary;
    board: BoardRow[];
    recent: Recent[];
  } | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [mode, setMode] = useState<'out' | 'back'>('out');
  const [code, setCode] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, setPending] = useState(0);
  const [returning, setReturning] = useState(false);
  const [writingOff, setWritingOff] = useState<BoardRow | null>(null);
  const scanRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setData(await request(`/events/${id}`));
      setLoadError(null);
    } catch (reason) {
      setLoadError(reason as Error);
    }
  }, [id]);
  // The board refreshes on its own, so the office sees the stall without asking.
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 10000);
    return () => window.clearInterval(timer);
  }, [load]);
  useEffect(() => {
    scanRef.current?.focus();
  }, [mode]);

  async function submit() {
    const value = code.trim();
    if (!value) return;
    setCode('');
    setPending((count) => count + 1);
    // One key per scan: if the network drops and the scan is retried, nothing moves twice.
    const key = newKey();
    const attempt = () =>
      mutate<ScanReply>(
        `/events/${id}/scan`,
        { code: value, direction: mode, idempotencyKey: key },
        csrfToken,
      );
    try {
      let reply: ScanReply;
      try {
        reply = await attempt();
      } catch (reason) {
        if ((reason as { status?: number }).status) throw reason;
        reply = await attempt();
      }
      if ('replay' in reply) setFeedback({ ok: true, text: `${value} was already recorded.` });
      else
        setFeedback({
          ok: true,
          text:
            mode === 'out'
              ? `${reply.product.name}${reply.unitCode ? ` (unit ${reply.unitCode})` : ''} taken out. Off the website now · ${reply.atEvent} at the stall, ${reply.storeAvailable} left in the store.`
              : `${reply.product.name}${reply.unitCode ? ` (unit ${reply.unitCode})` : ''} brought back. On sale online again · ${reply.storeAvailable} in the store.`,
        });
      void load();
    } catch (reason) {
      setFeedback({
        ok: false,
        text: (reason as Error).message || 'Scan not saved. Check the connection and scan again.',
      });
    } finally {
      setPending((count) => count - 1);
      scanRef.current?.focus();
    }
  }

  async function setStatus(status: 'live') {
    if (!data) return;
    if (
      await ui.run(
        () => send('PATCH', `/events/${id}`, { status, version: data.event.version }, csrfToken),
        'The event is live. Bill stall sales from the billing desk.',
      )
    )
      void load();
  }
  async function close() {
    if (
      !window.confirm(
        'End the event now? Every piece not sold goes back on the website, and the report is ready.',
      )
    )
      return;
    if (
      await ui.run(
        () => mutate(`/events/${id}/close`, {}, csrfToken),
        'Event ended. Unsold pieces are back on the website.',
      )
    )
      void load();
  }
  async function exportBoard() {
    if (!data) return;
    const { default: writeXlsxFile } = await import('write-excel-file/browser');
    const header = [
      'Code',
      'SKU',
      'Model',
      'Price ₹',
      'Taken out',
      'Brought back',
      'Sold',
      'Written off',
      'At stall',
      'In store',
    ].map((value) => ({ value, fontWeight: 'bold' as const }));
    await writeXlsxFile(
      [
        header,
        ...data.board.map((row) =>
          [
            row.code,
            row.sku,
            row.name,
            row.pricePaise / 100,
            row.taken,
            row.returned,
            row.sold,
            row.writtenOff,
            row.atStall,
            row.store,
          ].map((value) => ({ value })),
        ),
      ],
      { stickyRowsCount: 1 },
    ).toFile(`${data.event.name.replace(/[^\w-]+/g, '-')}-stock.xlsx`);
  }

  if (loadError && !data) return <ErrorPanel error={loadError} retry={() => void load()} />;
  if (!data) return <PageLoading label="Opening the event…" />;
  const { event, board, recent } = data;
  const open = event.status !== 'closed';
  const totals = board.reduce(
    (sum, row) => ({
      taken: sum.taken + row.taken,
      sold: sum.sold + row.sold,
      atStall: sum.atStall + row.atStall,
      returned: sum.returned + row.returned,
      writtenOff: sum.writtenOff + row.writtenOff,
      value: sum.value + row.sold * row.pricePaise,
    }),
    { taken: 0, sold: 0, atStall: 0, returned: 0, writtenOff: 0, value: 0 },
  );

  return (
    <>
      <Link className="back-link" to="/admin/events">
        <ArrowLeft size={15} /> All events
      </Link>
      <PageHeading title={event.name.toUpperCase()}>
        <Badge
          status={
            event.status === 'live' ? 'live' : event.status === 'closed' ? 'draft' : 'pending'
          }
          label={statusWords[event.status]}
        />
      </PageHeading>
      <p className="muted">
        <CalendarDays size={14} /> {dates(event)} {event.venue && `· ${event.venue}`}
      </p>
      <p className="notice event-clock">
        {event.status === 'closed'
          ? `Ended${event.autoClosed ? ' automatically at its end time' : ''}. Unsold pieces went back on the website.`
          : event.status === 'planned'
            ? `Packing. Sales open by themselves at ${whenText(event.startsAt)}.`
            : `Selling. At ${whenText(event.endsAt)} the event closes by itself and every piece not sold goes back on the website.`}
      </p>
      {manager && open && (
        <div className="admin-toolbar cr-actions">
          {event.status === 'planned' && (
            <button className="btn btn-primary btn-small" onClick={() => void setStatus('live')}>
              <Radio size={15} /> Open sales now
            </button>
          )}
          <button
            className="btn btn-small"
            onClick={() => setReturning(true)}
            disabled={!totals.atStall}
          >
            <Undo2 size={15} /> Return everything to the store
          </button>
          <button className="btn btn-small" onClick={() => void close()}>
            End event now
          </button>
        </div>
      )}
      {open && (
        <div className="panel event-scan">
          <div className="event-modes" role="radiogroup" aria-label="Scan mode">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'out'}
              className={mode === 'out' ? 'active' : ''}
              onClick={() => setMode('out')}
            >
              <LogOut size={18} /> Take to the event
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'back'}
              className={mode === 'back' ? 'active' : ''}
              onClick={() => setMode('back')}
            >
              <LogIn size={18} /> Bring back to the store
            </button>
          </div>
          <label htmlFor="event-scan-input">
            {mode === 'out' ? 'Scan items to take out' : 'Scan items coming back'}
          </label>
          <span className="search-input">
            <ScanBarcode size={18} />
            <input
              id="event-scan-input"
              ref={scanRef}
              autoComplete="off"
              placeholder="Scan a label or type a code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
          </span>
          <p
            className={`pos-feedback ${feedback ? (feedback.ok ? 'ok' : 'bad') : ''}`}
            role={feedback && !feedback.ok ? 'alert' : 'status'}
          >
            {pending
              ? `Saving ${pending} scan${pending > 1 ? 's' : ''}… not confirmed yet`
              : (feedback?.text ?? 'Ready to scan.')}
          </p>
        </div>
      )}
      <div className="event-kpis">
        <span>
          <b>{totals.taken}</b> taken out
        </span>
        <span>
          <b>{totals.sold}</b> sold · {money(totals.value)}
        </span>
        <span>
          <b>{totals.atStall}</b> at the stall
        </span>
        <span>
          <b>{totals.returned}</b> brought back
        </span>
        <span className={totals.writtenOff ? 'bad' : ''}>
          <b>{totals.writtenOff}</b> written off
        </span>
      </div>
      <div className="panel table-panel">
        <div className="table-panel-heading">
          <h2>STALL STOCK</h2>
          <button
            className="btn btn-small"
            onClick={() => void exportBoard()}
            disabled={!board.length}
          >
            <Download size={15} /> Export Excel
          </button>
        </div>
        {board.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Model</th>
                  <th>Taken</th>
                  <th>Back</th>
                  <th>Sold</th>
                  <th>Written off</th>
                  <th>At stall</th>
                  <th>Store</th>
                  {manager && open && <th />}
                </tr>
              </thead>
              <tbody>
                {board.map((row) => (
                  <tr key={row.productId}>
                    <td>{row.code}</td>
                    <td>{row.name}</td>
                    <td>{row.taken}</td>
                    <td>{row.returned}</td>
                    <td>{row.sold}</td>
                    <td>{row.writtenOff}</td>
                    <td>
                      <b>{row.atStall}</b>
                    </td>
                    <td>{row.store}</td>
                    {manager && open && (
                      <td>
                        {row.atStall > 0 && (
                          <button className="btn btn-small" onClick={() => setWritingOff(row)}>
                            Write off
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Nothing taken out yet" detail="Scan items in “Take to the event” mode." />
        )}
      </div>
      {recent.length > 0 && (
        <div className="panel">
          <h2>LATEST SCANS AND SALES</h2>
          <ul className="event-recent">
            {recent.map((item, index) => (
              <li key={index}>
                <b>{kindWords[item.kind]}</b> {item.quantity > 1 ? `${item.quantity} × ` : ''}
                {item.name} <small>{item.code}</small>
                <span className="muted">
                  {dateTime(item.at)}
                  {item.by ? ` · ${item.by}` : ''}
                  {item.reason ? ` · ${item.reason}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {manager && <EventReport eventId={event.id} status={event.status} />}
      {open && <WebsiteMessage event={event} editable={superAdmin} onSaved={() => void load()} />}
      {returning && (
        <ReasonDialog
          title="Return everything to the store"
          detail={`${totals.atStall} items at the stall go back on sale online. Use this when items were counted by hand instead of scanned.`}
          action="Return all"
          onClose={() => setReturning(false)}
          onSubmit={async (reason) => {
            if (
              await ui.run(
                () => mutate(`/events/${id}/return-all`, { reason }, csrfToken),
                'Everything at the stall is back in the store.',
              )
            ) {
              setReturning(false);
              void load();
            }
          }}
        />
      )}
      {writingOff && (
        <ReasonDialog
          title={`Write off ${writingOff.name}`}
          detail={`Lost or damaged at the event. ${writingOff.atStall} at the stall.`}
          action="Write off"
          quantityMax={writingOff.atStall}
          onClose={() => setWritingOff(null)}
          onSubmit={async (reason, quantity) => {
            if (
              await ui.run(
                () =>
                  mutate(
                    `/events/${id}/write-off`,
                    { productId: writingOff.productId, quantity: quantity ?? 1, reason },
                    csrfToken,
                  ),
                'Written off.',
              )
            ) {
              setWritingOff(null);
              void load();
            }
          }}
        />
      )}
    </>
  );
}

function ReasonDialog({
  title,
  detail,
  action,
  quantityMax,
  onClose,
  onSubmit,
}: {
  title: string;
  detail: string;
  action: string;
  quantityMax?: number;
  onClose: () => void;
  onSubmit: (reason: string, quantity?: number) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          setBusy(true);
          void onSubmit(
            String(data.get('reason') || '').trim(),
            quantityMax ? Number(data.get('quantity')) : undefined,
          ).finally(() => setBusy(false));
        }}
      >
        <p className="muted">{detail}</p>
        {quantityMax && (
          <label>
            How many
            <input
              name="quantity"
              type="number"
              min={1}
              max={quantityMax}
              defaultValue={1}
              required
            />
          </label>
        )}
        <label>
          Reason
          <input name="reason" required minLength={3} maxLength={500} />
        </label>
        <div className="cr-editor-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy}>
            {action}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * The event-day message shoppers see, built from a template. The super admin fills in the
 * details and sees exactly what shoppers will see; admins see the preview only.
 */
function WebsiteMessage({
  event,
  editable,
  onSaved,
}: {
  event: EventSummary;
  editable: boolean;
  onSaved: () => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [draft, setDraft] = useState({
    venue: event.venue,
    stall: event.stall,
    mapUrl: event.mapUrl,
    timings: event.timings,
    highlight: event.highlight,
    homeMessage: event.homeMessage,
    showMessage: event.showMessage,
  });
  const [busy, setBusy] = useState(false);
  const field = (key: keyof typeof draft) => (value: string | boolean) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const mapProblem =
    draft.mapUrl.trim() && !/^https:\/\//i.test(draft.mapUrl.trim())
      ? 'Paste the full link that starts with https:// (Google Maps → Share → Copy link).'
      : '';

  async function save(event_: FormEvent<HTMLFormElement>) {
    event_.preventDefault();
    if (mapProblem) return;
    setBusy(true);
    if (
      await ui.run(
        () =>
          send(
            'PATCH',
            `/events/${event.id}`,
            {
              venue: draft.venue.trim(),
              stall: draft.stall.trim(),
              mapUrl: draft.mapUrl.trim(),
              timings: draft.timings.trim(),
              highlight: draft.highlight.trim(),
              homeMessage: draft.homeMessage.trim(),
              showMessage: draft.showMessage,
              version: event.version,
            },
            csrfToken,
          ),
        draft.showMessage
          ? 'Saved. Shoppers will see this message on the event days.'
          : 'Saved. The message is switched off.',
      )
    )
      onSaved();
    setBusy(false);
  }

  const preview: EventAnnouncement = {
    id: event.id,
    name: event.name,
    startsOn: event.startsOn,
    endsOn: event.endsOn,
    ...draft,
  };
  return (
    <section className="panel website-message">
      <h2>WEBSITE MESSAGE ON THE EVENT DAYS</h2>
      <p className="muted">
        Shoppers see this once a day as a pop-up on the home page, and as one line in the top strip,
        on {eventDates(event)}.{!editable && ' Only the super admin can change it.'}
      </p>
      <div className="website-message-grid">
        {editable ? (
          <form onSubmit={save}>
            <label>
              Venue
              <input
                value={draft.venue}
                maxLength={200}
                placeholder="HITEX Exhibition Centre, Hyderabad"
                onChange={(e) => field('venue')(e.target.value)}
              />
            </label>
            <label>
              Stall or hall
              <input
                value={draft.stall}
                maxLength={80}
                placeholder="Hall 3, Stall 12"
                onChange={(e) => field('stall')(e.target.value)}
              />
            </label>
            <label>
              Map link for directions
              <input
                type="url"
                value={draft.mapUrl}
                maxLength={500}
                placeholder="https://maps.app.goo.gl/…"
                aria-invalid={Boolean(mapProblem)}
                onChange={(e) => field('mapUrl')(e.target.value)}
              />
              {mapProblem && <span className="form-error">{mapProblem}</span>}
            </label>
            <label>
              Opening hours
              <input
                value={draft.timings}
                maxLength={80}
                placeholder="10 am – 8 pm"
                onChange={(e) => field('timings')(e.target.value)}
              />
            </label>
            <label>
              Offer at the stall (optional)
              <input
                value={draft.highlight}
                maxLength={200}
                placeholder="Show-only prices on Hot Wheels premium"
                onChange={(e) => field('highlight')(e.target.value)}
              />
            </label>
            <label>
              Extra note (optional)
              <textarea
                value={draft.homeMessage}
                maxLength={300}
                placeholder="Bring a friend — free Tiny Kars sticker with every purchase."
                onChange={(e) => field('homeMessage')(e.target.value)}
              />
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={draft.showMessage}
                onChange={(e) => field('showMessage')(e.target.checked)}
              />
              Show this message on the event days
            </label>
            <button className="btn btn-primary btn-small" disabled={busy || Boolean(mapProblem)}>
              Save message
            </button>
          </form>
        ) : null}
        <div>
          <p className="website-message-label">
            {draft.showMessage ? 'Shoppers will see:' : 'Preview (switched off):'}
          </p>
          <div className="event-popup-preview">
            <h3>Tiny Kars at {event.name}</h3>
            <EventMessage event={preview} />
          </div>
          <p className="website-message-label">Top strip:</p>
          <p className="event-strip-preview">{eventLine(preview)}</p>
        </div>
      </div>
    </section>
  );
}

type Report = {
  event: { name: string; status: string };
  totals: {
    piecesTaken: number;
    piecesSold: number;
    setsPartSold: number;
    returned: number;
    atEvent: number;
    removed: number;
    soldPaise: number;
    costPaise: number;
    profitPaise: number;
    bills: number;
    collectedPaise: number;
    taxPaise: number;
  };
  payments: { method: string; amountPaise: number }[];
  pieces: {
    code: string;
    name: string;
    brand: string;
    purchasePricePaise: number | null;
    stickerPricePaise: number | null;
    piecesTotal: number;
    carsSold: number;
    soldPaise: number | null;
    costPaise: number | null;
    profitPaise: number | null;
    outcome: 'sold' | 'part_sold' | 'returned' | 'at_event' | 'removed';
    bills: string | null;
  }[];
};
const outcomeWords = {
  sold: 'Sold',
  part_sold: 'Some cars sold',
  returned: 'Back on website',
  at_event: 'At the event',
  removed: 'Removed',
} as const;
const methodWords: Record<string, string> = {
  cash: 'Cash',
  upi: 'UPI',
  card: 'Card',
  bank_transfer: 'Bank transfer',
};

/** The event's report: every piece, what sold and for how much, profit and payments. */
function EventReport({ eventId, status }: { eventId: string; status: string }) {
  const ui = useUI();
  const report = useResource<{ report: Report }>(`/events/${eventId}/report?${status}`);
  async function downloadPdf() {
    const response = await fetch(`${apiBase}/events/${eventId}/report.pdf`, {
      credentials: 'include',
    });
    if (!response.ok) return ui.toast('The report could not be downloaded.', true);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download =
      (response.headers.get('Content-Disposition') ?? '').match(/filename="(.+)"/)?.[1] ??
      'event-report.pdf';
    link.click();
    URL.revokeObjectURL(url);
  }
  async function downloadExcel() {
    if (!report.data) return;
    const { default: writeXlsxFile } = await import('write-excel-file/browser');
    const header = [
      'SKU',
      'Product',
      'Brand',
      'Set of',
      'Purchase ₹',
      'Sticker ₹',
      'Cars sold',
      'Sold for ₹',
      'Profit ₹',
      'Result',
      'Bill',
    ].map((value) => ({ value, fontWeight: 'bold' as const }));
    const r = (paise: number | null) => (paise === null ? '' : paise / 100);
    await writeXlsxFile(
      [
        header,
        ...report.data.report.pieces.map((piece) =>
          [
            piece.code,
            piece.name,
            piece.brand,
            piece.piecesTotal,
            r(piece.purchasePricePaise),
            r(piece.stickerPricePaise),
            piece.carsSold,
            r(piece.soldPaise),
            r(piece.profitPaise),
            outcomeWords[piece.outcome],
            piece.bills ?? '',
          ].map((value) => ({ value })),
        ),
      ],
      { stickyRowsCount: 1 },
    ).toFile(`${report.data.report.event.name.replace(/[^\w-]+/g, '-')}-report.xlsx`);
  }
  if (report.error) return <ErrorPanel error={report.error} retry={report.reload} />;
  if (!report.data) return null;
  const { totals, payments, pieces } = report.data.report;
  return (
    <section className="panel event-report">
      <div className="event-report-head">
        <h2>{status === 'closed' ? 'EVENT REPORT' : 'REPORT SO FAR'}</h2>
        <div className="cr-actions">
          <button className="btn btn-primary btn-small" onClick={() => void downloadPdf()}>
            <Download size={15} /> Download report (PDF)
          </button>
          <button
            className="btn btn-small"
            onClick={() => void downloadExcel()}
            disabled={!pieces.length}
          >
            <Download size={15} /> Excel
          </button>
        </div>
      </div>
      <div className="event-report-totals">
        {(
          [
            ['Pieces taken', String(totals.piecesTaken)],
            ['Sold', String(totals.piecesSold + totals.setsPartSold)],
            ['Back on website', String(totals.returned)],
            ['Sales', money(totals.soldPaise)],
            ['Profit', money(totals.profitPaise)],
          ] as [string, string][]
        ).map(([label, value]) => (
          <div key={label}>
            <span>{label}</span>
            <b>{value}</b>
          </div>
        ))}
      </div>
      <p className="muted">
        {totals.bills} bill{totals.bills === 1 ? '' : 's'} · collected{' '}
        {money(totals.collectedPaise)}
        {payments.length
          ? ` (${payments.map((p) => `${methodWords[p.method] ?? p.method} ${money(p.amountPaise)}`).join(' + ')})`
          : ''}
        . Sales are after discounts and before GST.
      </p>
      {pieces.length > 0 && (
        <div className="table-wrap">
          <table className="sheet">
            <thead>
              <tr>
                <th>SKU</th>
                <th>Product</th>
                <th>Purchase</th>
                <th>Sold for</th>
                <th>Profit</th>
                <th>Result</th>
                <th>Bill</th>
              </tr>
            </thead>
            <tbody>
              {pieces.map((piece) => (
                <tr key={piece.code}>
                  <td className="mono">{piece.code}</td>
                  <td>
                    {piece.name}
                    {piece.piecesTotal > 1 && <small>Set of {piece.piecesTotal}</small>}
                  </td>
                  <td>
                    {piece.purchasePricePaise === null ? '—' : money(piece.purchasePricePaise)}
                  </td>
                  <td>{piece.soldPaise === null ? '—' : money(piece.soldPaise)}</td>
                  <td className={piece.profitPaise !== null && piece.profitPaise < 0 ? 'red' : ''}>
                    {piece.profitPaise === null ? '—' : money(piece.profitPaise)}
                  </td>
                  <td>
                    {piece.outcome === 'part_sold'
                      ? `${piece.carsSold} of ${piece.piecesTotal} cars sold`
                      : outcomeWords[piece.outcome]}
                  </td>
                  <td>{piece.bills ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
