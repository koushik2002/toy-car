import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { resolveCode } from '../catalogue/codes.js';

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
  startsOn: string;
  endsOn: string;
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

/**
 * The pg driver turns a DATE into local midnight; converting that to UTC would shift it a day
 * in India, so the calendar parts are read in local time.
 */
function day(value: unknown) {
  if (!(value instanceof Date)) return String(value).slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

function exposeEvent(row: Record<string, unknown>) {
  return {
    id: row.id,
    name: row.name,
    venue: row.venue,
    startsOn: day(row.starts_on),
    endsOn: day(row.ends_on),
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
    COALESCE((SELECT sum(quantity) FROM event_stock s WHERE s.event_id=e.id),0) AS at_stall,
    COALESCE((SELECT sum(CASE m.kind WHEN 'sold' THEN quantity ELSE -quantity END) FROM event_movements m WHERE m.event_id=e.id AND m.kind IN ('sold','returned')),0) AS sold
   FROM events e`;

/**
 * Moves one unit of a scanned code between the store and an event, inside the caller's
 * transaction. "out" freezes it for the website (store stock goes down); "back" returns it.
 */
async function moveOne(
  client: PoolClient,
  input: {
    eventId: string;
    eventName: string;
    code: string;
    direction: 'out' | 'back';
    sourceKey: string;
    actorId: string;
  },
) {
  const scanned = await resolveCode(client, input.code);
  if (!scanned)
    throw new EventFailure(404, 'CODE_NOT_FOUND', `No product or unit has the code ${input.code}.`);
  const product = scanned.product;
  // The product row is the shared lock used by checkout and counter billing as well.
  const locked = await client.query<{ available: number; serial_tracking: boolean }>(
    'SELECT available,serial_tracking FROM catalogue_products WHERE id=$1 FOR UPDATE',
    [product.id],
  );
  const { available, serial_tracking: numbered } = locked.rows[0];
  const stall = await client.query<{ quantity: number }>(
    'SELECT quantity FROM event_stock WHERE event_id=$1 AND product_id=$2 FOR UPDATE',
    [input.eventId, product.id],
  );
  const atStall = stall.rows[0]?.quantity ?? 0;
  let unitId: string | null = null;
  if (numbered) {
    // A numbered model moves one specific unit: the scanned one, or the oldest at hand.
    const unit = scanned.unit
      ? await client.query<{ id: string; state: string; event_id: string | null }>(
          'SELECT id,state,event_id FROM inventory_units WHERE id=$1 FOR UPDATE',
          [scanned.unit.id],
        )
      : await client.query<{ id: string; state: string; event_id: string | null }>(
          `SELECT id,state,event_id FROM inventory_units
            WHERE product_id=$1 AND state='available' AND event_id IS NOT DISTINCT FROM $2::uuid
            ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1`,
          [product.id, input.direction === 'out' ? null : input.eventId],
        );
    const row = unit.rows[0];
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

  const delta = input.direction === 'out' ? -1 : 1;
  const store = await client.query<{ available: number }>(
    'UPDATE catalogue_products SET available=available+$2,updated_at=now() WHERE id=$1 RETURNING available',
    [product.id, delta],
  );
  // Taking out may create the stall's row; bringing back always finds it (checked above).
  if (input.direction === 'out')
    await client.query(
      `INSERT INTO event_stock(event_id,product_id,quantity) VALUES($1,$2,1)
       ON CONFLICT (event_id,product_id) DO UPDATE SET quantity=event_stock.quantity+1`,
      [input.eventId, product.id],
    );
  else
    await client.query(
      'UPDATE event_stock SET quantity=quantity-1 WHERE event_id=$1 AND product_id=$2',
      [input.eventId, product.id],
    );
  if (unitId)
    await client.query('UPDATE inventory_units SET event_id=$2 WHERE id=$1', [
      unitId,
      input.direction === 'out' ? input.eventId : null,
    ]);
  await client.query(
    `INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      randomUUID(),
      product.id,
      unitId,
      delta,
      store.rows[0].available,
      input.direction === 'out'
        ? `Taken to event: ${input.eventName}`
        : `Back from event: ${input.eventName}`,
      `${input.sourceKey}:store`,
      input.actorId,
    ],
  );
  await client.query(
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
  );
  return {
    product: { id: product.id, code: product.code, name: product.name, image: product.image },
    unitCode: scanned.unit?.code ?? null,
    storeAvailable: store.rows[0].available,
    atEvent: atStall - delta,
  };
}

export async function registerEventRoutes(app: FastifyInstance, pool: Pool, auth: IdentityConfig) {
  const transaction = async <T>(work: (client: PoolClient) => Promise<T>) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  const respondFailure = (reply: FastifyReply, error: unknown) => {
    if (error instanceof EventFailure) return fail(reply, error.status, error.code, error.message);
    throw error;
  };

  app.get('/api/events', { schema: { tags: ['Events'] } }, async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, [...team]))) return reply;
    const rows = await pool.query(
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
          required: ['name', 'startsOn', 'endsOn'],
          properties: eventFields,
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      if (b.endsOn < b.startsOn)
        return fail(reply, 400, 'EVENT_DATES', 'The event cannot end before it starts.');
      if (session.user.role !== 'super_admin' && touchesAnnouncement(b))
        return fail(reply, 403, 'FORBIDDEN', 'Only the super admin sets the website message.');
      const id = randomUUID();
      await pool.query(
        `INSERT INTO events(id,name,venue,starts_on,ends_on,home_message,show_message,stall,map_url,
           timings,highlight,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          id,
          b.name.trim(),
          b.venue?.trim() ?? '',
          b.startsOn,
          b.endsOn,
          b.homeMessage?.trim() ?? '',
          b.showMessage ?? false,
          b.stall?.trim() ?? '',
          b.mapUrl?.trim() ?? '',
          b.timings?.trim() ?? '',
          b.highlight?.trim() ?? '',
          session.user.id,
        ],
      );
      const row = await pool.query(`${eventSelect} WHERE e.id=$1`, [id]);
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
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      const columns: Record<string, string> = {
        name: 'name',
        venue: 'venue',
        startsOn: 'starts_on',
        endsOn: 'ends_on',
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
      if (b.startsOn || b.endsOn) {
        const current = await pool.query<{ starts_on: Date; ends_on: Date }>(
          'SELECT starts_on,ends_on FROM events WHERE id=$1',
          [request.params.id],
        );
        if (!current.rowCount) return fail(reply, 404, 'EVENT_NOT_FOUND', 'Event not found.');
        const starts = b.startsOn ?? day(current.rows[0].starts_on);
        const ends = b.endsOn ?? day(current.rows[0].ends_on);
        if (ends < starts)
          return fail(reply, 400, 'EVENT_DATES', 'The event cannot end before it starts.');
      }
      const entries = Object.entries(b).filter(([key]) => key in columns);
      const values = entries.map(([, value]) => (typeof value === 'string' ? value.trim() : value));
      const updated = await pool.query(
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
      const row = await pool.query(`${eventSelect} WHERE e.id=$1`, [request.params.id]);
      return { event: exposeEvent(row.rows[0]) };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/events/:id',
    { schema: { tags: ['Events'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...team]))) return reply;
      const event = await pool.query(`${eventSelect} WHERE e.id=$1`, [request.params.id]);
      if (!event.rowCount) return fail(reply, 404, 'EVENT_NOT_FOUND', 'Event not found.');
      // The live board: per model, what went out, came back, sold, was written off and is
      // still at the stall, next to what the store has left.
      const board = await pool.query(
        `SELECT p.id,p.code,p.sku,p.name,p.price_paise,p.available AS store,
            COALESCE(s.quantity,0) AS at_stall,
            COALESCE(sum(m.quantity) FILTER (WHERE m.kind='out'),0)::int AS taken,
            COALESCE(sum(m.quantity) FILTER (WHERE m.kind='back'),0)::int AS returned,
            (COALESCE(sum(m.quantity) FILTER (WHERE m.kind='sold'),0) - COALESCE(sum(m.quantity) FILTER (WHERE m.kind='returned'),0))::int AS sold,
            COALESCE(sum(m.quantity) FILTER (WHERE m.kind='written_off'),0)::int AS written_off
           FROM event_movements m
           JOIN catalogue_products p ON p.id=m.product_id
           LEFT JOIN event_stock s ON s.event_id=m.event_id AND s.product_id=m.product_id
          WHERE m.event_id=$1
          GROUP BY p.id,s.quantity ORDER BY p.name`,
        [request.params.id],
      );
      const recent = await pool.query(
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
      const session = await requireIdentityRole(pool, request, reply, auth, [...team]);
      if (!session) return reply;
      const sourceKey = `scan:${request.body.idempotencyKey}`;
      // A retried scan (flaky Wi-Fi) returns the first result instead of moving a second unit.
      const replay = await pool.query('SELECT 1 FROM event_movements WHERE source_key=$1', [
        sourceKey,
      ]);
      if (replay.rowCount) return { replay: true };
      try {
        const moved = await transaction(async (client) => {
          const event = await client.query<{ name: string; status: string }>(
            'SELECT name,status FROM events WHERE id=$1 FOR SHARE',
            [request.params.id],
          );
          if (!event.rowCount) throw new EventFailure(404, 'EVENT_NOT_FOUND', 'Event not found.');
          if (event.rows[0].status === 'closed')
            throw new EventFailure(409, 'EVENT_CLOSED', 'This event is closed.');
          return moveOne(client, {
            eventId: request.params.id,
            eventName: event.rows[0].name,
            code: request.body.code.trim().toUpperCase(),
            direction: request.body.direction,
            sourceKey,
            actorId: session.user.id,
          });
        });
        return moved;
      } catch (error) {
        if ((error as { code?: string }).code === '23505') return { replay: true };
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
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const batch = randomUUID();
      const returned = await transaction(async (client) => {
        const event = await client.query<{ name: string }>(
          "SELECT name FROM events WHERE id=$1 AND status<>'closed' FOR UPDATE",
          [request.params.id],
        );
        if (!event.rowCount) throw new EventFailure(409, 'EVENT_CLOSED', 'This event is closed.');
        const stock = await client.query<{ product_id: string; quantity: number }>(
          `SELECT s.product_id,s.quantity FROM event_stock s
             JOIN catalogue_products p ON p.id=s.product_id
            WHERE s.event_id=$1 AND s.quantity>0 ORDER BY s.product_id FOR UPDATE OF p, s`,
          [request.params.id],
        );
        let total = 0;
        for (const row of stock.rows) {
          const store = await client.query<{ available: number }>(
            'UPDATE catalogue_products SET available=available+$2,updated_at=now() WHERE id=$1 RETURNING available',
            [row.product_id, row.quantity],
          );
          await client.query(
            'UPDATE event_stock SET quantity=0 WHERE event_id=$1 AND product_id=$2',
            [request.params.id, row.product_id],
          );
          await client.query(
            "UPDATE inventory_units SET event_id=NULL WHERE event_id=$1 AND product_id=$2 AND state='available'",
            [request.params.id, row.product_id],
          );
          await client.query(
            `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
             VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [
              randomUUID(),
              row.product_id,
              row.quantity,
              store.rows[0].available,
              `Back from event without scanning: ${event.rows[0].name}. ${request.body.reason.trim()}`.slice(
                0,
                500,
              ),
              `return-all:${batch}:${row.product_id}:store`,
              session.user.id,
            ],
          );
          await client.query(
            `INSERT INTO event_movements(id,event_id,product_id,kind,quantity,reason,source_key,actor_id)
             VALUES($1,$2,$3,'back',$4,$5,$6,$7)`,
            [
              randomUUID(),
              request.params.id,
              row.product_id,
              row.quantity,
              request.body.reason.trim(),
              `return-all:${batch}:${row.product_id}`,
              session.user.id,
            ],
          );
          total += row.quantity;
        }
        return total;
      }).catch((error) => respondFailure(reply, error));
      if (typeof returned !== 'number') return returned;
      return { returned };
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
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      const result = await transaction(async (client) => {
        await client.query('SELECT 1 FROM catalogue_products WHERE id=$1 FOR UPDATE', [
          b.productId,
        ]);
        const stall = await client.query<{ quantity: number }>(
          'SELECT quantity FROM event_stock WHERE event_id=$1 AND product_id=$2 FOR UPDATE',
          [request.params.id, b.productId],
        );
        if ((stall.rows[0]?.quantity ?? 0) < b.quantity)
          throw new EventFailure(409, 'NOT_AT_EVENT', 'That many are not at the event.');
        await client.query(
          'UPDATE event_stock SET quantity=quantity-$3 WHERE event_id=$1 AND product_id=$2',
          [request.params.id, b.productId, b.quantity],
        );
        await client.query(
          `UPDATE inventory_units SET state='quarantine'
            WHERE id IN (SELECT id FROM inventory_units WHERE event_id=$1 AND product_id=$2
              AND state='available' ORDER BY created_at DESC LIMIT $3)`,
          [request.params.id, b.productId, b.quantity],
        );
        await client.query(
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
        );
        return { writtenOff: b.quantity };
      }).catch((error) => respondFailure(reply, error));
      return result;
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/events/:id/close',
    { schema: { tags: ['Events'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const result = await transaction(async (client) => {
        const event = await client.query(
          "SELECT 1 FROM events WHERE id=$1 AND status<>'closed' FOR UPDATE",
          [request.params.id],
        );
        if (!event.rowCount)
          throw new EventFailure(409, 'EVENT_CLOSED', 'This event is already closed.');
        const left = await client.query<{ n: number }>(
          'SELECT COALESCE(sum(quantity),0)::int AS n FROM event_stock WHERE event_id=$1',
          [request.params.id],
        );
        if (left.rows[0].n > 0)
          throw new EventFailure(
            409,
            'EVENT_STOCK_LEFT',
            `${left.rows[0].n} items are still at the event. Scan them back, return them, or write them off first.`,
          );
        await client.query(
          "UPDATE events SET status='closed',closed_at=now(),closed_by=$2,show_message=false,version=version+1 WHERE id=$1",
          [request.params.id, session.user.id],
        );
        return { closed: true };
      }).catch((error) => respondFailure(reply, error));
      return result;
    },
  );

  // Public: the message shoppers see on the home page during an event.
  app.get(
    '/api/storefront/event-announcement',
    { schema: { tags: ['Store'] } },
    async (_request, reply) => {
      const row = await pool.query(
        `SELECT id,name,venue,starts_on,ends_on,home_message,stall,map_url,timings,highlight FROM events
        WHERE status<>'closed' AND show_message
          AND (now() AT TIME ZONE 'Asia/Kolkata')::date BETWEEN starts_on AND ends_on
        -- Two events on the same day: shoppers see the one set up most recently.
        ORDER BY created_at DESC LIMIT 1`,
      );
      return reply
        .header('Cache-Control', 'public, max-age=60')
        .send({ announcement: row.rowCount ? exposeEvent(row.rows[0]) : null });
    },
  );
}
