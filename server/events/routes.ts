import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  DatabaseError,
  nowIso,
  sql,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { resolveCode } from '../catalogue/codes.js';
import { registerEventReportRoutes } from './report.js';

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}
class EventFailure extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Rules checked inside the D1 batches below. They fail the whole batch when something changed
 * between reading and writing (a piece sold online meanwhile, the event closed, …).
 */
const ruleFailures: Record<string, [number, string]> = {
  EVENT_CLOSED: [409, 'This event is closed.'],
  NOT_AVAILABLE_IN_STORE: [
    409,
    "None of this model is left in the store to take (it may be held in a customer's online checkout).",
  ],
  NOT_AT_EVENT: [409, 'That many are not at the event.'],
  UNIT_NOT_AVAILABLE: [
    409,
    'This unit was just sold, reserved in an online checkout or moved. Scan it again.',
  ],
};
function asEventFailure(error: unknown) {
  if (error instanceof BusinessRuleError && ruleFailures[error.rule]) {
    const [status, message] = ruleFailures[error.rule];
    return new EventFailure(status, error.rule, message);
  }
  return error;
}

/** A random UUID (v4 layout) generated in SQL, for rows written by set-based statements. */
const uuidSql = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`;

/** "2026-12-27T10:00" in India time (no daylight saving) → stored UTC ISO timestamp. */
function indiaToIso(local: string) {
  const date = new Date(`${local}:00+05:30`);
  if (Number.isNaN(date.getTime()))
    throw new EventFailure(400, 'EVENT_DATES', 'Enter a valid start and end time.');
  return date.toISOString();
}

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;
const eventFields = {
  name: { type: 'string', minLength: 2, maxLength: 120 },
  venue: { type: 'string', maxLength: 200 },
  startsOn: { type: 'string', format: 'date' },
  endsOn: { type: 'string', format: 'date' },
  // Start and end in India time, as a date-time picker gives them: 2026-12-27T10:00.
  startsAt: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$' },
  endsAt: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$' },
  homeMessage: { type: 'string', maxLength: 300 },
  showMessage: { type: 'boolean' },
  stall: { type: 'string', maxLength: 80 },
  mapUrl: { type: 'string', maxLength: 500, pattern: '^$|^https://' },
  timings: { type: 'string', maxLength: 80 },
  highlight: { type: 'string', maxLength: 200 },
} as const;
type EventBody = {
  name: string;
  venue?: string;
  startsOn?: string;
  endsOn?: string;
  startsAt?: string;
  endsAt?: string;
  homeMessage?: string;
  showMessage?: boolean;
  stall?: string;
  mapUrl?: string;
  timings?: string;
  highlight?: string;
};
/** The shopper-facing message is the super admin's to set (client decision, December 2026). */
const announcementFields = [
  'homeMessage',
  'showMessage',
  'stall',
  'mapUrl',
  'timings',
  'highlight',
];
const touchesAnnouncement = (body: object) =>
  Object.keys(body).some((key) => announcementFields.includes(key));
const team = ['seller', 'staff', 'admin', 'super_admin'] as const;
const managers = ['admin', 'super_admin'] as const;

/** Event days are stored as 'YYYY-MM-DD' text (India calendar days). */
function day(value: unknown) {
  return String(value).slice(0, 10);
}

function exposeEvent(row: Record<string, unknown>) {
  return {
    id: row.id,
    name: row.name,
    venue: row.venue,
    startsOn: day(row.starts_on),
    endsOn: day(row.ends_on),
    startsAt: row.starts_local,
    endsAt: row.ends_local,
    autoClosed: row.auto_closed ?? false,
    status: row.status,
    homeMessage: row.home_message,
    showMessage: row.show_message,
    stall: row.stall ?? '',
    mapUrl: row.map_url ?? '',
    timings: row.timings ?? '',
    highlight: row.highlight ?? '',
    version: row.version,
    atStall: Number(row.at_stall ?? 0),
    sold: Number(row.sold ?? 0),
    closedAt: row.closed_at ?? null,
  };
}
const eventSelect = `SELECT e.*,
    strftime('%Y-%m-%dT%H:%M', e.starts_at, '+330 minutes') AS starts_local,
    strftime('%Y-%m-%dT%H:%M', e.ends_at, '+330 minutes') AS ends_local,
    COALESCE((SELECT sum(quantity) FROM event_stock s WHERE s.event_id=e.id),0) AS at_stall,
    COALESCE((SELECT sum(CASE m.kind WHEN 'sold' THEN quantity ELSE -quantity END) FROM event_movements m WHERE m.event_id=e.id AND m.kind IN ('sold','returned')),0) AS sold
   FROM events e`;

/**
 * Moves one unit of a scanned code between the store and an event, as one atomic D1 batch.
 * "out" freezes it for the website (store stock goes down); "back" returns it.
 *
 * Read → decide → write: the batch re-checks inside itself that the event is still open, the
 * store still has the piece (out) or the stall still has it (back), and that a numbered unit is
 * still available where we expect it — so a piece sold or reserved online in the meantime makes
 * the whole move fail instead of being taken to the event twice.
 */
export async function moveOne(
  db: Db,
  input: {
    eventId: string;
    eventName: string;
    code: string;
    direction: 'out' | 'back';
    sourceKey: string;
    actorId: string;
  },
) {
  const scanned = await resolveCode(db, input.code);
  if (!scanned)
    throw new EventFailure(404, 'CODE_NOT_FOUND', `No product or unit has the code ${input.code}.`);
  const product = scanned.product;
  const current = await db.one<{
    available: number;
    serial_tracking: boolean;
    at_stall: number | null;
  }>(
    `SELECT p.available,p.serial_tracking,
        (SELECT quantity FROM event_stock s WHERE s.event_id=$2 AND s.product_id=p.id) AS at_stall
       FROM catalogue_products p WHERE p.id=$1`,
    [product.id, input.eventId],
  );
  if (!current)
    throw new EventFailure(404, 'CODE_NOT_FOUND', `No product or unit has the code ${input.code}.`);
  const { available, serial_tracking: numbered } = current;
  const atStall = current.at_stall ?? 0;
  let unitId: string | null = null;
  if (numbered) {
    // A numbered model moves one specific unit: the scanned one, or the oldest at hand.
    const row = scanned.unit
      ? await db.one<{ id: string; state: string; event_id: string | null }>(
          'SELECT id,state,event_id FROM inventory_units WHERE id=$1',
          [scanned.unit.id],
        )
      : await db.one<{ id: string; state: string; event_id: string | null }>(
          `SELECT id,state,event_id FROM inventory_units
            WHERE product_id=$1 AND state='available' AND event_id IS $2
            ORDER BY created_at,id LIMIT 1`,
          [product.id, input.direction === 'out' ? null : input.eventId],
        );
    if (!row || row.state !== 'available')
      throw new EventFailure(
        409,
        'UNIT_NOT_AVAILABLE',
        row?.state === 'sold'
          ? `Unit ${scanned.unit?.code ?? ''} is already sold.`
          : row?.state === 'reserved'
            ? `Unit ${scanned.unit?.code ?? ''} is held in a customer's online checkout.`
            : `No ${product.name} unit is available to move.`,
      );
    if (input.direction === 'out' && row.event_id)
      throw new EventFailure(
        409,
        'UNIT_AT_EVENT',
        `This unit is already at ${scanned.unit?.eventName ?? 'an event'}.`,
      );
    if (input.direction === 'back' && row.event_id !== input.eventId)
      throw new EventFailure(409, 'UNIT_NOT_AT_EVENT', `This unit is not at ${input.eventName}.`);
    unitId = row.id;
  } else if (scanned.unit) {
    throw new EventFailure(400, 'UNIT_CODE_UNEXPECTED', 'Scan the product label for this model.');
  }

  if (input.direction === 'out' && available < 1)
    throw new EventFailure(
      409,
      'NOT_AVAILABLE_IN_STORE',
      `No ${product.name} left in the store to take (it may be held in a customer's online checkout).`,
    );
  if (input.direction === 'back' && atStall < 1)
    throw new EventFailure(409, 'NOT_AT_EVENT', `No ${product.name} is at ${input.eventName}.`);

  const now = nowIso();
  const out = input.direction === 'out';
  const delta = out ? -1 : 1;
  const statements: Statement[] = [
    // Closing the event (by hand or by the clock) and this scan cannot interleave.
    assertThat(
      "(SELECT status FROM events WHERE id=$1) IN ('planned','live')",
      [input.eventId],
      'EVENT_CLOSED',
    ),
  ];
  const storeAt = statements.length;
  statements.push(
    out
      ? sql(
          'UPDATE catalogue_products SET available=available-1,updated_at=$2 WHERE id=$1 AND available>=1 RETURNING available',
          [product.id, now],
        )
      : sql(
          'UPDATE catalogue_products SET available=available+1,updated_at=$2 WHERE id=$1 RETURNING available',
          [product.id, now],
        ),
  );
  if (out) statements.push(assertChanges(1, 'NOT_AVAILABLE_IN_STORE'));
  const stallAt = statements.length;
  statements.push(
    out
      ? sql(
          `INSERT INTO event_stock(event_id,product_id,quantity) VALUES($1,$2,1)
           ON CONFLICT (event_id,product_id) DO UPDATE SET quantity=event_stock.quantity+1
           RETURNING quantity`,
          [input.eventId, product.id],
        )
      : sql(
          `UPDATE event_stock SET quantity=quantity-1 WHERE event_id=$1 AND product_id=$2 AND quantity>=1
           RETURNING quantity`,
          [input.eventId, product.id],
        ),
  );
  if (!out) statements.push(assertChanges(1, 'NOT_AT_EVENT'));
  if (unitId)
    statements.push(
      out
        ? sql(
            "UPDATE inventory_units SET event_id=$2 WHERE id=$1 AND state='available' AND event_id IS NULL",
            [unitId, input.eventId],
          )
        : sql(
            "UPDATE inventory_units SET event_id=NULL WHERE id=$1 AND state='available' AND event_id=$2",
            [unitId, input.eventId],
          ),
      assertChanges(1, 'UNIT_NOT_AVAILABLE'),
    );
  statements.push(
    sql(
      `INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id)
       SELECT $1,$2,$3,$4,available,$5,$6,$7 FROM catalogue_products WHERE id=$2`,
      [
        randomUUID(),
        product.id,
        unitId,
        delta,
        out ? `Taken to event: ${input.eventName}` : `Back from event: ${input.eventName}`,
        `${input.sourceKey}:store`,
        input.actorId,
      ],
    ),
    sql(
      `INSERT INTO event_movements(id,event_id,product_id,unit_id,kind,quantity,source_key,actor_id)
       VALUES($1,$2,$3,$4,$5,1,$6,$7)`,
      [
        randomUUID(),
        input.eventId,
        product.id,
        unitId,
        input.direction,
        input.sourceKey,
        input.actorId,
      ],
    ),
  );
  let results;
  try {
    results = await db.batch(statements);
  } catch (error) {
    throw asEventFailure(error);
  }
  const store = results[storeAt].rows[0] as { available: number };
  const stall = results[stallAt].rows[0] as { quantity: number };
  return {
    product: { id: product.id, code: product.code, name: product.name, image: product.image },
    unitCode: scanned.unit?.code ?? null,
    storeAvailable: Number(store.available),
    atEvent: Number(stall.quantity),
  };
}

/**
 * Statements that put everything still at an event back in the store, so it is on the website
 * again, without scanning each piece. Used at the end of an event (by the clock or by hand) and
 * by "return all". Set-based on the stall's rows as they are when the batch runs, so a stall
 * sale that commits first is never returned as well. The statement at `returnedAt` returns one
 * row per model with the quantity brought back.
 */
function returnAllStatements(input: {
  eventId: string;
  eventName: string;
  reason: string;
  actorId: string | null;
  batch: string;
  now: string;
}) {
  const storeReason = `Back from event: ${input.eventName}. ${input.reason}`.slice(0, 500);
  const statements: Statement[] = [
    sql(
      `UPDATE catalogue_products SET available=available+s.quantity,updated_at=$2
         FROM event_stock s
        WHERE s.event_id=$1 AND s.quantity>0 AND s.product_id=catalogue_products.id`,
      [input.eventId, input.now],
    ),
    sql(
      `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
       SELECT ${uuidSql},s.product_id,s.quantity,p.available,$2,'return-all:' || $3 || ':' || s.product_id || ':store',$4
         FROM event_stock s JOIN catalogue_products p ON p.id=s.product_id
        WHERE s.event_id=$1 AND s.quantity>0 ORDER BY s.product_id`,
      [input.eventId, storeReason, input.batch, input.actorId],
    ),
    sql(
      `UPDATE inventory_units SET event_id=NULL
        WHERE event_id=$1 AND state='available'
          AND product_id IN (SELECT product_id FROM event_stock WHERE event_id=$1 AND quantity>0)`,
      [input.eventId],
    ),
    sql(
      `INSERT INTO event_movements(id,event_id,product_id,kind,quantity,reason,source_key,actor_id)
       SELECT ${uuidSql},$1,product_id,'back',quantity,$2,'return-all:' || $3 || ':' || product_id,$4
         FROM event_stock WHERE event_id=$1 AND quantity>0 ORDER BY product_id
       RETURNING quantity`,
      [input.eventId, input.reason, input.batch, input.actorId],
    ),
    sql('UPDATE event_stock SET quantity=0 WHERE event_id=$1 AND quantity>0', [input.eventId]),
  ];
  return { statements, returnedAt: 3 };
}

const sumReturned = (rows: Record<string, unknown>[]) =>
  rows.reduce((total, row) => total + Number(row.quantity), 0);

/**
 * Ends an event in one atomic batch: it closes only if still open (and, for the clock, only if
 * past its end time), unsold pieces go back on the website and the shop message comes down.
 * Returns the number of pieces brought back; throws EVENT_CLOSED if someone else closed it first.
 */
async function endEvent(db: Db, event: { id: string; name: string }, actorId: string | null) {
  const now = nowIso();
  const close = sql(
    `UPDATE events SET status='closed',closed_at=$2,closed_by=$3,auto_closed=$4,show_message=0,
       version=version+1 WHERE id=$1 AND status<>'closed'${actorId === null ? ' AND ends_at<=$2' : ''}`,
    [event.id, now, actorId, actorId === null],
  );
  const back = returnAllStatements({
    eventId: event.id,
    eventName: event.name,
    reason: actorId ? 'Event ended' : 'Event ended at its end time',
    actorId,
    batch: `end-${event.id}`,
    now,
  });
  const results = await db.batch([close, assertChanges(1, 'EVENT_CLOSED'), ...back.statements]);
  return sumReturned(results[2 + back.returnedAt].rows);
}

/**
 * The event clock, run every minute by the Cron Trigger: events go live at their start time and
 * close at their end time. Each event is closed once even if two runs overlap: the closing batch
 * only applies while the event is still open.
 */
export async function runEventClock(db: Db) {
  const now = nowIso();
  await db.query(
    `UPDATE events SET status='live',version=version+1
      WHERE status='planned' AND starts_at<=$1 AND ends_at>$1`,
    [now],
  );
  const due = await db.query<{ id: string; name: string }>(
    "SELECT id,name FROM events WHERE status<>'closed' AND ends_at<=$1 ORDER BY ends_at LIMIT 20",
    [now],
  );
  let closed = 0;
  for (const event of due.rows) {
    try {
      await endEvent(db, event, null);
      closed += 1;
    } catch (error) {
      // Closed meanwhile by hand or by an overlapping run: nothing left to do.
      if (error instanceof BusinessRuleError && error.rule === 'EVENT_CLOSED') continue;
      throw error;
    }
  }
  return closed;
}

export async function registerEventRoutes(app: FastifyInstance, db: Db, auth: IdentityConfig) {
  registerEventReportRoutes(app, db, auth);
  const respondFailure = (reply: FastifyReply, error: unknown) => {
    const failure = asEventFailure(error);
    if (failure instanceof EventFailure)
      return fail(reply, failure.status, failure.code, failure.message);
    throw failure;
  };

  app.get('/api/events', { schema: { tags: ['Events'] } }, async (request, reply) => {
    if (!(await requireIdentityRole(db, request, reply, auth, [...team]))) return reply;
    const rows = await db.query(
      `${eventSelect} ORDER BY (e.status='closed'), e.starts_on DESC, e.created_at DESC LIMIT 200`,
    );
    return reply.header('Cache-Control', 'no-store').send({ items: rows.rows.map(exposeEvent) });
  });

  app.post<{ Body: EventBody }>(
    '/api/events',
    {
      schema: {
        tags: ['Events'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          anyOf: [{ required: ['startsAt', 'endsAt'] }, { required: ['startsOn', 'endsOn'] }],
          properties: eventFields,
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      // Days without times run from the start of the first day to the end of the last.
      const startsAt = b.startsAt ?? `${b.startsOn}T00:00`;
      const endsAt = b.endsAt ?? `${b.endsOn}T23:59`;
      if (endsAt <= startsAt)
        return fail(reply, 400, 'EVENT_DATES', 'The event must end after it starts.');
      if (session.user.role !== 'super_admin' && touchesAnnouncement(b))
        return fail(reply, 403, 'FORBIDDEN', 'Only the super admin sets the website message.');
      let starts: string;
      let ends: string;
      try {
        starts = indiaToIso(startsAt);
        ends = indiaToIso(endsAt);
      } catch (error) {
        return respondFailure(reply, error);
      }
      const id = randomUUID();
      await db.query(
        // An event whose start time has already come is selling from the moment it is made.
        `INSERT INTO events(id,name,venue,starts_at,ends_at,home_message,show_message,stall,map_url,
           timings,highlight,created_by,status)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          b.name.trim(),
          b.venue?.trim() ?? '',
          starts,
          ends,
          b.homeMessage?.trim() ?? '',
          b.showMessage ?? false,
          b.stall?.trim() ?? '',
          b.mapUrl?.trim() ?? '',
          b.timings?.trim() ?? '',
          b.highlight?.trim() ?? '',
          session.user.id,
          starts <= nowIso() ? 'live' : 'planned',
        ],
      );
      // Days are filled in by a trigger, which RETURNING would not show: read the row again.
      const row = await db.query(`${eventSelect} WHERE e.id=$1`, [id]);
      return reply.code(201).send({ event: exposeEvent(row.rows[0]) });
    },
  );

  app.patch<{
    Params: { id: string };
    Body: Partial<EventBody> & { status?: 'planned' | 'live'; version: number };
  }>(
    '/api/events/:id',
    {
      schema: {
        tags: ['Events'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['version'],
          minProperties: 2,
          properties: {
            ...eventFields,
            status: { type: 'string', enum: ['planned', 'live'] },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      const columns: Record<string, string> = {
        name: 'name',
        venue: 'venue',
        startsAt: 'starts_at',
        endsAt: 'ends_at',
        homeMessage: 'home_message',
        showMessage: 'show_message',
        stall: 'stall',
        mapUrl: 'map_url',
        timings: 'timings',
        highlight: 'highlight',
        status: 'status',
      };
      if (session.user.role !== 'super_admin' && touchesAnnouncement(b))
        return fail(reply, 403, 'FORBIDDEN', 'Only the super admin sets the website message.');
      // Days without times mean the whole day; the end must stay after the start.
      const { startsOn, endsOn, ...timed } = b;
      if (startsOn && !timed.startsAt) timed.startsAt = `${startsOn}T00:00`;
      if (endsOn && !timed.endsAt) timed.endsAt = `${endsOn}T23:59`;
      if (timed.startsAt || timed.endsAt) {
        const current = await db.one<{ starts_local: string; ends_local: string }>(
          `SELECT strftime('%Y-%m-%dT%H:%M', starts_at, '+330 minutes') AS starts_local,
                  strftime('%Y-%m-%dT%H:%M', ends_at, '+330 minutes') AS ends_local
             FROM events WHERE id=$1`,
          [request.params.id],
        );
        if (!current) return fail(reply, 404, 'EVENT_NOT_FOUND', 'Event not found.');
        const starts = timed.startsAt ?? current.starts_local;
        const ends = timed.endsAt ?? current.ends_local;
        if (ends <= starts)
          return fail(reply, 400, 'EVENT_DATES', 'The event must end after it starts.');
      }
      const entries = Object.entries(timed).filter(([key]) => key in columns);
      let values: unknown[];
      try {
        values = entries.map(([key, value]) =>
          key === 'startsAt' || key === 'endsAt'
            ? indiaToIso(String(value))
            : typeof value === 'string'
              ? value.trim()
              : value,
        );
      } catch (error) {
        return respondFailure(reply, error);
      }
      const updated = await db.query(
        `UPDATE events SET ${entries.map(([key], index) => `${columns[key]}=$${index + 3}`).join(',')},
            version=version+1
          WHERE id=$1 AND version=$2 AND status<>'closed'
          RETURNING id`,
        [request.params.id, b.version, ...values],
      );
      if (!updated.rowCount)
        return fail(
          reply,
          409,
          'EVENT_CHANGED',
          'This event was changed elsewhere or is closed. Reload and try again.',
        );
      const row = await db.query(`${eventSelect} WHERE e.id=$1`, [request.params.id]);
      return { event: exposeEvent(row.rows[0]) };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/events/:id',
    { schema: { tags: ['Events'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(db, request, reply, auth, [...team]))) return reply;
      const event = await db.query(`${eventSelect} WHERE e.id=$1`, [request.params.id]);
      if (!event.rowCount) return fail(reply, 404, 'EVENT_NOT_FOUND', 'Event not found.');
      // The live board: per model, what went out, came back, sold, was written off and is
      // still at the stall, next to what the store has left.
      const board = await db.query(
        `SELECT p.id,p.code,p.sku,p.name,p.price_paise,p.available AS store,
            COALESCE(s.quantity,0) AS at_stall,
            COALESCE(sum(CASE WHEN m.kind='out' THEN m.quantity END),0) AS taken,
            COALESCE(sum(CASE WHEN m.kind='back' THEN m.quantity END),0) AS returned,
            COALESCE(sum(CASE WHEN m.kind='sold' THEN m.quantity END),0)
              - COALESCE(sum(CASE WHEN m.kind='returned' THEN m.quantity END),0) AS sold,
            COALESCE(sum(CASE WHEN m.kind='written_off' THEN m.quantity END),0) AS written_off
           FROM event_movements m
           JOIN catalogue_products p ON p.id=m.product_id
           LEFT JOIN event_stock s ON s.event_id=m.event_id AND s.product_id=m.product_id
          WHERE m.event_id=$1
          GROUP BY p.id,s.quantity ORDER BY p.name`,
        [request.params.id],
      );
      const recent = await db.query(
        `SELECT m.kind,m.quantity,m.created_at,m.reason,p.name,p.code,u.code AS unit_code,a.name AS actor
           FROM event_movements m JOIN catalogue_products p ON p.id=m.product_id
           LEFT JOIN inventory_units u ON u.id=m.unit_id
           LEFT JOIN identity_users a ON a.id=m.actor_id
          WHERE m.event_id=$1 ORDER BY m.created_at DESC LIMIT 30`,
        [request.params.id],
      );
      return reply.header('Cache-Control', 'no-store').send({
        event: exposeEvent(event.rows[0]),
        board: board.rows.map((row) => ({
          productId: row.id,
          code: row.code,
          sku: row.sku,
          name: row.name,
          pricePaise: row.price_paise,
          store: row.store,
          atStall: row.at_stall,
          taken: row.taken,
          returned: row.returned,
          sold: row.sold,
          writtenOff: row.written_off,
        })),
        recent: recent.rows.map((row) => ({
          kind: row.kind,
          quantity: row.quantity,
          at: row.created_at,
          reason: row.reason,
          name: row.name,
          code: row.unit_code ?? row.code,
          by: row.actor,
        })),
      });
    },
  );

  app.post<{
    Params: { id: string };
    Body: { code: string; direction: 'out' | 'back'; idempotencyKey: string };
  }>(
    '/api/events/:id/scan',
    {
      schema: {
        tags: ['Events'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['code', 'direction', 'idempotencyKey'],
          properties: {
            code: { type: 'string', minLength: 1, maxLength: 80 },
            direction: { type: 'string', enum: ['out', 'back'] },
            idempotencyKey: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, [...team]);
      if (!session) return reply;
      const sourceKey = `scan:${request.body.idempotencyKey}`;
      // A retried scan (flaky Wi-Fi) returns the first result instead of moving a second unit.
      const replay = await db.query('SELECT 1 FROM event_movements WHERE source_key=$1', [
        sourceKey,
      ]);
      if (replay.rowCount) return { replay: true };
      try {
        const event = await db.one<{ name: string; status: string }>(
          'SELECT name,status FROM events WHERE id=$1',
          [request.params.id],
        );
        if (!event) throw new EventFailure(404, 'EVENT_NOT_FOUND', 'Event not found.');
        if (event.status === 'closed')
          throw new EventFailure(409, 'EVENT_CLOSED', 'This event is closed.');
        return await moveOne(db, {
          eventId: request.params.id,
          eventName: event.name,
          code: request.body.code.trim().toUpperCase(),
          direction: request.body.direction,
          sourceKey,
          actorId: session.user.id,
        });
      } catch (error) {
        // The same scan sent twice at once: the second batch fails on the unique source key,
        // or its checks fail because the first one already moved the piece.
        if (error instanceof DatabaseError && error.code === '23505') return { replay: true };
        const first = await db.query('SELECT 1 FROM event_movements WHERE source_key=$1', [
          sourceKey,
        ]);
        if (first.rowCount) return { replay: true };
        return respondFailure(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/api/events/:id/return-all',
    {
      schema: {
        tags: ['Events'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reason'],
          properties: { reason: { type: 'string', minLength: 3, maxLength: 500 } },
        },
      },
    },
    async (request, reply) => {
      // For the end of a long day: put everything still at the stall back on sale without
      // scanning each item. Recorded with a reason.
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      const event = await db.one<{ name: string }>(
        "SELECT name FROM events WHERE id=$1 AND status<>'closed'",
        [request.params.id],
      );
      if (!event) return fail(reply, 409, 'EVENT_CLOSED', 'This event is closed.');
      const back = returnAllStatements({
        eventId: request.params.id,
        eventName: event.name,
        reason: request.body.reason.trim(),
        actorId: session.user.id,
        batch: randomUUID(),
        now: nowIso(),
      });
      try {
        const results = await db.batch([
          assertThat(
            "(SELECT status FROM events WHERE id=$1) <> 'closed'",
            [request.params.id],
            'EVENT_CLOSED',
          ),
          ...back.statements,
        ]);
        return { returned: sumReturned(results[1 + back.returnedAt].rows) };
      } catch (error) {
        return respondFailure(reply, error);
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: { productId: string; quantity: number; reason: string };
  }>(
    '/api/events/:id/write-off',
    {
      schema: {
        tags: ['Events'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['productId', 'quantity', 'reason'],
          properties: {
            productId: { type: 'string', format: 'uuid' },
            quantity: { type: 'integer', minimum: 1, maximum: 1000 },
            reason: { type: 'string', minLength: 3, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      // Lost or damaged at the event: removed from the stall's stock, never back on sale.
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      try {
        await db.batch([
          // Only what is really at the stall when the batch runs can be written off.
          sql(
            'UPDATE event_stock SET quantity=quantity-$3 WHERE event_id=$1 AND product_id=$2 AND quantity>=$3',
            [request.params.id, b.productId, b.quantity],
          ),
          assertChanges(1, 'NOT_AT_EVENT'),
          sql(
            `UPDATE inventory_units SET state='quarantine'
              WHERE id IN (SELECT id FROM inventory_units WHERE event_id=$1 AND product_id=$2
                AND state='available' ORDER BY created_at DESC LIMIT $3)`,
            [request.params.id, b.productId, b.quantity],
          ),
          sql(
            `INSERT INTO event_movements(id,event_id,product_id,kind,quantity,reason,source_key,actor_id)
             VALUES($1,$2,$3,'written_off',$4,$5,$6,$7)`,
            [
              randomUUID(),
              request.params.id,
              b.productId,
              b.quantity,
              b.reason.trim(),
              `write-off:${randomUUID()}`,
              session.user.id,
            ],
          ),
        ]);
        return { writtenOff: b.quantity };
      } catch (error) {
        return respondFailure(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/events/:id/close',
    { schema: { tags: ['Events'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      // Ending by hand works like the clock: whatever is still at the stall goes back on sale.
      const event = await db.one<{ id: string; name: string }>(
        "SELECT id,name FROM events WHERE id=$1 AND status<>'closed'",
        [request.params.id],
      );
      if (!event) return fail(reply, 409, 'EVENT_CLOSED', 'This event is already closed.');
      try {
        const returned = await endEvent(db, event, session.user.id);
        return { closed: true, returned };
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'EVENT_CLOSED')
          return fail(reply, 409, 'EVENT_CLOSED', 'This event is already closed.');
        return respondFailure(reply, error);
      }
    },
  );

  // Public: the message shoppers see on the home page during an event.
  app.get(
    '/api/storefront/event-announcement',
    { schema: { tags: ['Store'] } },
    async (_request, reply) => {
      const row = await db.query(
        `SELECT id,name,venue,starts_on,ends_on,home_message,stall,map_url,timings,highlight FROM events
        WHERE status<>'closed' AND show_message=1
          AND date($1,'+330 minutes') BETWEEN starts_on AND ends_on
        -- Two events on the same day: shoppers see the one set up most recently.
        ORDER BY created_at DESC LIMIT 1`,
        [nowIso()],
      );
      return reply
        .header('Cache-Control', 'public, max-age=60')
        .send({ announcement: row.rowCount ? exposeEvent(row.rows[0]) : null });
    },
  );
}
