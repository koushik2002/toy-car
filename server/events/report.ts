import type { FastifyInstance } from '../http/framework.js';
import type { Db } from '../db/d1.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { PdfWriter, rupees } from '../pdf.js';

export type ReportPiece = {
  code: string;
  name: string;
  brand: string;
  purchasePricePaise: number | null;
  stickerPricePaise: number | null;
  piecesTotal: number;
  /** Cars sold at this event (a whole piece counts as all of its cars). */
  carsSold: number;
  soldPaise: number | null;
  costPaise: number | null;
  profitPaise: number | null;
  outcome: 'sold' | 'part_sold' | 'returned' | 'at_event' | 'removed';
  bills: string | null;
};

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A stored UTC timestamp in India time, as "27 Dec 2026, 04:29 PM" (India has no daylight saving). */
export function indiaTime(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(new Date(String(value)).getTime() + 330 * 60000);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const hours = date.getUTCHours();
  return `${pad(date.getUTCDate())} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${pad(hours % 12 || 12)}:${pad(date.getUTCMinutes())} ${hours < 12 ? 'AM' : 'PM'}`;
}

/**
 * Everything about one event, from its records: each piece taken (sold here, returned, still at
 * the stall, or removed), what it sold for and its profit, and the payments taken. Sales on
 * cancelled bills do not count. Sold amounts are after discounts and before GST; the payments
 * include GST.
 */
export async function loadEventReport(pool: Db, eventId: string) {
  const event = await pool.query<Record<string, unknown>>(
    'SELECT id,name,venue,status,auto_closed,starts_at,ends_at,closed_at FROM events WHERE id=$1',
    [eventId],
  );
  if (!event.rowCount) return null;
  const valid = `bi.event_id=$1 AND NOT EXISTS (SELECT 1 FROM billing_invoice_corrections c
      WHERE c.invoice_id=bi.id AND c.kind='void_notice')`;
  const pieces = await pool.query<Record<string, unknown>>(
    `WITH sales AS (
       SELECT iu.unit_id,
         sum(COALESCE(iu.net_paise, it.unit_price_paise*it.quantity - it.discount_paise)) AS sold,
         sum(COALESCE(iu.pieces, u.pieces_total)) AS cars,
         -- SQLite's DISTINCT group_concat takes no separator; invoice numbers have no commas.
         replace(group_concat(DISTINCT bi.invoice_number), ',', ', ') AS bills
         FROM billing_invoice_item_units iu
         JOIN billing_invoice_items it ON it.id=iu.invoice_item_id
         JOIN billing_invoices bi ON bi.id=it.invoice_id
         JOIN inventory_units u ON u.id=iu.unit_id
        WHERE ${valid}
        GROUP BY iu.unit_id
     ), taken AS (
       SELECT unit_id FROM event_movements WHERE event_id=$1 AND kind='out' AND unit_id IS NOT NULL
       UNION SELECT unit_id FROM sales
       UNION SELECT id FROM inventory_units WHERE event_id=$1
     )
     SELECT u.code,p.name,p.brand,u.purchase_price_paise,u.sticker_price_paise,u.pieces_total,
            u.state,u.event_id,s.sold,s.cars,s.bills
       FROM taken t JOIN inventory_units u ON u.id=t.unit_id
       JOIN catalogue_products p ON p.id=u.product_id
       LEFT JOIN sales s ON s.unit_id=u.id
      ORDER BY p.name,u.code`,
    [eventId],
  );
  const payments = await pool.query<{ method: string; amount: string }>(
    `SELECT pm.method,sum(pm.amount_paise) AS amount FROM billing_invoice_payments pm
       JOIN billing_invoices bi ON bi.id=pm.invoice_id WHERE ${valid}
      GROUP BY pm.method ORDER BY pm.method`,
    [eventId],
  );
  const bills = await pool.query<{ bills: string; collected: string; tax: string }>(
    `SELECT count(*) AS bills,COALESCE(sum(total_paise),0) AS collected,
            COALESCE(sum(tax_paise),0) AS tax
       FROM billing_invoices bi WHERE ${valid}`,
    [eventId],
  );

  const rows: ReportPiece[] = pieces.rows.map((row) => {
    const total = Number(row.pieces_total);
    const cars = Number(row.cars ?? 0);
    const sold = row.sold === null ? null : Number(row.sold);
    const purchase = row.purchase_price_paise as number | null;
    // A set that sold some of its cars here carries that share of its cost.
    const cost =
      sold === null || purchase === null
        ? null
        : Math.round((purchase * Math.min(cars, total)) / total);
    const outcome: ReportPiece['outcome'] =
      sold !== null
        ? cars >= total
          ? 'sold'
          : 'part_sold'
        : row.state === 'quarantine'
          ? 'removed'
          : row.event_id === eventId && row.state === 'available'
            ? 'at_event'
            : 'returned';
    return {
      code: row.code as string,
      name: row.name as string,
      brand: row.brand as string,
      purchasePricePaise: purchase,
      stickerPricePaise: row.sticker_price_paise as number | null,
      piecesTotal: total,
      carsSold: cars,
      soldPaise: sold,
      costPaise: cost,
      profitPaise: sold !== null && cost !== null ? sold - cost : null,
      outcome,
      bills: (row.bills as string | null) ?? null,
    };
  });
  const count = (outcome: ReportPiece['outcome']) =>
    rows.filter((r) => r.outcome === outcome).length;
  const sum = (pick: (row: ReportPiece) => number | null) =>
    rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
  const e = event.rows[0];
  return {
    event: {
      id: e.id as string,
      name: e.name as string,
      venue: e.venue as string,
      status: e.status as string,
      autoClosed: Boolean(e.auto_closed),
      starts: indiaTime(e.starts_at) as string,
      ends: indiaTime(e.ends_at) as string,
      closed: indiaTime(e.closed_at),
    },
    totals: {
      piecesTaken: rows.length,
      piecesSold: count('sold'),
      setsPartSold: count('part_sold'),
      returned: count('returned'),
      atEvent: count('at_event'),
      removed: count('removed'),
      soldPaise: sum((row) => row.soldPaise),
      costPaise: sum((row) => row.costPaise),
      profitPaise: sum((row) => row.profitPaise),
      bills: Number(bills.rows[0].bills),
      collectedPaise: Number(bills.rows[0].collected),
      taxPaise: Number(bills.rows[0].tax),
    },
    payments: payments.rows.map((row) => ({ method: row.method, amountPaise: Number(row.amount) })),
    pieces: rows,
  };
}

const outcomeWords: Record<ReportPiece['outcome'], string> = {
  sold: 'Sold',
  part_sold: 'Some cars sold',
  returned: 'Back on website',
  at_event: 'At the event',
  removed: 'Removed',
};
const methodWords: Record<string, string> = {
  cash: 'Cash',
  upi: 'UPI',
  card: 'Card',
  bank_transfer: 'Bank transfer',
};

export async function eventReportPdf(
  report: NonNullable<Awaited<ReturnType<typeof loadEventReport>>>,
) {
  const { event, totals } = report;
  const pdf = await PdfWriter.create(
    `Event report - ${event.name}`,
    `Tiny Kars event report · ${event.name}`,
  );
  pdf.heading('TINY KARS · EVENT REPORT', 16);
  pdf.text(event.name, { size: 13, bold: true });
  if (event.venue) pdf.text(event.venue);
  pdf.text(`${event.starts} to ${event.ends}`);
  pdf.text(
    event.status === 'closed'
      ? `Ended ${event.closed ?? ''}${event.autoClosed ? ' (automatically at its end time)' : ''}. Unsold pieces went back on the website.`
      : 'Still running: figures so far.',
    { gap: 12 },
  );
  pdf.pairs(
    [
      ['Pieces taken', String(totals.piecesTaken)],
      ['Pieces sold', String(totals.piecesSold)],
      ...(totals.setsPartSold
        ? ([['Sets with some cars sold', String(totals.setsPartSold)]] as [string, string][])
        : []),
      ['Back on the website', String(totals.returned)],
      ...(totals.atEvent
        ? ([['Still at the event', String(totals.atEvent)]] as [string, string][])
        : []),
      ...(totals.removed
        ? ([['Removed (damaged or missing)', String(totals.removed)]] as [string, string][])
        : []),
      ['Bills', String(totals.bills)],
      ['Sales (after discount, before GST)', rupees(totals.soldPaise)],
      ['Purchase cost of what sold', rupees(totals.costPaise)],
      ['Profit', rupees(totals.profitPaise)],
    ],
    { boldLast: true },
  );
  pdf.space(6);
  pdf.text('PAYMENTS TAKEN', { bold: true, size: 11 });
  pdf.pairs(
    [
      ...report.payments.map(
        (payment) =>
          [methodWords[payment.method] ?? payment.method, rupees(payment.amountPaise)] as [
            string,
            string,
          ],
      ),
      ...(totals.taxPaise
        ? ([['of which GST', rupees(totals.taxPaise)]] as [string, string][])
        : []),
      ['Total collected', rupees(totals.collectedPaise)],
    ],
    { boldLast: true },
  );
  pdf.space(10);
  pdf.text('EVERY PIECE', { bold: true, size: 11, gap: 6 });
  pdf.table(
    [
      { title: 'SKU', width: 52 },
      { title: 'Product', width: 128 },
      { title: 'Purchase', width: 62, align: 'right' },
      { title: 'Sticker', width: 62, align: 'right' },
      { title: 'Sold for', width: 62, align: 'right' },
      { title: 'Profit', width: 58, align: 'right' },
      { title: 'Result', width: 78 },
      { title: 'Bill', width: 92 },
    ],
    report.pieces.map((piece) => [
      piece.code,
      piece.piecesTotal > 1 ? `${piece.name} (set of ${piece.piecesTotal})` : piece.name,
      rupees(piece.purchasePricePaise),
      rupees(piece.stickerPricePaise),
      piece.soldPaise === null ? '-' : rupees(piece.soldPaise),
      piece.profitPaise === null ? '-' : rupees(piece.profitPaise),
      piece.outcome === 'part_sold'
        ? `${piece.carsSold} of ${piece.piecesTotal} cars sold`
        : outcomeWords[piece.outcome],
      piece.bills ?? '',
    ]),
  );
  return pdf.save();
}

export function registerEventReportRoutes(app: FastifyInstance, pool: Db, auth: IdentityConfig) {
  const params = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  } as const;
  app.get<{ Params: { id: string } }>(
    '/api/events/:id/report',
    { schema: { tags: ['Events'], params } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
        return reply;
      const report = await loadEventReport(pool, request.params.id);
      if (!report)
        return reply.code(404).send({
          error: { code: 'EVENT_NOT_FOUND', message: 'Event not found.' },
          requestId: request.id,
        });
      return reply.header('Cache-Control', 'no-store').send({ report });
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/events/:id/report.pdf',
    { schema: { tags: ['Events'], params } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
        return reply;
      const report = await loadEventReport(pool, request.params.id);
      if (!report)
        return reply.code(404).send({
          error: { code: 'EVENT_NOT_FOUND', message: 'Event not found.' },
          requestId: request.id,
        });
      const file = `tiny-kars-event-${report.event.name.replace(/[^\w-]+/g, '-').slice(0, 60)}.pdf`;
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `attachment; filename="${file}"`)
        .send(await eventReportPdf(report));
    },
  );
}
