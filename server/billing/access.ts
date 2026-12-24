import type { FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';

type Db = Pick<Pool | PoolClient, 'query'>;

/**
 * Who may open or edit which bill.
 *  - super_admin: every invoice, any date.
 *  - admin / seller: any counter or event invoice whose bill date is today's calendar date in
 *    India, whoever made it (a seller never sees online-order invoices).
 *    "Today" is always taken from the database clock, never from the browser.
 *  - everybody else (delivery staff, customers): no billing access at all.
 */
export const SUPER_ONLY_DATE_MESSAGE =
  'Only the super admin can open or change a bill from an earlier date.';

export const todayIstSql = "(now() AT TIME ZONE 'Asia/Kolkata')::date";

export async function todayIst(db: Db) {
  const { rows } = await db.query<{ today: string }>(
    `SELECT to_char(${todayIstSql},'YYYY-MM-DD') AS today`,
  );
  return rows[0].today;
}

export type InvoiceAccess = {
  id: string;
  channel: 'online' | 'offline';
  created_by: string;
  event_id: string | null;
  bill_date: string;
  is_today: boolean;
};

export async function loadInvoiceAccess(db: Db, id: string) {
  const { rows } = await db.query<InvoiceAccess>(
    `SELECT id,channel,created_by,event_id,to_char(bill_date,'YYYY-MM-DD') AS bill_date,
       bill_date=${todayIstSql} AS is_today FROM billing_invoices WHERE id=$1`,
    [id],
  );
  return rows[0] ?? null;
}

type Reject = (status: number, code: string, message: string) => unknown;

/**
 * Applies the rules above. Returns the access row when the caller may proceed, otherwise sends
 * a 404 / 403 through `reject` and returns null.
 */
export async function guardInvoice(
  db: Db,
  role: string,
  userId: string,
  id: string,
  reject: Reject,
) {
  const access = await loadInvoiceAccess(db, id);
  if (!access) {
    reject(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
    return null;
  }
  // The date rule comes first, so an older bill is a 403 for everyone but the super admin.
  if (role !== 'super_admin' && !access.is_today) {
    reject(403, 'INVOICE_DATE_LOCKED', SUPER_ONLY_DATE_MESSAGE);
    return null;
  }
  if (role === 'seller' && access.channel !== 'offline') {
    reject(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
    return null;
  }
  return access;
}

export function rejectWith(reply: FastifyReply): Reject {
  return (status, code, message) =>
    reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

export const invoiceNumberPattern = '^[A-Za-z0-9][A-Za-z0-9/_.-]{0,39}$';
export const lineCustomFields = {
  type: 'object',
  maxProperties: 30,
  additionalProperties: { type: 'string', maxLength: 500 },
} as const;
export const cleanCustomFields = (fields: Record<string, string> | undefined) =>
  Object.fromEntries(
    Object.entries(fields ?? {})
      .map(([key, value]) => [key, String(value).trim()])
      .filter(([, value]) => value !== ''),
  );
