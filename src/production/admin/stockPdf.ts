import { PdfWriter } from '../../../server/pdf';

async function download(pdf: PdfWriter, name: string) {
  const bytes = await pdf.saveBytes();
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export async function stockReport(
  title: string,
  columns: [string, number][],
  rows: string[][],
  summary: string,
) {
  const date = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const pdf = await PdfWriter.create(title, `Tiny Kars · ${title} · ${date}`);
  pdf.heading(`Tiny Kars / ${title}`);
  pdf.text(summary);
  pdf.space();
  pdf.table(
    columns.map(([title, width]) => ({ title, width })),
    rows,
  );
  await download(pdf, `tiny-kars-${title.toLowerCase().replaceAll(' ', '-')}-${date}.pdf`);
}

export async function sampleInvoice(rows: string[][]) {
  const pdf = await PdfWriter.create(
    'Sample supplier invoice',
    'Tiny Kars · Sample invoice for training only',
  );
  pdf.heading('Tiny Kars / Sample supplier invoice');
  pdf.text('Supplier');
  pdf.text('Sample Diecast Supply', { bold: true });
  pdf.text('Invoice no. SAMPLE-001');
  pdf.text('Date 2026-12-01');
  pdf.space();
  pdf.table(
    [
      { title: 'Description', width: 230 },
      { title: 'Qty', width: 48 },
      { title: 'Rate', width: 70 },
      { title: 'GST', width: 55 },
      { title: 'Amount', width: 82 },
    ],
    rows,
  );
  pdf.space();
  pdf.pairs(
    [
      ['Subtotal', '600.00'],
      ['IGST', '30.00'],
      ['Shipping', '30.00'],
      ['Grand total', '660.00'],
    ],
    { boldLast: true },
  );
  pdf.space(24);
  pdf.heading('How to prepare your PDF', 13);
  pdf.text(
    'Use selectable text. Put one model on each line with its quantity and line amount in INR.',
  );
  pdf.text('Amount is quantity times unit rate after discounts, before GST and shipping.');
  pdf.text(
    'This example creates three rows. Enter sticker prices and leave SKU as New for automatic barcodes.',
  );
  pdf.text('Use your own invoice for real stock. Saving creates stock records.', { bold: true });
  await download(pdf, 'tiny-kars-sample-invoice.pdf');
}
