/**
 * Payslip PDF (pdfkit, MIT). Made when it is asked for, from the saved payslip, so it always
 * matches what was approved. The built-in PDF fonts have no ₹ sign, so amounts show "Rs.".
 */
import PDFDocument from 'pdfkit';

const money = (p) => `Rs. ${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthLabel = (m) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
// Only characters the standard fonts can draw (names and labels are typed by people).
const safe = (s) => String(s ?? '').replace(/[₹]/g, 'Rs.').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '');

export function payslipPdf({ slip, nurse, org, run }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Payslip ${slip.month}`, Author: safe(org) } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W = doc.page.width - 96;
    doc.font('Helvetica-Bold').fontSize(18).fillColor('#0B2A4A').text(safe(org), 48, 48);
    doc.font('Helvetica').fontSize(11).fillColor('#444').text(`Payslip for ${monthLabel(slip.month)}`);
    if (run.status !== 'APPROVED' && run.status !== 'LOCKED') doc.fillColor('#B45309').font('Helvetica-Bold').text(`${run.status} - not final`);
    doc.moveDown(0.8);

    const name = safe([nurse.name?.first, nurse.name?.last].filter(Boolean).join(' '));
    const facts = [
      ['Name', name], ['Employee ID', safe(nurse.employeeId || '-')],
      ['Days in month', slip.days?.month], ['Salary days', slip.days?.salaryDays],
      ['Days employed', slip.days?.employed], ['Days worked', slip.days?.worked],
      ['Leave days', slip.days?.leave], ['Unpaid days', slip.days?.unpaid],
      ['Visits counted', `${slip.visits?.counted ?? 0}${slip.visits?.fromEarlier ? ` (incl. ${slip.visits.fromEarlier} from earlier)` : ''}`], ['Overtime', `${slip.overtimeHours || 0} h`],
    ];
    doc.fontSize(10).fillColor('#111');
    let y = doc.y;
    facts.forEach(([k, v], i) => {
      const x = 48 + (i % 2) * (W / 2);
      if (i % 2 === 0 && i) y += 16;
      doc.font('Helvetica').fillColor('#666').text(k, x, y, { width: 110 });
      doc.font('Helvetica-Bold').fillColor('#111').text(String(v ?? '-'), x + 110, y, { width: W / 2 - 115 });
    });
    y += 30;

    const table = (title, rows, total) => {
      doc.rect(48, y, W, 20).fill('#EAF2FB');
      doc.fillColor('#0B2A4A').font('Helvetica-Bold').fontSize(10).text(title, 56, y + 6);
      y += 26;
      for (const l of rows) {
        doc.font('Helvetica').fillColor('#111').text(safe(l.label), 56, y, { width: W - 150 });
        const h = doc.heightOfString(safe(l.label), { width: W - 150 });
        doc.text(money(l.amountPaise), 48 + W - 130, y, { width: 122, align: 'right' });
        if (l.note) {
          doc.fontSize(8).fillColor('#777').text(safe(l.note), 56, y + h + 1, { width: W - 150 });
          y += doc.heightOfString(safe(l.note), { width: W - 150 }) + 2;
          doc.fontSize(10);
        }
        y += h + 6;
      }
      if (!rows.length) { doc.font('Helvetica').fillColor('#777').text('None', 56, y); y += 16; }
      doc.moveTo(48, y).lineTo(48 + W, y).strokeColor('#DDD').stroke();
      y += 5;
      doc.font('Helvetica-Bold').fillColor('#111').text(`Total ${title.toLowerCase()}`, 56, y);
      doc.text(money(total), 48 + W - 130, y, { width: 122, align: 'right' });
      y += 24;
    };
    table('Earnings', slip.lines.filter((l) => l.kind === 'EARNING'), slip.grossPaise);
    table('Deductions', slip.lines.filter((l) => l.kind === 'DEDUCTION'), slip.deductionsPaise);

    doc.rect(48, y, W, 30).fill('#0B2A4A');
    doc.fillColor('#FFF').font('Helvetica-Bold').fontSize(13).text('Net pay', 60, y + 9);
    doc.text(money(slip.netPaise), 48 + W - 200, y + 9, { width: 188, align: 'right' });
    y += 40;
    if (slip.roundingPaise) {
      doc.font('Helvetica').fontSize(8).fillColor('#777').text(`Includes rounding of ${money(slip.roundingPaise)}.`, 48, y);
      y += 12;
    }
    if (slip.unpaid?.length) {
      doc.font('Helvetica').fontSize(8).fillColor('#555').text(`Unpaid days: ${slip.unpaid.map((u) => `${u.date}${u.days === 0.5 ? ' (half)' : ''} ${safe(u.why)}`).join('; ')}`, 48, y, { width: W });
      y = doc.y + 6;
    }
    const versions = Object.entries(run.rules || {}).map(([g, x]) => `${g} v${x.version}`).join(', ');
    doc.fontSize(8).fillColor('#999').text(`Rules used: ${versions}. Worked out ${new Date(run.calculatedAt).toISOString().slice(0, 10)}${run.approvedAt ? `, approved ${new Date(run.approvedAt).toISOString().slice(0, 10)}` : ''}. This is a computer-generated payslip.`, 48, Math.max(y, 740), { width: W });
    doc.end();
  });
}
