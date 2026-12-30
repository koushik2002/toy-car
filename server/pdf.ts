import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

/**
 * A small A4 PDF writer for reports and invoices: headings, label/value lines and tables that
 * flow onto new pages. It uses the standard PDF fonts, which have no rupee sign, so amounts are
 * written "Rs. 1,234.00".
 */
export const rupees = (paise: number | null | undefined) =>
  paise === null || paise === undefined
    ? '-'
    : `Rs. ${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Text the standard fonts can draw: the rupee sign becomes "Rs.", anything else unknown "?". */
export function printable(text: unknown) {
  return String(text ?? '')
    .replace(/₹\s?/g, 'Rs. ')
    .replace(/[−–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7E\u00A0-\u00FF•·×]/g, '?');
}

export type Column = { title: string; width: number; align?: 'left' | 'right' };

export class PdfWriter {
  private constructor(
    private doc: PDFDocument,
    private regular: PDFFont,
    private bold: PDFFont,
    private footer: string,
  ) {}
  private page!: PDFPage;
  private y = 0;
  readonly margin = 40;
  readonly width = 595.28;
  readonly height = 841.89;

  static async create(title: string, footer: string) {
    const doc = await PDFDocument.create();
    doc.setTitle(printable(title));
    doc.setProducer('Tiny Kars');
    const writer = new PdfWriter(
      doc,
      await doc.embedFont(StandardFonts.Helvetica),
      await doc.embedFont(StandardFonts.HelveticaBold),
      printable(footer),
    );
    writer.newPage();
    return writer;
  }

  private newPage() {
    this.page = this.doc.addPage([this.width, this.height]);
    this.y = this.height - this.margin;
  }
  private room(needed: number) {
    if (this.y - needed < this.margin + 20) this.newPage();
  }
  /** Cuts text to fit a width, ending in "..." when it is cut. */
  private fit(text: string, width: number, font: PDFFont, size: number) {
    let value = printable(text);
    if (font.widthOfTextAtSize(value, size) <= width) return value;
    while (value.length > 1 && font.widthOfTextAtSize(`${value}...`, size) > width)
      value = value.slice(0, -1);
    return `${value}...`;
  }

  heading(text: string, size = 18) {
    this.room(size + 10);
    this.page.drawText(printable(text), {
      x: this.margin,
      y: this.y - size,
      size,
      font: this.bold,
    });
    this.y -= size + 10;
  }
  text(text: string, options: { size?: number; bold?: boolean; gap?: number } = {}) {
    const size = options.size ?? 10;
    this.room(size + 4);
    this.page.drawText(this.fit(text, this.width - this.margin * 2, this.regular, size), {
      x: this.margin,
      y: this.y - size,
      size,
      font: options.bold ? this.bold : this.regular,
      color: rgb(0.1, 0.13, 0.18),
    });
    this.y -= size + (options.gap ?? 4);
  }
  /** Wrap user-entered bill details instead of truncating terms or addresses. */
  paragraph(value: string, options: { size?: number; bold?: boolean } = {}) {
    if (!value.trim()) return;
    const font = options.bold ? this.bold : this.regular;
    const width = this.width - this.margin * 2;
    for (const line of value.split(/\r?\n/)) {
      let rest = printable(line.trim());
      while (rest) {
        let end = rest.length;
        while (end > 1 && font.widthOfTextAtSize(rest.slice(0, end), options.size ?? 10) > width)
          end--;
        if (end < rest.length && rest.lastIndexOf(' ', end) > 0) end = rest.lastIndexOf(' ', end);
        this.text(rest.slice(0, end), options);
        rest = rest.slice(end).trimStart();
      }
    }
  }
  /** Label on the left, value on the right, for totals. */
  pairs(rows: [string, string][], options: { boldLast?: boolean } = {}) {
    const x = this.width - this.margin - 240;
    rows.forEach(([label, value], index) => {
      this.room(16);
      const bold = options.boldLast && index === rows.length - 1;
      const font = bold ? this.bold : this.regular;
      this.page.drawText(printable(label), { x, y: this.y - 11, size: 10, font });
      const text = printable(value);
      this.page.drawText(text, {
        x: this.width - this.margin - font.widthOfTextAtSize(text, 10),
        y: this.y - 11,
        size: 10,
        font,
      });
      this.y -= 16;
    });
  }
  space(points = 10) {
    this.y -= points;
  }
  table(columns: Column[], rows: string[][]) {
    const total = columns.reduce((sum, column) => sum + column.width, 0);
    const scale = (this.width - this.margin * 2) / total;
    const widths = columns.map((column) => column.width * scale);
    const drawRow = (cells: string[], header: boolean) => {
      this.room(16);
      let x = this.margin;
      const font = header ? this.bold : this.regular;
      const size = header ? 8 : 8.5;
      if (header)
        this.page.drawRectangle({
          x: this.margin,
          y: this.y - 14,
          width: this.width - this.margin * 2,
          height: 15,
          color: rgb(0.93, 0.94, 0.96),
        });
      cells.forEach((cell, index) => {
        const width = widths[index] - 6;
        const text = this.fit(cell, width, font, size);
        const offset =
          columns[index].align === 'right' ? width - font.widthOfTextAtSize(text, size) : 0;
        this.page.drawText(text, { x: x + 3 + offset, y: this.y - 10.5, size, font });
        x += widths[index];
      });
      this.y -= 15;
      if (!header)
        this.page.drawLine({
          start: { x: this.margin, y: this.y + 1 },
          end: { x: this.width - this.margin, y: this.y + 1 },
          thickness: 0.3,
          color: rgb(0.85, 0.87, 0.9),
        });
    };
    drawRow(
      columns.map((column) => column.title),
      true,
    );
    for (const row of rows) {
      // A table that runs onto a new page repeats its heading row.
      if (this.y - 16 < this.margin + 20) {
        this.newPage();
        drawRow(
          columns.map((column) => column.title),
          true,
        );
      }
      drawRow(row, false);
    }
  }

  async saveBytes() {
    const pages = this.doc.getPages();
    pages.forEach((page, index) => {
      const text = `${this.footer} · Page ${index + 1} of ${pages.length}`;
      page.drawText(text, {
        x: this.margin,
        y: 22,
        size: 7.5,
        font: this.regular,
        color: rgb(0.45, 0.5, 0.56),
      });
    });
    return this.doc.save();
  }

  async save() {
    return Buffer.from(await this.saveBytes());
  }
}
