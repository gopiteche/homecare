/**
 * One report result → PDF (pdfkit), Excel (exceljs) or CSV. All three use the same cell
 * formatting, so a printed report matches the screen. Cells typed by people are guarded against
 * spreadsheet formula injection. The built-in PDF fonts cannot draw Tamil or ₹, so the PDF shows
 * "Rs." and drops characters it cannot draw (Excel and CSV keep them).
 */
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { istDay } from '../workforceService.js';

const IST = 330 * 60_000;
const rupees = (p) => (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const istTime = (d) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 16).replace('T', ' ');

/** Display text for one cell (screen, CSV and PDF). */
export function cellText(v, type) {
  if (v === undefined || v === null || v === '') return '';
  switch (type) {
    case 'money': return rupees(v);
    case 'pct': return `${v}%`;
    case 'mins': return `${Math.floor(v / 60)}h ${String(Math.round(v % 60)).padStart(2, '0')}m`;
    case 'date': return istDay(v);
    case 'datetime': return istTime(v);
    default: return String(v);
  }
}
const summaryText = (v) => (v && typeof v === 'object' && 'money' in v ? `Rs. ${rupees(v.money)}` : String(v));

const guard = (s) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
const csvCell = (s) => {
  const g = guard(String(s ?? ''));
  return /[",\n\r]/.test(g) ? `"${g.replace(/"/g, '""')}"` : g;
};

export function toCsv({ columns, rows }) {
  const head = columns.map(([, label, type]) => csvCell(type === 'money' ? `${label} (Rs.)` : label));
  // CSV keeps raw numbers for money and minutes so it adds up in a spreadsheet.
  const val = (v, type) => (type === 'money' ? (v == null ? '' : (v / 100).toFixed(2)) : type === 'mins' ? (v ?? '') : cellText(v, type));
  return `\uFEFF${[head.join(','), ...rows.map((r) => columns.map(([k, , t]) => csvCell(val(r[k], t))).join(','))].join('\r\n')}\r\n`;
}

export async function toXlsx(meta, { columns, rows, summary = [], notes = [] }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = meta.org;
  const ws = wb.addWorksheet(meta.title.slice(0, 31).replace(/[\\/*?:[\]]/g, ' '));
  ws.addRow([meta.title]).font = { bold: true, size: 14 };
  ws.addRow([meta.subtitle]);
  ws.addRow([]);
  const header = ws.addRow(columns.map(([, label, type]) => (type === 'money' ? `${label} (Rs.)` : type === 'mins' ? `${label} (min)` : label)));
  header.font = { bold: true };
  header.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } }; });
  ws.views = [{ state: 'frozen', ySplit: 4 }];
  for (const r of rows) {
    ws.addRow(columns.map(([k, , t]) => {
      const v = r[k];
      if (v === undefined || v === null) return null;
      if (t === 'money') return v / 100;
      if (t === 'datetime' || t === 'date') return cellText(v, t);
      if (typeof v === 'string') return guard(v);
      return v;
    }));
  }
  columns.forEach(([, label, t], i) => {
    const col = ws.getColumn(i + 1);
    col.width = t === 'code' ? 4.5 : Math.min(40, Math.max(6, label.length + 2, t === 'text' ? 16 : 10));
    if (t === 'money') col.numFmt = '#,##0.00';
  });
  if (summary.length || notes.length) ws.addRow([]);
  for (const [k, v] of summary) ws.addRow([guard(String(k)), summaryText(v)]);
  for (const n of notes) ws.addRow([n]).font = { italic: true, color: { argb: 'FF666666' } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const safe = (s) => String(s ?? '').replace(/[₹]/g, 'Rs.').replace(/[–—−]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '');

export function toPdf(meta, { columns, rows, summary = [], notes = [], landscape }) {
  return new Promise((resolve, reject) => {
    const wide = landscape || columns.length > 7;
    const doc = new PDFDocument({ size: 'A4', layout: wide ? 'landscape' : 'portrait', margin: 32, bufferPages: true, info: { Title: safe(meta.title), Author: safe(meta.org) } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 32;
    const W = doc.page.width - 64;
    const bottom = doc.page.height - 48;
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#0B2A4A').text(safe(meta.org), left, 32);
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#111').text(safe(meta.title));
    doc.font('Helvetica').fontSize(9).fillColor('#555').text(safe(meta.subtitle));
    doc.moveDown(0.6);

    if (summary.length) {
      doc.fontSize(9);
      for (const [k, v] of summary) doc.font('Helvetica').fillColor('#555').text(`${safe(k)}: `, { continued: true }).font('Helvetica-Bold').fillColor('#111').text(safe(summaryText(v)));
      doc.moveDown(0.6);
    }

    // Column widths: text columns get three shares, numbers one; font shrinks with many columns.
    const fs = columns.length > 30 ? 5.5 : columns.length > 14 ? 6.5 : columns.length > 9 ? 7.5 : 8.5;
    const shares = columns.map(([, , t]) => (t === 'text' ? 3 : t === 'datetime' ? 2.2 : t === 'code' ? 0.6 : 1.2));
    const unit = W / shares.reduce((a, b) => a + b, 0);
    const widths = shares.map((s) => s * unit);
    let edge = left;
    const xs = widths.map((w) => { const x = edge; edge += w; return x; });
    const right = (t) => ['int', 'num', 'pct', 'money', 'mins'].includes(t);

    const rowHeight = (cells) => Math.max(fs + 5, ...cells.map((c, i) => doc.heightOfString(c, { width: widths[i] - 4 }) + 4));
    const drawRow = (cells, { bold, shade } = {}) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs);
      const h = rowHeight(cells);
      if (doc.y + h > bottom) { doc.addPage(); doc.y = 32; if (!bold) drawHeader(); }
      const y = doc.y;
      if (shade) doc.rect(left, y, W, h).fill(shade);
      doc.fillColor('#111');
      cells.forEach((c, i) => doc.text(c, xs[i] + 1, y + 2, { width: widths[i] - 2, align: right(columns[i][2]) ? 'right' : columns[i][2] === 'code' ? 'center' : 'left', lineBreak: true }));
      doc.moveTo(left, y + h).lineTo(left + W, y + h).lineWidth(0.3).strokeColor('#D5DCE4').stroke();
      doc.y = y + h;
    };
    const head = columns.map(([, label]) => safe(label));
    const drawHeader = () => drawRow(head, { bold: true, shade: '#E8EEF5' });
    drawHeader();
    if (!rows.length) drawRow(columns.map((_, i) => (i ? '' : 'Nothing to show for these filters.')));
    rows.forEach((r, n) => drawRow(columns.map(([k, , t]) => safe(cellText(r[k], t))), { shade: n % 2 ? '#F7F9FB' : null }));

    if (notes.length) {
      doc.moveDown(0.8);
      doc.font('Helvetica-Oblique').fontSize(8).fillColor('#555');
      for (const n of notes) doc.text(safe(n), left, doc.y, { width: W });
    }
    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0; // the footer sits in the margin; stop pdfkit adding a page
      doc.font('Helvetica').fontSize(7).fillColor('#888').text(`${safe(meta.footer)}   Page ${i + 1} of ${pages.count}`, left, doc.page.height - 30, { width: W, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}
