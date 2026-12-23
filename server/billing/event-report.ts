import PDFDocument from 'pdfkit';
import type { EventReport } from './events.js';

const currency = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  currencyDisplay: 'code',
});
const dateTime = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const money = (paise: number) => currency.format(paise / 100).replace(/\s/g, ' ');

export function renderEventReport(report: EventReport) {
  const {
    event,
    stock,
    sales,
    expenses,
    cashSales,
    upiSales,
    cardSales,
    cashExpenses,
    upiExpenses,
    cashAdjustments,
    cashAdjustmentPaise,
  } = report;
  const doc = new PDFDocument({
    size: 'A4',
    margin: 48,
    info: { Title: `Tiny Kars - ${event.name ?? 'Event'}` },
  });
  const section = (title: string) => {
    if (doc.y + 75 > doc.page.height - doc.page.margins.bottom) doc.addPage();
    doc.moveDown(0.8).font('Helvetica-Bold').fontSize(14).text(title);
    doc.moveDown(0.25).font('Helvetica').fontSize(10);
  };
  doc.font('Helvetica-Bold').fontSize(20).text('Tiny Kars event report');
  doc.fontSize(16).text(event.name ?? '—');
  doc
    .font('Helvetica')
    .fontSize(10)
    .text(event.event_date ?? '—');
  doc.text(
    event.closed_at
      ? `Closed ${dateTime.format(event.closed_at)} IST`
      : 'Open event - interim report',
  );
  doc.text(`Event reference: ${event.id}`);

  section('Reconciliation');
  doc.text(`Opening cash float: ${money(event.cash_float_paise)}`);
  doc.text(`Cash sales: ${money(cashSales)}   |   Cash expenses: ${money(cashExpenses)}`);
  doc.text(`Card sales: ${money(cardSales)}`);
  doc.text(`UPI sales: ${money(upiSales)}   |   UPI expenses: ${money(upiExpenses)}`);
  doc.text(
    `Total sales: ${money(cashSales + upiSales + cardSales)}   |   Total expenses: ${money(cashExpenses + upiExpenses)}`,
  );
  doc.text(
    `Sales less event expenses: ${money(cashSales + upiSales + cardSales - cashExpenses - upiExpenses)}`,
  );
  doc.text(
    `Expected closing cash: ${money(event.cash_float_paise + cashSales - cashExpenses + cashAdjustmentPaise)}`,
  );
  for (const row of cashAdjustments) {
    doc.text(
      `${row.delta_paise > 0 ? 'Cash added' : 'Cash removed'}: ${money(Math.abs(row.delta_paise))} - ${row.reason ?? '—'}`,
    );
  }
  doc.text(`Expected net UPI: ${money(upiSales - upiExpenses)}`);
  if (event.closing) {
    doc.text(
      `Counted cash: ${money(event.closing.cashCounted)}   |   Cash difference: ${money(event.closing.cashDifference)}`,
    );
    doc.text(
      `Actual net UPI: ${money(event.closing.upiCounted)}   |   UPI difference: ${money(event.closing.upiDifference)}`,
    );
    if (event.closing.cardCounted !== undefined)
      doc.text(
        `Actual card: ${money(event.closing.cardCounted)} | Card difference: ${money(event.closing.cardDifference ?? 0)}`,
      );
    if (event.closing.note) doc.text(`Closing note: ${event.closing.note}`);
    if (event.closing.missingReason)
      doc.text(`Missing stock reason: ${event.closing.missingReason}`);
  }

  section('Stock by product');
  if (!stock.length) doc.text('No stock reserved.');
  for (const item of stock) {
    doc.text(`${item.name} (${item.sku})`);
    const remaining = item.taken - item.sold;
    doc.text(
      `Taken: ${item.taken}   |   Sold: ${item.sold}   |   ${event.closed_at ? 'Returned' : 'Remaining'}: ${event.closing?.countedStock?.[item.product_id] ?? remaining}`,
    );
    const missing =
      event.closing?.missingUnits?.filter((unit) => unit.product_id === item.product_id) || [];
    if (missing.length)
      doc.text(`Missing ${missing.length}: ${missing.map((unit) => unit.serial_code).join(', ')}`);
  }

  section(`Sales and invoices (${sales.length})`);
  if (!sales.length) doc.text('No invoices issued.');
  for (const sale of sales) {
    if (doc.y + 65 > doc.page.height - doc.page.margins.bottom) doc.addPage();
    doc
      .font('Helvetica-Bold')
      .text(
        `${sale.invoice_number}   |   ${sale.payment_method.toUpperCase()}   |   ${money(sale.total_paise)}`,
      );
    doc
      .font('Helvetica')
      .text(`${sale.customer_name || '—'}   |   ${dateTime.format(sale.created_at)} IST`);
    for (const item of sale.items) {
      doc.text(
        `${item.name} (${item.sku}) - ${item.quantity} x ${money(item.unit_price_paise)} = ${money(item.line_total_paise)}`,
      );
    }
    doc.text(
      `Subtotal: ${money(sale.subtotal_paise)}   |   Discount: ${money(sale.discount_paise)}   |   Tax: ${money(sale.tax_paise)}   |   Shipping: ${money(sale.shipping_paise)}`,
    );
    doc.moveDown(0.5);
  }

  section(`Expenses (${expenses.length})`);
  if (!expenses.length) doc.text('No expenses recorded.');
  for (const expense of expenses) {
    doc.text(
      `${expense.description ?? '—'}   |   ${expense.method.toUpperCase()}   |   ${money(expense.amount_paise)}`,
    );
    doc.text(`${dateTime.format(expense.created_at)} IST`);
  }
  doc.end();
  return doc;
}
