import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import {
  customFieldsSchema,
  registerSheetColumns,
  splitCustomFields,
  writeAudit,
} from './finance-sheets.js';

type VoucherRow = {
  id: string;
  code: string;
  kind: 'fixed' | 'percent';
  value: number;
  max_discount_paise: number | null;
  minimum_subtotal_paise: number;
  use_scope: string;
  starts_at: Date;
  expires_at: Date;
  active: boolean;
  created_at: Date;
  custom_fields?: Record<string, string>;
  redemptions?: number;
};
/** A voucher with no expiry date is stored as the last moment of year 9999. */
const NEVER = new Date('9999-12-31T23:59:59Z');
const isNever = (date: Date) => date.getUTCFullYear() >= 9999;
function expose(row: VoucherRow) {
  return {
    id: row.id,
    code: row.code,
    kind: row.kind,
    value: row.value,
    maxDiscountPaise: row.max_discount_paise,
    minimumSubtotalPaise: row.minimum_subtotal_paise,
    useScope: row.use_scope,
    startsAt: row.starts_at,
    expiresAt: isNever(row.expires_at) ? null : row.expires_at,
    active: row.active,
    createdAt: row.created_at,
    customFields: row.custom_fields ?? {},
    redemptions: row.redemptions ?? 0,
  };
}
function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;

export async function registerVoucherRoutes(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  registerSheetColumns(app, pool, auth, {
    sheet: 'vouchers',
    path: '/api/admin/voucher-columns',
    builtin: [
      'kind',
      'value',
      'cap',
      'minimum',
      'scope',
      'starts',
      'expires',
      'status',
      'used',
      'created',
    ],
    table: 'commerce_vouchers',
    label: 'vouchers',
  });
  app.get(
    '/api/admin/vouchers',
    { schema: { tags: ['Admin vouchers'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
        return reply;
      const rows = await pool.query<VoucherRow>(
        `SELECT v.*,(SELECT count(*) FROM commerce_voucher_redemptions r
                      WHERE r.voucher_id=v.id)::integer AS redemptions
           FROM commerce_vouchers v ORDER BY v.created_at DESC,v.id DESC LIMIT 500`,
      );
      return reply.header('Cache-Control', 'no-store').send({ items: rows.rows.map(expose) });
    },
  );
  const rulesError = (v: {
    kind: string;
    value: number;
    cap: number | null;
    starts: Date;
    expires: Date;
  }): [string, string] | null => {
    if (v.expires <= v.starts) return ['INVALID_DATES', 'Expiry must be after the start date.'];
    if (v.kind === 'percent' && v.value > 5000)
      return ['INVALID_DISCOUNT', 'Percentage cannot exceed 50%.'];
    if (v.kind === 'percent' && (v.cap ?? 10000) > 10000)
      return ['INVALID_DISCOUNT', 'Percentage discount is capped at ₹100.'];
    if (v.kind === 'fixed' && v.cap)
      return ['INVALID_DISCOUNT', 'Maximum discount is for percentage codes only.'];
    return null;
  };
  const nullableInt = {
    anyOf: [{ type: 'null' }, { type: 'integer', minimum: 1, maximum: 2147483647 }],
  } as const;
  const nullableMoney = {
    anyOf: [{ type: 'null' }, { type: 'integer', minimum: 0, maximum: 2147483647 }],
  } as const;
  const nullableDate = {
    anyOf: [{ type: 'null' }, { type: 'string', format: 'date-time' }],
  } as const;
  app.post<{
    Body: {
      code?: string;
      kind: 'fixed' | 'percent';
      value: number;
      maxDiscountPaise?: number | null;
      minimumSubtotalPaise?: number | null;
      useScope?: 'global_once' | 'once_per_customer';
      startsAt?: string | null;
      expiresAt?: string | null;
      customFields?: Record<string, string>;
    };
  }>(
    '/api/admin/vouchers',
    {
      schema: {
        tags: ['Admin vouchers'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'value'],
          properties: {
            code: { type: 'string', pattern: '^[A-Za-z0-9-]{4,32}$' },
            kind: { type: 'string', enum: ['fixed', 'percent'] },
            value: { type: 'integer', minimum: 1, maximum: 2147483647 },
            maxDiscountPaise: nullableInt,
            minimumSubtotalPaise: nullableMoney,
            useScope: { type: 'string', enum: ['global_once', 'once_per_customer'] },
            startsAt: nullableDate,
            expiresAt: nullableDate,
            customFields: customFieldsSchema,
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      const starts = b.startsAt ? new Date(b.startsAt) : new Date();
      const expires = b.expiresAt ? new Date(b.expiresAt) : NEVER;
      const invalid = rulesError({
        kind: b.kind,
        value: b.value,
        cap: b.maxDiscountPaise ?? null,
        starts,
        expires,
      });
      if (invalid) return fail(reply, 400, invalid[0], invalid[1]);
      let custom: Record<string, string>;
      try {
        custom = (await splitCustomFields(pool, 'vouchers', b.customFields)).set;
      } catch (error) {
        return fail(reply, 400, 'UNKNOWN_COLUMN', (error as Error).message);
      }
      const code = b.code?.toUpperCase() || `TK-${randomBytes(6).toString('hex').toUpperCase()}`;
      const id = randomUUID();
      const client = await pool.connect();
      let row: VoucherRow;
      try {
        await client.query('BEGIN');
        const inserted = await client.query<VoucherRow>(
          `INSERT INTO commerce_vouchers
        (id,code,kind,value,max_discount_paise,minimum_subtotal_paise,use_scope,starts_at,expires_at,
         created_by,custom_fields)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [
            id,
            code,
            b.kind,
            b.value,
            b.kind === 'percent' ? Math.min(b.maxDiscountPaise ?? 10000, 10000) : null,
            b.minimumSubtotalPaise ?? 0,
            b.useScope ?? 'global_once',
            starts,
            expires,
            session.user.id,
            JSON.stringify(custom),
          ],
        );
        row = inserted.rows[0];
        await writeAudit(client, session.user.id, 'voucher.created', id, request.id, {
          code,
          kind: b.kind,
          value: b.value,
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        if ((error as { code?: string }).code === '23505')
          return fail(reply, 409, 'CODE_EXISTS', 'This voucher code is already in use.');
        throw error;
      } finally {
        client.release();
      }
      return reply.code(201).send({ voucher: expose(row) });
    },
  );
  // Edits a voucher in place. Anything left out stays as it was; null clears an optional value.
  app.patch<{
    Params: { id: string };
    Body: {
      code?: string;
      kind?: 'fixed' | 'percent';
      value?: number;
      maxDiscountPaise?: number | null;
      minimumSubtotalPaise?: number | null;
      useScope?: 'global_once' | 'once_per_customer';
      startsAt?: string | null;
      expiresAt?: string | null;
      active?: boolean;
      customFields?: Record<string, string>;
    };
  }>(
    '/api/admin/vouchers/:id',
    {
      schema: {
        tags: ['Admin vouchers'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            code: { type: 'string', pattern: '^[A-Za-z0-9-]{4,32}$' },
            kind: { type: 'string', enum: ['fixed', 'percent'] },
            value: { type: 'integer', minimum: 1, maximum: 2147483647 },
            maxDiscountPaise: nullableInt,
            minimumSubtotalPaise: nullableMoney,
            useScope: { type: 'string', enum: ['global_once', 'once_per_customer'] },
            startsAt: nullableDate,
            expiresAt: nullableDate,
            active: { type: 'boolean' },
            customFields: customFieldsSchema,
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query<VoucherRow>(
          `SELECT v.*,(SELECT count(*) FROM commerce_voucher_redemptions r
                        WHERE r.voucher_id=v.id)::integer AS redemptions
             FROM commerce_vouchers v WHERE v.id=$1 FOR UPDATE`,
          [request.params.id],
        );
        if (!found.rowCount) {
          await client.query('ROLLBACK');
          return fail(reply, 404, 'VOUCHER_NOT_FOUND', 'Voucher not found.');
        }
        const current = found.rows[0];
        const code = b.code ? b.code.toUpperCase() : current.code;
        if (code !== current.code && (current.redemptions ?? 0) > 0) {
          await client.query('ROLLBACK');
          return fail(
            reply,
            409,
            'CODE_IN_USE',
            'This code has been used, so it cannot be renamed. Disable it and add a new one.',
          );
        }
        const kind = b.kind ?? current.kind;
        const value = b.value ?? current.value;
        const starts =
          b.startsAt === undefined ? current.starts_at : new Date(b.startsAt ?? Date.now());
        const expires =
          b.expiresAt === undefined
            ? current.expires_at
            : b.expiresAt
              ? new Date(b.expiresAt)
              : NEVER;
        let cap =
          b.maxDiscountPaise === undefined ? current.max_discount_paise : b.maxDiscountPaise;
        if (kind === 'fixed') cap = null;
        else if (cap === null || cap === undefined) cap = 10000;
        const invalid = rulesError({ kind, value, cap, starts, expires });
        if (invalid) {
          await client.query('ROLLBACK');
          return fail(reply, 400, invalid[0], invalid[1]);
        }
        const { set, clear } = await splitCustomFields(client, 'vouchers', b.customFields);
        const updated = await client.query<VoucherRow>(
          `UPDATE commerce_vouchers SET code=$2,kind=$3,value=$4,max_discount_paise=$5,
             minimum_subtotal_paise=$6,use_scope=$7,starts_at=$8,expires_at=$9,active=$10,
             custom_fields=(custom_fields - $11::text[]) || $12::jsonb
           WHERE id=$1 RETURNING *`,
          [
            request.params.id,
            code,
            kind,
            value,
            cap,
            b.minimumSubtotalPaise === undefined
              ? current.minimum_subtotal_paise
              : (b.minimumSubtotalPaise ?? 0),
            b.useScope ?? current.use_scope,
            starts,
            expires,
            b.active ?? current.active,
            clear,
            JSON.stringify(set),
          ],
        );
        await writeAudit(
          client,
          session.user.id,
          'voucher.updated',
          request.params.id,
          request.id,
          {
            code: current.code,
            changes: { ...b, customFields: undefined },
            set,
            clear,
          },
        );
        await client.query('COMMIT');
        return { voucher: expose({ ...updated.rows[0], redemptions: current.redemptions }) };
      } catch (error) {
        await client.query('ROLLBACK');
        if ((error as { code?: string }).code === '23505')
          return fail(reply, 409, 'CODE_EXISTS', 'This voucher code is already in use.');
        const known = error as Error & { httpStatus?: number };
        if (known.httpStatus) return fail(reply, known.httpStatus, 'UNKNOWN_COLUMN', known.message);
        throw error;
      } finally {
        client.release();
      }
    },
  );
  // A voucher that has never been used can be deleted; a used one is history, so it is disabled.
  app.delete<{ Params: { id: string } }>(
    '/api/admin/vouchers/:id',
    { schema: { tags: ['Admin vouchers'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query<VoucherRow>(
          'SELECT * FROM commerce_vouchers WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!found.rowCount) {
          await client.query('ROLLBACK');
          return fail(reply, 404, 'VOUCHER_NOT_FOUND', 'Voucher not found.');
        }
        const used = await client.query(
          'SELECT 1 FROM commerce_voucher_redemptions WHERE voucher_id=$1 LIMIT 1',
          [request.params.id],
        );
        if (used.rowCount) {
          await client.query('ROLLBACK');
          return fail(
            reply,
            409,
            'VOUCHER_USED',
            'This voucher has been used on an order, so it is kept for the records. Disable it instead.',
          );
        }
        await client.query('DELETE FROM commerce_vouchers WHERE id=$1', [request.params.id]);
        await writeAudit(
          client,
          session.user.id,
          'voucher.deleted',
          request.params.id,
          request.id,
          {
            code: found.rows[0].code,
          },
        );
        await client.query('COMMIT');
        return { deleted: true };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/admin/vouchers/:id/disable',
    {
      schema: {
        tags: ['Admin vouchers'],
        params: idParams,
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const client = await pool.connect();
      let row: VoucherRow | undefined;
      try {
        await client.query('BEGIN');
        const result = await client.query<VoucherRow>(
          `UPDATE commerce_vouchers SET active=false
        WHERE id=$1 RETURNING *`,
          [request.params.id],
        );
        row = result.rows[0];
        if (row)
          await client.query(
            `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id)
        VALUES($1,$2,'voucher.disabled',$3,$4)`,
            [randomUUID(), session.user.id, request.params.id, request.id],
          );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return row
        ? { voucher: expose(row) }
        : fail(reply, 404, 'VOUCHER_NOT_FOUND', 'Voucher not found.');
    },
  );
  app.post<{ Body: { code: string; items: { productId: string; quantity: number }[] } }>(
    '/api/vouchers/preview',
    {
      schema: {
        tags: ['Vouchers'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['code', 'items'],
          properties: {
            code: { type: 'string', pattern: '^[A-Za-z0-9-]{4,32}$' },
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 20,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['productId', 'quantity'],
                properties: {
                  productId: { type: 'string', format: 'uuid' },
                  quantity: { type: 'integer', minimum: 1, maximum: 100 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
      if (!session) return reply;
      const ids = request.body.items.map((item) => item.productId);
      if (new Set(ids).size !== ids.length)
        return fail(reply, 400, 'DUPLICATE_PRODUCT', 'List each product once.');
      const voucher = await pool.query<VoucherRow>(
        `SELECT * FROM commerce_vouchers
      WHERE code=$1 AND active=true AND starts_at<=now() AND expires_at>now()`,
        [request.body.code.toUpperCase()],
      );
      if (!voucher.rowCount)
        return fail(reply, 404, 'VOUCHER_UNAVAILABLE', 'This code is not available.');
      const v = voucher.rows[0];
      const redeemed = await pool.query<{ any_use: boolean; customer_use: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM commerce_voucher_redemptions WHERE voucher_id=$1) AS any_use,
          EXISTS(SELECT 1 FROM commerce_voucher_redemptions
            WHERE voucher_id=$1 AND customer_id=$2) AS customer_use`,
        [v.id, session.user.id],
      );
      if (
        (v.use_scope === 'global_once' && redeemed.rows[0].any_use) ||
        redeemed.rows[0].customer_use
      )
        return fail(reply, 409, 'VOUCHER_USED', 'This code has already been used.');
      const products = await pool.query<{ id: string; price_paise: number; available: number }>(
        `SELECT id,price_paise,available FROM catalogue_products WHERE id=ANY($1::uuid[])
        AND published_at IS NOT NULL`,
        [ids],
      );
      if (products.rows.length !== ids.length)
        return fail(reply, 409, 'PRODUCT_UNAVAILABLE', 'A product is no longer available.');
      const byId = new Map(products.rows.map((row) => [row.id, row]));
      let subtotalPaise = 0;
      for (const item of request.body.items) {
        const p = byId.get(item.productId)!;
        if (p.available < item.quantity)
          return fail(reply, 409, 'INSUFFICIENT_STOCK', 'A product does not have enough stock.');
        subtotalPaise += p.price_paise * item.quantity;
      }
      if (subtotalPaise < v.minimum_subtotal_paise)
        return fail(reply, 409, 'MINIMUM_NOT_MET', 'This order does not reach the code minimum.');
      const raw = v.kind === 'fixed' ? v.value : Math.floor((subtotalPaise * v.value) / 10000);
      const discountPaise = Math.min(subtotalPaise, raw, v.max_discount_paise ?? 2147483647);
      return reply.header('Cache-Control', 'no-store').send({
        code: v.code,
        discountPaise,
        subtotalPaise,
        quoteOnly: true,
        useScope: v.use_scope,
      });
    },
  );
}
