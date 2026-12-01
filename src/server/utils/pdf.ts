import PDFDocument from 'pdfkit';
const fmt = (n, cur = 'ZAR') => `${cur === 'ZAR' ? 'R' : cur + ' '} ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Renders a tidy A4 document (invoice, quote, credit note or purchase order) to a Buffer. */
function renderDocument({ kind, org, contact, doc, lines, dateLabel = 'Date', dueLabel = 'Due', toLabel = 'BILL TO', extra = [], footer }: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: 50 }); const chunks = [];
    pdf.on('data', (c) => chunks.push(c)); pdf.on('end', () => resolve(Buffer.concat(chunks))); pdf.on('error', reject);
    const ink = '#14212F', soft = '#5b6670', gold = '#B8932B';
    pdf.fillColor(ink).font('Helvetica-Bold').fontSize(18).text(org.name, 50, 50);
    pdf.font('Helvetica').fontSize(9).fillColor(soft);
    [org.registration_number && `Reg: ${org.registration_number}`, org.vat_number && `VAT: ${org.vat_number}`, org.address, org.phone, org.email].filter(Boolean).forEach((t) => pdf.text(String(t), { width: 260 }));
    pdf.font('Helvetica-Bold').fontSize(22).fillColor(gold).text(kind.toUpperCase(), 330, 50, { width: 215, align: 'right' });
    pdf.font('Helvetica').fontSize(10).fillColor(ink).text(`No: ${doc.number}`, 330, 82, { width: 215, align: 'right' }).text(`${dateLabel}: ${String(doc.issue_date).slice(0, 10)}`, { width: 215, align: 'right' });
    if (doc.due_date) pdf.text(`${dueLabel}: ${String(doc.due_date).slice(0, 10)}`, { width: 215, align: 'right' });
    extra.forEach((t) => pdf.text(t, { width: 215, align: 'right' }));
    let y = Math.max(pdf.y, 150) + 14; pdf.moveTo(50, y).lineTo(545, y).strokeColor('#d8d2c2').stroke(); y += 12;
    pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('BILL TO', 50, y); pdf.font('Helvetica').fontSize(11).fillColor(ink).text(contact.name, 50, y + 13);
    pdf.fontSize(9).fillColor(soft); [contact.address, contact.email, contact.vat_number && `VAT: ${contact.vat_number}`].filter(Boolean).forEach((t) => pdf.text(String(t), { width: 260 }));
    y = pdf.y + 16; const cols = [50, 280, 340, 420, 495];
    pdf.rect(50, y, 495, 20).fill('#EFE9DA'); pdf.fillColor(ink).font('Helvetica-Bold').fontSize(9);
    pdf.text('Description', cols[0] + 6, y + 6); pdf.text('Qty', cols[1], y + 6, { width: 50, align: 'right' }); pdf.text('Price', cols[2], y + 6, { width: 70, align: 'right' }); pdf.text('VAT', cols[3], y + 6, { width: 60, align: 'right' }); pdf.text('Total', cols[4], y + 6, { width: 45, align: 'right' });
    y += 26; pdf.font('Helvetica').fontSize(9.5);
    for (const l of lines) {
      if (y > 700) { pdf.addPage(); y = 60; }
      pdf.fillColor(ink).text(l.description, cols[0] + 6, y, { width: 220 }); const h = pdf.y;
      pdf.text(String(Number(l.quantity)), cols[1], y, { width: 50, align: 'right' }); pdf.text(fmt(l.unit_price, doc.currency), cols[2] - 20, y, { width: 90, align: 'right' });
      pdf.text(fmt(l.tax_amount, doc.currency), cols[3] - 10, y, { width: 70, align: 'right' }); pdf.text(fmt(Number(l.line_total) + Number(l.tax_amount), doc.currency), cols[4] - 25, y, { width: 70, align: 'right' });
      y = Math.max(h, y + 14) + 6; pdf.moveTo(50, y - 3).lineTo(545, y - 3).strokeColor('#e6e0d0').lineWidth(0.5).stroke();
    }
    y += 6; const row = (label: string, val: string, bold = false) => { pdf.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 10).fillColor(ink).text(label, 330, y, { width: 100 }); pdf.text(val, 430, y, { width: 115, align: 'right' }); y += bold ? 20 : 15; };
    row('Subtotal', fmt(doc.subtotal, doc.currency)); row('VAT', fmt(doc.tax_total, doc.currency)); row('Total', fmt(doc.total, doc.currency), true);
    if (doc.amount_paid > 0 && kind === 'Invoice') { row('Paid / credited', fmt(doc.amount_paid, doc.currency)); row('Balance due', fmt(doc.total - doc.amount_paid, doc.currency), true); }
    if (doc.currency !== 'ZAR') { pdf.font('Helvetica').fontSize(8.5).fillColor(soft).text(`Exchange rate: 1 ${doc.currency} = R ${Number(doc.exchange_rate)}`, 330, y, { width: 215, align: 'right' }); y += 14; }
    y += 14; if (y > 690) { pdf.addPage(); y = 60; }
    if (doc.reason) { pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('REASON', 50, y); pdf.font('Helvetica').fontSize(10).fillColor(ink).text(doc.reason, 50, y + 12, { width: 495 }); y = pdf.y + 12; }
    if (doc.notes) { pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('NOTES', 50, y); pdf.font('Helvetica').fontSize(10).fillColor(ink).text(doc.notes, 50, y + 12, { width: 495 }); y = pdf.y + 12; }
    if (footer?.bank_details) { pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('BANKING DETAILS', 50, y); pdf.font('Helvetica').fontSize(10).fillColor(ink).text(footer.bank_details, 50, y + 12, { width: 300 }); }
    pdf.end();
  });
}
export { renderDocument };

/** A customer statement: opening balance, each invoice/payment/credit with a running balance, ageing boxes, banking details. */
function renderStatement(s: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: 50 }); const chunks = [];
    pdf.on('data', (c) => chunks.push(c)); pdf.on('end', () => resolve(Buffer.concat(chunks))); pdf.on('error', reject);
    const ink = '#14212F', soft = '#5b6670', gold = '#B8932B', R = (n) => fmt(n, s.currency); const o = s.organization;
    pdf.fillColor(ink).font('Helvetica-Bold').fontSize(18).text(o.name, 50, 50);
    pdf.font('Helvetica').fontSize(9).fillColor(soft);
    [o.registrationNumber && `Reg: ${o.registrationNumber}`, o.vatNumber && `VAT: ${o.vatNumber}`, o.address, o.phone, o.email].filter(Boolean).forEach((t) => pdf.text(String(t), { width: 260 }));
    pdf.font('Helvetica-Bold').fontSize(22).fillColor(gold).text('STATEMENT', 330, 50, { width: 215, align: 'right' });
    pdf.font('Helvetica').fontSize(10).fillColor(ink).text(`${s.from} to ${s.to}`, 330, 82, { width: 215, align: 'right' });
    pdf.font('Helvetica-Bold').fontSize(12).text(`Balance due: ${R(s.closingBalance)}`, 330, 100, { width: 215, align: 'right' });
    let y = Math.max(pdf.y, 150) + 14; pdf.moveTo(50, y).lineTo(545, y).strokeColor('#d8d2c2').stroke(); y += 12;
    pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('TO', 50, y); pdf.font('Helvetica').fontSize(11).fillColor(ink).text(s.contact.name, 50, y + 13);
    pdf.fontSize(9).fillColor(soft); [s.contact.address, s.contact.email, s.contact.vatNumber && `VAT: ${s.contact.vatNumber}`].filter(Boolean).forEach((t) => pdf.text(String(t), { width: 260 }));
    y = pdf.y + 16; const head = () => { pdf.rect(50, y, 495, 20).fill('#EFE9DA'); pdf.fillColor(ink).font('Helvetica-Bold').fontSize(9);
      pdf.text('Date', 56, y + 6); pdf.text('Reference', 120, y + 6); pdf.text('Details', 200, y + 6); pdf.text('Charged', 330, y + 6, { width: 65, align: 'right' }); pdf.text('Paid', 400, y + 6, { width: 65, align: 'right' }); pdf.text('Balance', 470, y + 6, { width: 70, align: 'right' }); y += 26; pdf.font('Helvetica').fontSize(9); };
    head();
    pdf.fillColor(soft).text(s.from, 56, y).text('Balance brought forward', 200, y).fillColor(ink).text(R(s.openingBalance), 470, y, { width: 70, align: 'right' }); y += 18;
    for (const l of s.lines) {
      if (y > 690) { pdf.addPage(); y = 60; head(); }
      pdf.fillColor(ink).text(l.date, 56, y).text(l.reference, 120, y, { width: 75 }); pdf.text(l.description, 200, y, { width: 125 }); const h = pdf.y;
      if (l.debit) pdf.text(R(l.debit), 330, y, { width: 65, align: 'right' }); if (l.credit) pdf.text(R(l.credit), 400, y, { width: 65, align: 'right' });
      pdf.text(R(l.balance), 470, y, { width: 70, align: 'right' }); y = Math.max(h, y + 12) + 6; pdf.moveTo(50, y - 3).lineTo(545, y - 3).strokeColor('#e6e0d0').lineWidth(0.5).stroke();
    }
    y += 10; if (y > 660) { pdf.addPage(); y = 60; }
    const boxes = [['Current', s.ageing.current], ['1-30 days', s.ageing.d1_30], ['31-60 days', s.ageing.d31_60], ['61-90 days', s.ageing.d61_90], ['90+ days', s.ageing.d90plus], ['Total due', s.closingBalance]];
    boxes.forEach(([label, v], i) => { const x = 50 + i * 82.5; pdf.rect(x, y, 80, 38).strokeColor('#d8d2c2').stroke(); pdf.font('Helvetica').fontSize(8).fillColor(soft).text(String(label), x + 4, y + 5, { width: 72, align: 'center' });
      pdf.font(i === 5 ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5).fillColor(ink).text(R(v), x + 4, y + 20, { width: 72, align: 'center' }); });
    y += 56;
    if (o.bankDetails) { pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('BANKING DETAILS', 50, y); pdf.font('Helvetica').fontSize(10).fillColor(ink).text(o.bankDetails, 50, y + 12, { width: 300 }); }
    pdf.end();
  });
}
export { renderStatement };

/** A payslip: employer and employee details, earnings, deductions, employer contributions and net pay. */
function renderPayslip({ org, run, slip, employee }: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: 50 }); const chunks = [];
    pdf.on('data', (c) => chunks.push(c)); pdf.on('end', () => resolve(Buffer.concat(chunks))); pdf.on('error', reject);
    const ink = '#14212F', soft = '#5b6670', gold = '#B8932B', R = (n) => fmt(n);
    const month = new Date(String(run.period).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-ZA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    pdf.fillColor(ink).font('Helvetica-Bold').fontSize(18).text(org.name, 50, 50);
    pdf.font('Helvetica').fontSize(9).fillColor(soft);
    [org.registration_number && `Reg: ${org.registration_number}`, org.paye_reference && `PAYE ref: ${org.paye_reference}`, org.address].filter(Boolean).forEach((t) => pdf.text(String(t), { width: 260 }));
    pdf.font('Helvetica-Bold').fontSize(22).fillColor(gold).text('PAYSLIP', 330, 50, { width: 215, align: 'right' });
    pdf.font('Helvetica').fontSize(10).fillColor(ink).text(month, 330, 80, { width: 215, align: 'right' }).text(`Paid: ${String(run.pay_date).slice(0, 10)}`, { width: 215, align: 'right' });
    let y = Math.max(pdf.y, 130) + 14; pdf.moveTo(50, y).lineTo(545, y).strokeColor('#d8d2c2').stroke(); y += 12;
    pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('EMPLOYEE', 50, y); pdf.font('Helvetica').fontSize(11).fillColor(ink).text(slip.employee_name, 50, y + 13);
    pdf.fontSize(9).fillColor(soft);
    [employee?.job_title, employee?.employee_number && `Employee no: ${employee.employee_number}`, employee?.tax_number && `Tax no: ${employee.tax_number}`].filter(Boolean).forEach((t) => pdf.text(String(t), { width: 240 }));
    pdf.text(`Tax year ${slip.tax_year - 1}/${String(slip.tax_year).slice(2)}`, 330, y + 13, { width: 215, align: 'right' });
    y = Math.max(pdf.y, y + 50) + 16;
    const section = (title: string, rows: [string, number][], total: [string, number]) => {
      pdf.rect(50, y, 495, 20).fill('#EFE9DA'); pdf.fillColor(ink).font('Helvetica-Bold').fontSize(9).text(title, 56, y + 6); y += 26; pdf.font('Helvetica').fontSize(10);
      rows.filter(([, v]) => Number(v) !== 0).forEach(([l, v]) => { pdf.fillColor(ink).text(l, 56, y, { width: 300 }); pdf.text(R(v), 380, y, { width: 160, align: 'right' }); y += 17; });
      pdf.moveTo(56, y).lineTo(545, y).strokeColor('#e6e0d0').lineWidth(0.5).stroke(); y += 5;
      pdf.font('Helvetica-Bold').text(total[0], 56, y, { width: 300 }); pdf.text(R(total[1]), 380, y, { width: 160, align: 'right' }); y += 24;
    };
    section('EARNINGS', [['Basic salary', slip.salary], ['Overtime', slip.overtime], ['Allowances', slip.allowances], ['Bonus', slip.bonus]], ['Gross pay', slip.gross]);
    section('DEDUCTIONS', [['PAYE (income tax)', slip.paye], ['UIF (1%)', slip.uif_employee], ['Retirement fund', slip.retirement], ['Medical aid', slip.medical_aid], ['Other deductions', slip.other_deductions]],
      ['Total deductions', Number(slip.paye) + Number(slip.uif_employee) + Number(slip.retirement) + Number(slip.medical_aid) + Number(slip.other_deductions)]);
    pdf.rect(50, y, 495, 34).fill('#14212F'); pdf.fillColor('#fff').font('Helvetica-Bold').fontSize(13).text('NET PAY', 60, y + 11); pdf.text(R(slip.net), 380, y + 11, { width: 155, align: 'right' }); y += 50;
    pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('PAID BY THE EMPLOYER (NOT DEDUCTED)', 50, y); y += 14; pdf.font('Helvetica').fontSize(9.5).fillColor(ink);
    [['UIF employer contribution (1%)', slip.uif_employer], ['Skills Development Levy (1%)', slip.sdl], ['Medical scheme fees tax credit applied', slip.medical_credit]].filter(([, v]) => Number(v) !== 0)
      .forEach(([l, v]) => { pdf.text(String(l), 56, y, { width: 300 }); pdf.text(R(v), 380, y, { width: 160, align: 'right' }); y += 15; });
    y += 8; pdf.font('Helvetica-Bold').fontSize(9).fillColor(soft).text('TAX DETAILS', 50, y); y += 14; pdf.font('Helvetica').fontSize(9.5).fillColor(ink);
    [['Taxable pay this month', slip.taxable], ['Retirement contribution allowed against tax', slip.retirement_deductible]].forEach(([l, v]) => { pdf.text(String(l), 56, y, { width: 300 }); pdf.text(R(v), 380, y, { width: 160, align: 'right' }); y += 15; });
    if (employee?.bank_account) { y += 8; pdf.font('Helvetica').fontSize(9).fillColor(soft).text(`Paid into: ${employee.bank_name || 'bank'} account ending ${String(employee.bank_account).slice(-4)}`, 50, y); }
    pdf.font('Helvetica').fontSize(8).fillColor(soft).text('PAYE, UIF and SDL worked out with the SARS tables for this tax year. Please tell your employer about any error.', 50, 780, { width: 495, align: 'center' });
    pdf.end();
  });
}
export { renderPayslip };
