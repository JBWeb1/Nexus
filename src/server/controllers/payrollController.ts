/**
 * Payroll: employees, monthly pay runs and payslips, posted to the books.
 *
 *   draft pay run ──approve──▶ posted (salary journal) ──pay──▶ paid (net pay out of the bank)
 *                                   └──EMP201──▶ PAYE + UIF + SDL paid to SARS
 *
 * Salary journal: Dr Salaries & Wages (gross), Dr Employer UIF, Dr SDL /
 *                 Cr PAYE Payable, Cr UIF Payable (employee + employer), Cr SDL Payable,
 *                 Cr Payroll Deductions Payable (retirement fund, medical aid, other), Cr Salaries Payable (net pay).
 */
import { ApiError, money, toCamel, today, isDate } from '../utils/helpers';
import { postJournalEntry, accountByCode } from '../utils/ledger';
import { bankLedgerAccount } from '../services/paymentsService';
import { calculatePay, emp201DueDate, tableFor, threshold, SDL_THRESHOLD } from '../services/payrollTax';
import { renderPayslip } from '../utils/pdf';
import { sendMail } from '../utils/mailer';

const PAYROLL_ACCOUNTS: [string, string, string][] = [
  ['2130', 'PAYE Payable', 'LIABILITY'], ['2140', 'UIF Payable', 'LIABILITY'], ['2150', 'SDL Payable', 'LIABILITY'],
  ['2160', 'Salaries Payable', 'LIABILITY'], ['2170', 'Payroll Deductions Payable', 'LIABILITY'],
  ['6000', 'Salaries & Wages', 'EXPENSE'], ['6020', 'Employer UIF Contributions', 'EXPENSE'], ['6030', 'Skills Development Levy', 'EXPENSE'],
];
/** Adds the payroll accounts the first time payroll is used (only ever adds, never renames). */
async function ensurePayrollAccounts(c, orgId) {
  for (const [code, name, type] of PAYROLL_ACCOUNTS)
    await c.query(`INSERT INTO accounts (organization_id, code, name, type, is_system) SELECT $1,$2,$3,$4,true WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE organization_id=$1 AND code=$2)`, [orgId, code, name, type]);
}
const num = (v, field, { min = 0, max = 1e9 } = {}) => {
  if (v === undefined || v === null || v === '') return 0; const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new ApiError(400, `${field} must be a number between ${min} and ${max}`); return money(n);
};
const opt = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());

// ── Settings ─────────────────────────────────────────────────────────────────────────────────────────────
async function settings(req, res, c) {
  const o = (await c.query('SELECT sdl_registered, paye_reference FROM organizations WHERE id=$1', [req.user.orgId])).rows[0];
  const yearly = (await c.query('SELECT COALESCE(SUM(salary),0)*12 AS y FROM employees WHERE organization_id=$1 AND end_date IS NULL', [req.user.orgId])).rows[0].y;
  const { table } = tableFor(today());
  res.json({ settings: { sdlRegistered: o.sdl_registered, payeReference: o.paye_reference, yearlyPayroll: Number(yearly), sdlThreshold: SDL_THRESHOLD, taxYear: table.year, taxThreshold: threshold(30, table) } });
}
async function updateSettings(req, res, c) {
  const b = req.body || {};
  if (b.payeReference != null && b.payeReference !== '' && !/^7\d{9}$/.test(String(b.payeReference).trim())) throw new ApiError(400, 'A PAYE reference number has 10 digits and starts with 7');
  await c.query('UPDATE organizations SET sdl_registered=COALESCE($2, sdl_registered), paye_reference=CASE WHEN $3::boolean THEN $4 ELSE paye_reference END WHERE id=$1',
    [req.user.orgId, typeof b.sdlRegistered === 'boolean' ? b.sdlRegistered : null, b.payeReference !== undefined, opt(b.payeReference)]);
  return settings(req, res, c);
}

// ── Employees ────────────────────────────────────────────────────────────────────────────────────────────
function employeeFields(b, partial = false) {
  const out: Record<string, any> = {};
  if (!partial || b.name !== undefined) { if (!String(b.name || '').trim()) throw new ApiError(400, 'Enter the employee\'s name'); out.name = String(b.name).trim().slice(0, 120); }
  if (!partial || b.startDate !== undefined) { if (!isDate(b.startDate)) throw new ApiError(400, 'Enter the start date (YYYY-MM-DD)'); out.start_date = b.startDate; }
  if (!partial || b.salary !== undefined) out.salary = num(b.salary, 'Monthly salary', { max: 10_000_000 });
  if (b.endDate !== undefined) { if (b.endDate && !isDate(b.endDate)) throw new ApiError(400, 'End date must be YYYY-MM-DD'); out.end_date = b.endDate || null; }
  if (b.birthDate !== undefined) { if (b.birthDate && !isDate(b.birthDate)) throw new ApiError(400, 'Birth date must be YYYY-MM-DD'); out.birth_date = b.birthDate || null; }
  if (b.idNumber !== undefined) { const v = opt(b.idNumber); if (v && !/^\d{13}$/.test(v)) throw new ApiError(400, 'A South African ID number has 13 digits'); out.id_number = v; }
  if (b.taxNumber !== undefined) { const v = opt(b.taxNumber); if (v && !/^\d{10}$/.test(v)) throw new ApiError(400, 'An income tax number has 10 digits'); out.tax_number = v; }
  if (b.email !== undefined) { const v = opt(b.email); if (v && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) throw new ApiError(400, 'That email address does not look right'); out.email = v; }
  for (const [k, col] of [['employeeNumber', 'employee_number'], ['jobTitle', 'job_title'], ['bankName', 'bank_name'], ['bankAccount', 'bank_account']]) if (b[k] !== undefined) out[col] = opt(b[k]);
  for (const [k, col, label] of [['retirement', 'retirement', 'Retirement fund contribution'], ['medicalAid', 'medical_aid', 'Medical aid deduction'], ['otherDeductions', 'other_deductions', 'Other deductions']]) if (b[k] !== undefined) out[col] = num(b[k], label, { max: 10_000_000 });
  if (b.medicalMembers !== undefined) out.medical_members = Math.round(num(b.medicalMembers, 'People on medical aid', { max: 20 }));
  if (b.uifExempt !== undefined) out.uif_exempt = !!b.uifExempt;
  if (out.birth_date === undefined && out.id_number) {   // a SA ID number starts with the birth date (YYMMDD)
    const [yy, mm, dd] = [out.id_number.slice(0, 2), out.id_number.slice(2, 4), out.id_number.slice(4, 6)].map(Number), cur = new Date().getUTCFullYear() % 100;
    const d = `${yy > cur ? 1900 + yy : 2000 + yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`; if (isDate(d)) out.birth_date = d;
  }
  return out;
}
const EMP_COLS = 'id, employee_number, name, email, id_number, tax_number, birth_date, start_date, end_date, job_title, salary, retirement, medical_members, medical_aid, other_deductions, uif_exempt, bank_name, bank_account, created_at';
async function listEmployees(req, res, c) {
  res.json({ employees: toCamel((await c.query(`SELECT ${EMP_COLS} FROM employees WHERE organization_id=$1 ORDER BY end_date IS NOT NULL, name`, [req.user.orgId])).rows) });
}
async function getEmployee(req, res, c) {
  const e = (await c.query(`SELECT ${EMP_COLS} FROM employees WHERE id=$1 AND organization_id=$2`, [req.params.id, req.user.orgId])).rows[0];
  if (!e) throw new ApiError(404, 'Employee not found');
  const slips = (await c.query(`SELECT s.id, s.pay_run_id, r.period, r.status, s.gross, s.paye, s.net FROM payslips s JOIN pay_runs r ON r.id=s.pay_run_id WHERE s.employee_id=$1 ORDER BY r.period DESC`, [e.id])).rows;
  res.json({ employee: toCamel(e), payslips: toCamel(slips) });
}
async function createEmployee(req, res, c) {
  const f = employeeFields(req.body || {}); await ensurePayrollAccounts(c, req.user.orgId);
  const cols = Object.keys(f); const r = await c.query(`INSERT INTO employees (organization_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING ${EMP_COLS}`, [req.user.orgId, ...cols.map((k) => f[k])]);
  res.status(201).json({ employee: toCamel(r.rows[0]) });
}
async function updateEmployee(req, res, c) {
  const f = employeeFields(req.body || {}, true); const cols = Object.keys(f); if (!cols.length) throw new ApiError(400, 'Nothing to change');
  const r = await c.query(`UPDATE employees SET ${cols.map((k, i) => `${k}=$${i + 3}`).join(', ')} WHERE id=$1 AND organization_id=$2 RETURNING ${EMP_COLS}`, [req.params.id, req.user.orgId, ...cols.map((k) => f[k])]);
  if (!r.rowCount) throw new ApiError(404, 'Employee not found'); res.json({ employee: toCamel(r.rows[0]) });
}
/** A quick salary calculator: what one month's pay works out to, without saving anything. */
async function preview(req, res, c) {
  const b = req.body || {}; const o = (await c.query('SELECT sdl_registered FROM organizations WHERE id=$1', [req.user.orgId])).rows[0];
  res.json({ result: calculatePay({ date: isDate(b.date) ? b.date : today(), salary: num(b.salary, 'Salary', { max: 10_000_000 }), overtime: num(b.overtime, 'Overtime'), allowances: num(b.allowances, 'Allowances'),
    bonus: num(b.bonus, 'Bonus'), retirement: num(b.retirement, 'Retirement'), medicalMembers: num(b.medicalMembers, 'Medical members', { max: 20 }), medicalAid: num(b.medicalAid, 'Medical aid'),
    birthDate: isDate(b.birthDate) ? b.birthDate : null, uifExempt: !!b.uifExempt, sdlRegistered: b.sdlRegistered ?? o.sdl_registered }) });
}

// ── Pay runs ─────────────────────────────────────────────────────────────────────────────────────────────
const monthEnd = (period: string) => { const [y, m] = period.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
async function loadRun(c, orgId, id, lock = false) {
  const r = (await c.query(`SELECT * FROM pay_runs WHERE id=$1 AND organization_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, orgId])).rows[0];
  if (!r) throw new ApiError(404, 'Pay run not found'); return r;
}
/** Works out one payslip from the employee's details plus this month's extras, and stores it. */
async function computeSlip(c, orgId, run, emp, extras: any = {}, sdlRegistered = false) {
  const slip = { salary: extras.salary ?? Number(emp.salary), overtime: extras.overtime ?? 0, allowances: extras.allowances ?? 0, bonus: extras.bonus ?? 0, otherDeductions: extras.otherDeductions ?? Number(emp.other_deductions) };
  const p = calculatePay({ date: String(run.pay_date).slice(0, 10), salary: slip.salary, overtime: slip.overtime, allowances: slip.allowances, bonus: slip.bonus, retirement: Number(emp.retirement),
    medicalMembers: emp.medical_members, medicalAid: Number(emp.medical_aid), otherDeductions: slip.otherDeductions, birthDate: emp.birth_date ? String(emp.birth_date).slice(0, 10) : null, uifExempt: emp.uif_exempt, sdlRegistered });
  if (p.net < 0) throw new ApiError(400, `${emp.name}'s deductions are more than their pay this month. Lower the deductions or add the missing pay.`);
  await c.query(`INSERT INTO payslips (organization_id, pay_run_id, employee_id, employee_name, salary, overtime, allowances, bonus, gross, retirement, retirement_deductible, medical_members, medical_aid,
      medical_credit, other_deductions, taxable, paye, uif_employee, uif_employer, sdl, net, tax_year, tables_exact)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
    ON CONFLICT (pay_run_id, employee_id) DO UPDATE SET employee_name=EXCLUDED.employee_name, salary=EXCLUDED.salary, overtime=EXCLUDED.overtime, allowances=EXCLUDED.allowances, bonus=EXCLUDED.bonus,
      gross=EXCLUDED.gross, retirement=EXCLUDED.retirement, retirement_deductible=EXCLUDED.retirement_deductible, medical_members=EXCLUDED.medical_members, medical_aid=EXCLUDED.medical_aid,
      medical_credit=EXCLUDED.medical_credit, other_deductions=EXCLUDED.other_deductions, taxable=EXCLUDED.taxable, paye=EXCLUDED.paye, uif_employee=EXCLUDED.uif_employee,
      uif_employer=EXCLUDED.uif_employer, sdl=EXCLUDED.sdl, net=EXCLUDED.net, tax_year=EXCLUDED.tax_year, tables_exact=EXCLUDED.tables_exact`,
    [orgId, run.id, emp.id, emp.name, slip.salary, slip.overtime, slip.allowances, slip.bonus, p.gross, Number(emp.retirement), p.retirementDeductible, emp.medical_members, Number(emp.medical_aid),
      p.medicalCredit, slip.otherDeductions, p.taxableMonthly, p.paye, p.uifEmployee, p.uifEmployer, p.sdl, p.net, p.taxYear, p.tablesExact]);
}
async function refreshTotals(c, runId) {
  const r = await c.query(`UPDATE pay_runs r SET gross=t.gross, paye=t.paye, uif=t.uif, sdl=t.sdl, net=t.net, deductions_to_funds=t.funds, employer_cost=t.cost
     FROM (SELECT COALESCE(SUM(gross),0) gross, COALESCE(SUM(paye),0) paye, COALESCE(SUM(uif_employee+uif_employer),0) uif, COALESCE(SUM(sdl),0) sdl, COALESCE(SUM(net),0) net,
                  COALESCE(SUM(retirement+medical_aid+other_deductions),0) funds, COALESCE(SUM(gross+uif_employer+sdl),0) cost FROM payslips WHERE pay_run_id=$1) t
     WHERE r.id=$1 RETURNING r.*`, [runId]);
  return r.rows[0];
}
async function runDetail(c, run) {
  const slips = (await c.query('SELECT * FROM payslips WHERE pay_run_id=$1 ORDER BY employee_name', [run.id])).rows;
  const period = String(run.period).slice(0, 10);
  return { payRun: { ...toCamel(run), emp201: { due: emp201DueDate(period), paye: Number(run.paye), uif: Number(run.uif), sdl: Number(run.sdl), total: money(Number(run.paye) + Number(run.uif) + Number(run.sdl)) },
    tablesExact: slips.every((s) => s.tables_exact), taxYear: slips[0]?.tax_year ?? tableFor(String(run.pay_date).slice(0, 10)).table.year }, payslips: toCamel(slips) };
}
async function listRuns(req, res, c) {
  res.json({ payRuns: toCamel((await c.query('SELECT r.*, (SELECT count(*)::int FROM payslips s WHERE s.pay_run_id=r.id) AS employees FROM pay_runs r WHERE organization_id=$1 ORDER BY period DESC', [req.user.orgId])).rows) });
}
async function getRun(req, res, c) { res.json(await runDetail(c, await loadRun(c, req.user.orgId, req.params.id))); }
async function createRun(req, res, c) {
  const orgId = req.user.orgId, b = req.body || {}; const period = /^\d{4}-\d{2}$/.test(String(b.period)) ? `${b.period}-01` : null;
  if (!period) throw new ApiError(400, 'Choose the month to pay (YYYY-MM)');
  const payDate = b.payDate || monthEnd(period); if (!isDate(payDate)) throw new ApiError(400, 'Pay date must be YYYY-MM-DD');
  await ensurePayrollAccounts(c, orgId);
  const exists = await c.query('SELECT id FROM pay_runs WHERE organization_id=$1 AND period=$2', [orgId, period]);
  if (exists.rowCount) throw new ApiError(409, 'There is already a pay run for that month');
  const emps = (await c.query('SELECT * FROM employees WHERE organization_id=$1 AND start_date <= $3 AND (end_date IS NULL OR end_date >= $2) ORDER BY name', [orgId, period, monthEnd(period)])).rows;
  if (!emps.length) throw new ApiError(400, 'Nobody is employed in that month. Add employees first.');
  const o = (await c.query('SELECT sdl_registered FROM organizations WHERE id=$1', [orgId])).rows[0];
  const run = (await c.query('INSERT INTO pay_runs (organization_id, period, pay_date) VALUES ($1,$2,$3) RETURNING *', [orgId, period, payDate])).rows[0];
  for (const e of emps) await computeSlip(c, orgId, run, e, {}, o.sdl_registered);
  res.status(201).json(await runDetail(c, await refreshTotals(c, run.id)));
}
/** Changes one person's pay this month (overtime, allowances, bonus, a different salary or deductions). Drafts only. */
async function updateSlip(req, res, c) {
  const orgId = req.user.orgId, run = await loadRun(c, orgId, req.params.id, true);
  if (run.status !== 'DRAFT') throw new ApiError(409, 'This pay run is already approved. Payslips can only change while it is a draft.');
  const s = (await c.query('SELECT * FROM payslips WHERE id=$1 AND pay_run_id=$2', [req.params.slipId, run.id])).rows[0]; if (!s) throw new ApiError(404, 'Payslip not found');
  const emp = (await c.query('SELECT * FROM employees WHERE id=$1', [s.employee_id])).rows[0]; const b = req.body || {};
  const pick = (k, col, label) => (b[k] !== undefined ? num(b[k], label, { max: 10_000_000 }) : Number(s[col]));
  const o = (await c.query('SELECT sdl_registered FROM organizations WHERE id=$1', [orgId])).rows[0];
  await computeSlip(c, orgId, run, emp, { salary: pick('salary', 'salary', 'Salary'), overtime: pick('overtime', 'overtime', 'Overtime'), allowances: pick('allowances', 'allowances', 'Allowances'),
    bonus: pick('bonus', 'bonus', 'Bonus'), otherDeductions: pick('otherDeductions', 'other_deductions', 'Other deductions') }, o.sdl_registered);
  res.json(await runDetail(c, await refreshTotals(c, run.id)));
}
/** Picks up changes to employee details (salary rise, new medical aid) and the SDL setting. Drafts only. */
async function recalculate(req, res, c) {
  const orgId = req.user.orgId, run = await loadRun(c, orgId, req.params.id, true);
  if (run.status !== 'DRAFT') throw new ApiError(409, 'Only a draft pay run can be recalculated');
  const o = (await c.query('SELECT sdl_registered FROM organizations WHERE id=$1', [orgId])).rows[0];
  const slips = (await c.query('SELECT s.*, row_to_json(e) AS emp FROM payslips s JOIN employees e ON e.id=s.employee_id WHERE s.pay_run_id=$1', [run.id])).rows;
  for (const s of slips) await computeSlip(c, orgId, run, s.emp, { overtime: Number(s.overtime), allowances: Number(s.allowances), bonus: Number(s.bonus) }, o.sdl_registered);
  res.json(await runDetail(c, await refreshTotals(c, run.id)));
}
async function removeRun(req, res, c) {
  const run = await loadRun(c, req.user.orgId, req.params.id, true);
  if (run.status !== 'DRAFT') throw new ApiError(409, 'An approved pay run is in the books and cannot be deleted');
  await c.query('DELETE FROM pay_runs WHERE id=$1', [run.id]); res.json({ ok: true });
}
/** Posts the salary journal. After this the payslips are final. */
async function approve(req, res, c) {
  const orgId = req.user.orgId, run = await loadRun(c, orgId, req.params.id, true);
  if (run.status !== 'DRAFT') throw new ApiError(409, 'This pay run is already approved');
  await ensurePayrollAccounts(c, orgId); const t = await refreshTotals(c, run.id);
  if (!(Number(t.gross) > 0)) throw new ApiError(400, 'There is nothing to pay in this pay run');
  const s = (await c.query('SELECT COALESCE(SUM(uif_employer),0) er, COALESCE(SUM(uif_employee),0) ee FROM payslips WHERE pay_run_id=$1', [run.id])).rows[0];
  const a = async (code) => accountByCode(c, orgId, code), month = new Date(String(run.period).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-ZA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const L = (code, side, amount, description) => ({ code, side, amount: money(Number(amount)), description });
  const plan = [L('6000', 'debit', t.gross, 'Gross salaries'), L('6020', 'debit', s.er, 'Employer UIF'), L('6030', 'debit', t.sdl, 'Skills Development Levy'),
    L('2130', 'credit', t.paye, 'PAYE'), L('2140', 'credit', t.uif, 'UIF (employee and employer)'), L('2150', 'credit', t.sdl, 'SDL'),
    L('2170', 'credit', t.deductions_to_funds, 'Retirement, medical aid and other deductions'), L('2160', 'credit', t.net, 'Net pay owed to employees')].filter((l) => l.amount > 0);
  const lines = []; for (const l of plan) lines.push({ accountId: await a(l.code), [l.side]: l.amount, description: l.description });
  const je = await postJournalEntry(c, { orgId, date: String(run.pay_date).slice(0, 10), description: `Payroll ${month}`, sourceType: 'PAYROLL', sourceTable: 'pay_runs', sourceId: run.id, lines, createdBy: req.user.userId });
  const r = (await c.query("UPDATE pay_runs SET status='POSTED', journal_entry_id=$2, posted_at=now() WHERE id=$1 RETURNING *", [run.id, je.id])).rows[0];
  res.json(await runDetail(c, r));
}
/** Records the net pay leaving the bank. */
async function pay(req, res, c) {
  const orgId = req.user.orgId, run = await loadRun(c, orgId, req.params.id, true), b = req.body || {};
  if (run.status !== 'POSTED') throw new ApiError(409, run.status === 'PAID' ? 'Salaries for this pay run are already paid' : 'Approve the pay run first');
  const date = b.date || String(run.pay_date).slice(0, 10); if (!isDate(date)) throw new ApiError(400, 'Date must be YYYY-MM-DD');
  const bank = await bankLedgerAccount(c, orgId, b.bankAccountId);
  const je = await postJournalEntry(c, { orgId, date, description: 'Salaries paid', sourceType: 'PAYMENT', sourceTable: 'pay_runs', sourceId: run.id, createdBy: req.user.userId,
    lines: [{ accountId: await accountByCode(c, orgId, '2160'), debit: Number(run.net), description: 'Net pay' }, { accountId: bank, credit: Number(run.net), description: 'Salaries paid' }] });
  const r = (await c.query("UPDATE pay_runs SET status='PAID', payment_journal_entry_id=$2, paid_at=now() WHERE id=$1 RETURNING *", [run.id, je.id])).rows[0];
  res.json(await runDetail(c, r));
}
/** Records the EMP201 payment to SARS: PAYE, UIF and SDL for the month. */
async function payEmp201(req, res, c) {
  const orgId = req.user.orgId, run = await loadRun(c, orgId, req.params.id, true), b = req.body || {};
  if (run.status === 'DRAFT') throw new ApiError(409, 'Approve the pay run first');
  if (run.emp201_journal_entry_id) throw new ApiError(409, 'The EMP201 for this month is already recorded as paid');
  const date = b.date || today(); if (!isDate(date)) throw new ApiError(400, 'Date must be YYYY-MM-DD');
  const total = money(Number(run.paye) + Number(run.uif) + Number(run.sdl)); if (!(total > 0)) throw new ApiError(400, 'There is nothing to pay to SARS for this month');
  const bank = await bankLedgerAccount(c, orgId, b.bankAccountId), lines = [];
  for (const [code, amt, d] of [['2130', run.paye, 'PAYE'], ['2140', run.uif, 'UIF'], ['2150', run.sdl, 'SDL']] as const) if (Number(amt) > 0) lines.push({ accountId: await accountByCode(c, orgId, code), debit: Number(amt), description: d });
  lines.push({ accountId: bank, credit: total, description: 'EMP201 paid to SARS' });
  const je = await postJournalEntry(c, { orgId, date, description: `EMP201 ${String(run.period).slice(0, 7)}`, sourceType: 'PAYMENT', sourceTable: 'pay_runs', sourceId: run.id, lines, createdBy: req.user.userId });
  const r = (await c.query('UPDATE pay_runs SET emp201_journal_entry_id=$2, emp201_paid_at=now() WHERE id=$1 RETURNING *', [run.id, je.id])).rows[0];
  res.json(await runDetail(c, r));
}
async function slipContext(c, orgId, runId, slipId) {
  const run = await loadRun(c, orgId, runId);
  const slip = (await c.query('SELECT * FROM payslips WHERE id=$1 AND pay_run_id=$2', [slipId, run.id])).rows[0]; if (!slip) throw new ApiError(404, 'Payslip not found');
  const employee = (await c.query('SELECT * FROM employees WHERE id=$1', [slip.employee_id])).rows[0];
  const org = (await c.query('SELECT * FROM organizations WHERE id=$1', [orgId])).rows[0];
  return { run, slip, employee, org };
}
async function payslipPdf(req, res, c) {
  const x = await slipContext(c, req.user.orgId, req.params.id, req.params.slipId);
  res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="payslip-${String(x.run.period).slice(0, 7)}-${x.slip.employee_name.replace(/[^\w]+/g, '-')}.pdf"`);
  res.send(await renderPayslip(x));
}
/** Emails each payslip to its employee (those with an email address). Approved pay runs only. */
async function emailPayslips(req, res, c) {
  const orgId = req.user.orgId, run = await loadRun(c, orgId, req.params.id);
  if (run.status === 'DRAFT') throw new ApiError(409, 'Approve the pay run before sending payslips');
  const slips = (await c.query('SELECT s.id, e.email FROM payslips s JOIN employees e ON e.id=s.employee_id WHERE s.pay_run_id=$1', [run.id])).rows;
  let sent = 0, skipped = 0;
  for (const s of slips) {
    if (!s.email) { skipped++; continue; }
    const x = await slipContext(c, orgId, run.id, s.id), month = String(run.period).slice(0, 7);
    await sendMail({ to: s.email, subject: `Your payslip for ${month} from ${x.org.name}`, text: `Hi ${x.slip.employee_name.split(' ')[0]},\n\nYour payslip for ${month} is attached. Net pay: R ${Number(x.slip.net).toFixed(2)}.\n\n${x.org.name}`,
      attachments: [{ filename: `payslip-${month}.pdf`, content: await renderPayslip(x) }] });
    await c.query('UPDATE payslips SET emailed_at=now() WHERE id=$1', [s.id]); sent++;
  }
  res.json({ sent, skipped });
}
export { settings, updateSettings, listEmployees, getEmployee, createEmployee, updateEmployee, preview, listRuns, getRun, createRun, updateSlip, recalculate, removeRun, approve, pay, payEmp201, payslipPdf, emailPayslips, ensurePayrollAccounts };
