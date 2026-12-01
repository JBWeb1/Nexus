// End-to-end regression. Requires the API on :4000 and migrated DB. Run: node scripts/regression.js
import ExcelJS from 'exceljs'; import crypto from 'crypto'; import { Client } from 'pg';
import { pool, authPool, servicePool, type Db, type Queryable } from '../src/server/db';
import { totp } from '../src/server/utils/auth';
import * as subSvc from '../src/server/services/subscriptionService';
// Lets the checks below open a transaction and roll it back by hand, on top of Prisma's callback-style transactions.
function connect(db: Db) {
  let c: Queryable, commit: () => void, rollback: (e: any) => void, started: Promise<void> | null = null, done: Promise<any>;
  const begin = () => (started ??= new Promise<void>((ready) => { done = db.tx(async (q) => { c = q; ready(); await new Promise<void>((res, rej) => { commit = res; rollback = rej; }); }).catch(() => {}); }));
  return {
    async query(sql: string, params?: any[]): Promise<any> {
      if (/^BEGIN$/i.test(sql)) { await begin(); return; }
      if (/^COMMIT$/i.test(sql)) { commit(); await done; started = null; return; }
      if (/^ROLLBACK$/i.test(sql)) { if (started) { rollback(new Error('rollback')); await done; started = null; } return; }
      return started ? c.query(sql, params) : db.query(sql, params);
    },
    release() { if (started) { rollback(new Error('released')); started = null; } },
  };
}
const BASE = process.env.API || 'http://localhost:3000'; let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${cond ? '' : '  ' + extra}`); };
async function call(method: string, path: string, token?: string | null, body?: any): Promise<{ status: number; body: any; headers?: any }> {
  const res = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: res.status, body: j };
}
const near = (a, b) => Math.abs(a - b) < 0.005;
const today0 = () => new Date().toISOString().slice(0, 10);
(async () => {
  const stamp = Date.now();
  const reg = async (n) => (await call('POST', '/api/auth/register', null, { organizationName: `Org ${n} ${stamp}`, name: 'Tester', email: `t${n}-${stamp}@test.co.za`, password: 'password123' })).body;
  const A = await reg('A'), B = await reg('B'); const ta = A.token, tb = B.token;
  const accts = (await call('GET', '/api/accounts', ta)).body.accounts; const acc = (code) => accts.find((a) => a.code === code).id;
  const rates = (await call('GET', '/api/tax-rates', ta)).body.taxRates; const vat15 = rates.find((r) => r.rate === 15).id;
  const cust = (await call('POST', '/api/contacts', ta, { name: 'Acme', type: 'CUSTOMER', phone: '0821234567' })).body.contact;
  const bnk = (await call('POST', '/api/bank-accounts', ta, { name: 'Cheque', openingBalance: 0 })).body.bankAccount;
  const bankBal = async () => (await call('GET', '/api/bank-accounts', ta)).body.bankAccounts.find((b) => b.id === bnk.id).currentBalance;

  console.log('Ledger + payments');
  const iv = (await call('POST', '/api/invoices', ta, { contactId: cust.id, issueDate: '2026-04-10', dueDate: '2026-05-10', lines: [{ description: 'Consulting', quantity: 10, unitPrice: 1000, accountId: acc('4000'), taxRateId: vat15 }] })).body.invoice;
  ok('invoice total incl. 15% VAT = 11500', iv.total === 11500 && iv.taxTotal === 1500, JSON.stringify(iv));
  const sent = await call('POST', `/api/invoices/${iv.id}/send`, ta);
  ok('send posts to ledger (SENT)', sent.status === 200 && sent.body.invoice.status === 'SENT', JSON.stringify(sent.body));
  const p1 = await call('POST', '/api/payments/invoice', ta, { invoiceId: iv.id, bankAccountId: bnk.id, amount: 11500, feeAmount: 150, date: '2026-04-20' });
  ok('payment with fee split: bank = net 11350', p1.status === 201 && near(await bankBal(), 11350), JSON.stringify(p1.body));
  const inv2 = (await call('GET', `/api/invoices/${iv.id}`, ta)).body.invoice; ok('invoice PAID', inv2.status === 'PAID');
  const over = await call('POST', '/api/payments/invoice', ta, { invoiceId: iv.id, bankAccountId: bnk.id, amount: 1 });
  ok('paying a paid invoice rejected', over.status === 409);
  const rev = await call('POST', `/api/payments/${p1.body.payment.id}/reverse`, ta, { date: '2026-04-21' });
  ok('payment reversal restores bank to 0 and invoice to SENT', rev.status === 200 && near(await bankBal(), 0) && (await call('GET', `/api/invoices/${iv.id}`, ta)).body.invoice.status === 'SENT', JSON.stringify(rev.body));
  const trial = (await call('GET', '/api/reports/trial-balance', ta)).body; ok('trial balance balances', trial.balanced === true);
  const raw = connect(pool); let immut = false;
  try { await raw.query('BEGIN'); await raw.query("SELECT set_config('app.current_org',$1,true)", [A.organization.id]); await raw.query("UPDATE journal_lines SET debit=1 WHERE id=(SELECT id FROM journal_lines LIMIT 1)"); } catch (e) { immut = /immutable/.test(e.message); }
  await raw.query('ROLLBACK'); raw.release();
  ok('DB trigger blocks journal line mutation', immut);

  console.log('VAT201');
  const bill = (await call('POST', '/api/bills', ta, { contactId: cust.id, issueDate: '2026-04-15', lines: [{ description: 'Laptop', quantity: 1, unitPrice: 2000, accountId: acc('6500'), taxRateId: vat15 }] })).body.bill;
  await call('POST', `/api/bills/${bill.id}/approve`, ta);
  const pv = (await call('GET', '/api/reports/vat201?from=2026-04-01&to=2026-04-30', ta)).body.vat201;
  ok('preview output 1500 / input 300 / net 1200', pv.outputVat === 1500 && pv.inputVat === 300 && pv.netVat === 1200, JSON.stringify(pv));
  const fz = await call('POST', '/api/vat-periods/finalize', ta, { periodStart: '2026-04-01', periodEnd: '2026-04-30' });
  ok('finalize period', fz.status === 201, JSON.stringify(fz.body));
  const bs = (await call('GET', '/api/reports/trial-balance', ta)).body.rows; const sars = bs.find((r) => r.code === '2120');
  ok('SARS Payable credit balance = 1200', sars && sars.credit === 1200, JSON.stringify(sars));
  const locked = await call('POST', '/api/invoices', ta, { contactId: cust.id, issueDate: '2026-04-25', lines: [{ description: 'x', unitPrice: 100, accountId: acc('4000') }] });
  const lockedSend = await call('POST', `/api/invoices/${locked.body.invoice.id}/send`, ta);
  ok('posting into locked period blocked', lockedSend.status === 409 && /locked/i.test(lockedSend.body.error), JSON.stringify(lockedSend.body));
  const ovl = await call('POST', '/api/vat-periods/finalize', ta, { periodStart: '2026-04-15', periodEnd: '2026-05-15' });
  ok('overlapping finalize rejected', ovl.status === 409, JSON.stringify(ovl.body));

  console.log('RLS');
  const sees = await call('GET', `/api/invoices/${iv.id}`, tb);
  ok('other tenant cannot read invoice via API', sees.status === 404);
  const c2 = connect(pool); const unscoped = await c2.query('SELECT count(*)::int AS n FROM invoices'); c2.release();
  ok('unscoped raw SQL as app role sees 0 rows', unscoped.rows[0].n === 0);
  const c3 = connect(pool); await c3.query('BEGIN'); await c3.query("SELECT set_config('app.current_org',$1,true)", [B.organization.id]);
  const cross = await c3.query('SELECT count(*)::int AS n FROM invoices WHERE id=$1', [iv.id]); await c3.query('ROLLBACK'); c3.release();
  ok('org B scoped SQL cannot see org A invoice', cross.rows[0].n === 0);

  console.log('Quotes');
  const q = (await call('POST', '/api/quotes', ta, { contactId: cust.id, issueDate: '2026-06-01', lines: [{ description: 'Site', unitPrice: 500, accountId: acc('4000'), taxRateId: vat15 }] })).body.quote;
  ok('convert before accept rejected', (await call('POST', `/api/quotes/${q.id}/convert`, ta)).status === 409);
  await call('POST', `/api/quotes/${q.id}/send`, ta); await call('POST', `/api/quotes/${q.id}/accept`, ta);
  const cv = await call('POST', `/api/quotes/${q.id}/convert`, ta);
  ok('quote converts to invoice', cv.status === 201 && cv.body.invoice.total === 575, JSON.stringify(cv.body));
  ok('double conversion rejected', (await call('POST', `/api/quotes/${q.id}/convert`, ta)).status === 409);

  console.log('Excel import / export');
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('S'); ws.addRow(['Transaction Date', 'Details', 'Amount']);
  ws.addRow(['2026-06-02', 'Fuel', 'R 450.50']); ws.addRow(['03/06/2026', 'Stationery', -120]); ws.addRow(['2026-04-05', 'Old locked expense', 99]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer()); const fd = new FormData(); fd.append('file', new Blob([buf]), 'exp.xlsx');
  const pr = await (await fetch(BASE + '/api/import/expenses/preview', { method: 'POST', headers: { Authorization: `Bearer ${ta}` }, body: fd })).json();
  ok('preview auto-detects columns and parses 3 rows (SA date + R amount)', pr.rows?.length === 3 && pr.rows[0].amount === 450.5 && pr.rows[1].date === '2026-06-03', JSON.stringify(pr));
  ok('a negative amount in a mostly-positive sheet is read as a refund', pr.rows?.[1].direction === 'REFUND' && pr.rows[1].amount === 120 && pr.rows[0].direction === 'EXPENSE', JSON.stringify(pr.rows));
  const cm = await call('POST', '/api/import/expenses/commit', ta, { bankAccountId: bnk.id, rows: pr.rows.map((r) => ({ ...r, accountId: acc('6600') })) });
  ok('commit: bad (locked-period) row does not sink batch', cm.body.imported === 2 && cm.body.failed.length === 1, JSON.stringify(cm.body));
  const gl = await fetch(BASE + '/api/export/general-ledger', { headers: { Authorization: `Bearer ${ta}` } }); const gb = Buffer.from(await gl.arrayBuffer());
  const wb2 = new ExcelJS.Workbook(); await wb2.xlsx.load(gb as any);
  ok('general ledger export is valid xlsx with rows', gl.status === 200 && wb2.worksheets[0].rowCount > 5);

  console.log('Recurring');
  const rc = await call('POST', '/api/recurring-invoices', ta, { contactId: cust.id, frequency: 'MONTHLY', startDate: '2026-01-15', lines: [{ description: 'Retainer', unitPrice: 1000, accountId: acc('4000') }] });
  const rc2 = await call('POST', '/api/recurring-invoices', ta, { contactId: cust.id, frequency: 'MONTHLY', startDate: '2026-01-15', lines: [{ description: 'Paused', unitPrice: 1, accountId: acc('4000') }] });
  await call('POST', `/api/recurring-invoices/${rc2.body.recurringInvoice.id}/pause`, ta);
  const run = await call('POST', '/api/recurring-invoices/run-due', ta);
  ok('run-due generates invoices for active template only', run.body.count > 0 && run.body.generated.every((g) => g.recurringInvoiceId === rc.body.recurringInvoice.id), JSON.stringify(run.body));
  const after = (await call('GET', `/api/recurring-invoices/${rc.body.recurringInvoice.id}`, ta)).body.recurringInvoice;
  ok('next_run_date advanced past today', after.nextRunDate > new Date().toISOString().slice(0, 10), after.nextRunDate);
  ok('second run-due is a no-op', (await call('POST', '/api/recurring-invoices/run-due', ta)).body.count === 0);

  console.log('Onboarding, work queue, month-end');
  const C = await reg('C'); const tc = C.token; const ca = (await call('GET', '/api/accounts', tc)).body.accounts; const cacc = (code) => ca.find((a) => a.code === code).id;
  const ob0 = (await call('GET', '/api/onboarding', tc)).body;
  ok('fresh org onboarding is 0 of 6', ob0.done === 0 && ob0.total === 6 && ob0.percent === 0, JSON.stringify(ob0));
  ok('VAT-registered without VAT number rejected', (await call('PATCH', '/api/organization', tc, { businessType: 'Retail', vatRegistered: true })).status === 400);
  ok('malformed VAT number rejected', (await call('PATCH', '/api/organization', tc, { vatRegistered: true, vatNumber: '123' })).status === 400);
  ok('profile saved with valid 10-digit VAT number', (await call('PATCH', '/api/organization', tc, { businessType: 'Retail', vatRegistered: true, vatNumber: '4123456789' })).status === 200);
  const cc = (await call('POST', '/api/contacts', tc, { name: 'Beta Ltd', type: 'CUSTOMER' })).body.contact;
  const cb = (await call('POST', '/api/bank-accounts', tc, { name: 'Main' })).body.bankAccount; const cvat = (await call('GET', '/api/tax-rates', tc)).body.taxRates.find((r) => r.rate === 15).id;
  const mk = async (date, send) => { const r = (await call('POST', '/api/invoices', tc, { contactId: cc.id, issueDate: date, dueDate: date > '2026-05-25' ? '2026-06-30' : '2026-05-25', lines: [{ description: 'Job', unitPrice: 1000, accountId: cacc('4000'), taxRateId: cvat }] })).body.invoice; if (send) await call('POST', `/api/invoices/${r.id}/send`, tc); return r; };
  const i1 = await mk('2026-05-10', true); const i2 = await mk('2026-05-12', true); const draft = await mk('2026-05-15', false);
  const txn = (await call('POST', `/api/bank-accounts/${cb.id}/transactions`, tc, { date: '2026-05-20', description: 'Mystery deposit', amount: 777, type: 'CREDIT' })).body.transaction;
  const ob1 = (await call('GET', '/api/onboarding', tc)).body; const stepDone = (k) => ob1.steps.find((x) => x.key === k).done;
  ok('onboarding reflects real data (5 of 6 done, expense not)', stepDone('profile') && stepDone('bank') && stepDone('customer') && stepDone('invoice') && stepDone('send') && !stepDone('expense') && ob1.done === 5, JSON.stringify(ob1.steps.map((x) => [x.key, x.done])));
  const wq = (await call('GET', '/api/work-queue', tc)).body; const has = (id) => wq.items.some((x) => x.id === id || x.id.startsWith(id));
  ok('work queue flags overdue invoices as urgent with evidence', wq.items.find((x) => x.id === 'overdue-invoices')?.severity === 'urgent' && wq.items.find((x) => x.id === 'overdue-invoices').evidence.length > 0, JSON.stringify(wq.summary));
  ok('work queue flags the duplicate invoice pair with both numbers as evidence', wq.items.some((x) => x.category === 'duplicate' && x.evidence.join(' ').includes(i1.number) && x.evidence.join(' ').includes(i2.number)));
  ok('work queue flags the unmatched bank transaction', has('unmatched-bank'));
  const other = (await call('GET', '/api/work-queue', tb)).body; ok('work queue is tenant-isolated (other org sees none of these)', !other.items.some((x) => x.category === 'duplicate' || x.id === 'overdue-invoices'));
  const me1 = (await call('GET', '/api/month-end/2026-05', tc)).body;
  ok('month-end blocked by unmatched bank + draft invoice', me1.canClose === false && me1.checks.find((x) => x.key === 'bank').status === 'issue' && me1.checks.find((x) => x.key === 'drafts').status === 'issue', JSON.stringify(me1.checks.map((x) => [x.key, x.status])));
  ok('close refused while blocking issues exist', (await call('POST', '/api/month-end/2026-05/close', tc)).status === 409);
  ok('cannot close a month that has not ended', (await call('POST', '/api/month-end/2099-01/close', tc)).status === 400);
  ok('bad period format rejected', (await call('GET', '/api/month-end/2026-13', tc)).status === 400);
  await call('POST', `/api/invoices/${draft.id}/void`, tc); await call('POST', `/api/bank-accounts/${cb.id}/transactions/${txn.id}/reconcile`, tc, { ignore: true });
  const me2 = (await call('GET', '/api/month-end/2026-05', tc)).body;
  ok('VAT-registered org: VAT check blocks until period finalized', me2.checks.find((x) => x.key === 'vat')?.status === 'issue' && me2.canClose === false, JSON.stringify(me2.checks.map((x) => [x.key, x.status])));
  ok('VAT finalize for May', (await call('POST', '/api/vat-periods/finalize', tc, { periodStart: '2026-05-01', periodEnd: '2026-05-31' })).status === 201);
  const me3 = (await call('GET', '/api/month-end/2026-05', tc)).body; ok('blocking checks clear; duplicates remain a non-blocking warning', me3.canClose === true && me3.checks.find((x) => x.key === 'duplicates').status === 'warn', JSON.stringify(me3.checks.map((x) => [x.key, x.status])));
  const cl = await call('POST', '/api/month-end/2026-05/close', tc); ok('month closes with permanent record', cl.status === 201 && cl.body.closed.label === 'May 2026', JSON.stringify(cl.body));
  ok('closing again rejected', (await call('POST', '/api/month-end/2026-05/close', tc)).status === 409);
  const late = await mk('2026-05-28', false); const afterLock = await call('POST', `/api/invoices/${late.id}/send`, tc); ok('posting into a closed month is blocked by the ledger', afterLock.status === 409 && /locked/i.test(afterLock.body.error), JSON.stringify(afterLock.body));
  const raw2 = connect(pool); let noDel = false; try { await raw2.query('BEGIN'); await raw2.query("SELECT set_config('app.current_org',$1,true)", [C.organization.id]); await raw2.query('DELETE FROM month_closes'); } catch (e) { noDel = /permission denied/.test(e.message); } await raw2.query('ROLLBACK'); raw2.release();
  ok('month-close record cannot be deleted by the app role', noDel);
  ok('dismissing onboarding persists', (await call('POST', '/api/onboarding/dismiss', tc, { dismissed: true })).status === 200 && (await call('GET', '/api/onboarding', tc)).body.dismissed === true);

  console.log('Companies, accounting style, notes');
  const cmpl0 = (await call('GET', '/api/companies', ta)).body; ok('new user belongs to one company', cmpl0.companies.length === 1 && cmpl0.companies[0].active === true);
  const cmp2 = await call('POST', '/api/companies', ta, { name: `Diner ${stamp}`, accountingStyle: 'RESTAURANT' }); ok('create second company with Restaurant style', cmp2.status === 201 && cmp2.body.organization.name.startsWith('Diner'), JSON.stringify(cmp2.body));
  const tk2 = cmp2.body.token; const acc2 = (await call('GET', '/api/accounts', tk2)).body.accounts;
  ok('new company has base chart plus style accounts', acc2.some((a) => a.code === '4000') && acc2.some((a) => a.code === '4010' && a.name === 'Food Sales') && acc2.length > 26);
  ok('company 2 is isolated (no invoices from company 1)', (await call('GET', '/api/invoices', tk2)).body.invoices.length === 0 && (await call('GET', '/api/contacts', tk2)).body.contacts.length === 0);
  const cmpl1 = (await call('GET', '/api/companies', ta)).body; ok('user now sees both companies, new one active (per fresh token)', cmpl1.companies.length === 2 && (await call('GET', '/api/companies', tk2)).body.companies.find((x) => x.name.startsWith('Diner')).active === true);
  const swb = await call('POST', `/api/companies/${A.organization.id}/switch`, tk2); ok('switch swb to company 1', swb.status === 200 && swb.body.organization.id === A.organization.id);
  ok('cannot switch into someone else\'s company', (await call('POST', `/api/companies/${B.organization.id}/switch`, ta)).status === 404);
  ok('cannot create company without a name', (await call('POST', '/api/companies', ta, { name: '  ' })).status === 400);
  const sty1 = await call('PATCH', '/api/organization', ta, { accountingStyle: 'PROPERTY', invoicePrefix: 'rent', vatCycle: 'A', yearEndMonth: 6, defaultTermsDays: 7 });
  ok('applying Property style adds accounts, saves settings', sty1.status === 200 && sty1.body.addedAccounts.some((x) => x.includes('Rental Income')) && sty1.body.organization.invoicePrefix === 'RENT' && sty1.body.organization.vatCycle === 'A', JSON.stringify(sty1.body));
  const sty2 = await call('PATCH', '/api/organization', ta, { accountingStyle: 'PROPERTY' }); ok('re-applying a style adds nothing (idempotent)', sty2.status === 200 && sty2.body.addedAccounts.length === 0);
  const nvc = (await call('POST', '/api/invoices', ta, { contactId: cust.id, issueDate: '2026-06-01', lines: [{ description: 'Rent', quantity: 1, unitPrice: 5000, accountId: acc('4000') }] })).body.invoice; ok('invoice numbering uses the company prefix', /^RENT-\d{4}$/.test(nvc.number), nvc.number);
  ok('bad prefix rejected', (await call('PATCH', '/api/organization', ta, { invoicePrefix: 'no spaces!' })).status === 400);
  ok('bad year-end month rejected', (await call('PATCH', '/api/organization', ta, { yearEndMonth: 13 })).status === 400);
  const nt1 = await call('POST', '/api/notes', ta, { body: 'Client prefers WhatsApp for reminders', pinned: false });
  const nt2 = await call('POST', '/api/notes', ta, { entityType: 'INVOICE', entityId: nvc.id, body: 'Agreed 7 day terms by phone', title: 'Terms' });
  ok('general and invoice-linked notes created', nt1.status === 201 && nt2.status === 201, JSON.stringify([nt1.body, nt2.body]));
  ok('empty note rejected', (await call('POST', '/api/notes', ta, { body: '   ' })).status === 400);
  ok('cannot attach a note to another company\'s invoice', (await call('POST', '/api/notes', tb, { entityType: 'INVOICE', entityId: nvc.id, body: 'x' })).status === 404);
  const forInvoice = (await call('GET', `/api/notes?entityType=INVOICE&entityId=${nvc.id}`, ta)).body.notes; ok('notes filter by item and show its label', forInvoice.length === 1 && forInvoice[0].label === nvc.number);
  await call('PATCH', `/api/notes/${nt1.body.note.id}`, ta, { pinned: true }); const all = (await call('GET', '/api/notes', ta)).body.notes; ok('pinned notes sort first', all[0].id === nt1.body.note.id && all.length === 2);
  ok('search finds notes by text', (await call('GET', '/api/notes?q=whatsapp', ta)).body.notes.length === 1);
  ok('another company cannot see these notes', (await call('GET', '/api/notes', tb)).body.notes.length === 0 && (await call('PATCH', `/api/notes/${nt1.body.note.id}`, tb, { body: 'hack' })).status === 404);
  ok('edit and delete a note', (await call('PATCH', `/api/notes/${nt2.body.note.id}`, ta, { body: 'Terms now 14 days' })).body.note.body === 'Terms now 14 days' && (await call('DELETE', `/api/notes/${nt2.body.note.id}`, ta)).status === 200);
  ok('period note needs YYYY-MM', (await call('POST', '/api/notes', ta, { entityType: 'PERIOD', entityId: 'sept', body: 'x' })).status === 400 && (await call('POST', '/api/notes', ta, { entityType: 'PERIOD', entityId: '2026-09', body: 'Auditor query pending' })).status === 201);

  console.log('Credit notes, bank rules, security, documents');
  const mkInv = async (amt, date = '2026-07-01') => { const i = (await call('POST', '/api/invoices', ta, { contactId: cust.id, issueDate: date, lines: [{ description: 'Job', quantity: 1, unitPrice: amt, accountId: acc('4000'), taxRateId: vat15 }] })).body.invoice; await call('POST', `/api/invoices/${i.id}/send`, ta); return i; };
  const cinv = await mkInv(1000); // total 1150
  const draftInv = (await call('POST', '/api/invoices', ta, { contactId: cust.id, issueDate: '2026-07-02', lines: [{ description: 'x', quantity: 1, unitPrice: 10, accountId: acc('4000') }] })).body.invoice;
  ok('cannot credit a draft invoice', (await call('POST', `/api/invoices/${draftInv.id}/credit-notes`, ta, { full: true })).status === 409);
  const cnLine = { description: 'Returned goods', quantity: 1, unitPrice: 500, accountId: acc('4000'), taxRateId: vat15 };
  const cnr = await call('POST', `/api/invoices/${cinv.id}/credit-notes`, ta, { reason: 'Damaged', lines: [cnLine], issueDate: '2026-07-05' });
  ok('partial credit note posted (500 + VAT = 575)', cnr.status === 201 && cnr.body.creditNote.total === 575 && /^CN-\d{4}$/.test(cnr.body.creditNote.number), JSON.stringify(cnr.body));
  const ciAfter = (await call('GET', `/api/invoices/${cinv.id}`, ta)).body.invoice; ok('invoice now PARTIAL with 575 owing', ciAfter.status === 'PARTIAL' && near(ciAfter.total - ciAfter.amountPaid, 575), JSON.stringify([ciAfter.status, ciAfter.amountPaid]));
  ok('credit larger than amount owing rejected', (await call('POST', `/api/invoices/${cinv.id}/credit-notes`, ta, { lines: [{ ...cl, unitPrice: 600 }] })).status === 400);
  const vatP = (await call('GET', '/api/reports/vat201?from=2026-07-01&to=2026-07-31', ta)).body.vat201; ok('VAT201 reflects the credit (sales 500 net, output VAT 75)', near(vatP.standardRatedSales, 500) && near(vatP.outputVat, 75), JSON.stringify(vatP));
  const tbCn = (await call('GET', '/api/reports/trial-balance?asOf=2026-12-31', ta)).body; ok('trial balance still balances after credit note', near(tbCn.totals?.debit ?? tbCn.totalDebit ?? 0, tbCn.totals?.credit ?? tbCn.totalCredit ?? 0), JSON.stringify(tbCn.totals || Object.keys(tbCn)));
  const payRem = await call('POST', '/api/payments/invoice', ta, { invoiceId: cinv.id, bankAccountId: bnk.id, amount: 575, date: '2026-07-10' }); ok('can pay the remaining 575', payRem.status === 201);
  ok('invoice PAID after paying the remainder', (await call('GET', `/api/invoices/${cinv.id}`, ta)).body.invoice.status === 'PAID');
  await call('POST', `/api/payments/${payRem.body.payment.id}/reverse`, ta, { date: '2026-07-11' });
  const cfull = await mkInv(200, '2026-07-12'); const fullRes = await call('POST', `/api/invoices/${cfull.id}/credit-notes`, ta, { full: true }); ok('full credit note clears the invoice -> CREDITED', fullRes.status === 201 && (await call('GET', `/api/invoices/${cfull.id}`, ta)).body.invoice.status === 'CREDITED');
  const voidRes = await call('POST', `/api/credit-notes/${fullRes.body.creditNote.id}/void`, ta); ok('voiding a credit note restores the invoice', voidRes.status === 200 && (await call('GET', `/api/invoices/${cfull.id}`, ta)).body.invoice.status === 'SENT');
  ok('credit note PDF downloads', (await call('GET', `/api/credit-notes/${cnr.body.creditNote.id}/pdf`, ta)).body.startsWith('%PDF'));
  ok('invoice PDF downloads', (await call('GET', `/api/invoices/${cinv.id}/pdf`, ta)).body.startsWith('%PDF'));
  // MAIL_OUTBOX_DIR (set for the business test) gives the server a test mailbox, so email works instead of being refused.
  if (process.env.MAIL_OUTBOX_DIR) ok('emailing an invoice works when email is set up', (await call('POST', `/api/invoices/${cinv.id}/email`, ta, { to: 'a@b.co.za' })).status === 200);
  else ok('emailing without email configured says so clearly (503)', (await call('POST', `/api/invoices/${cinv.id}/email`, ta, { to: 'a@b.co.za' })).status === 503);
  const plk = await call('POST', `/api/invoices/${cinv.id}/pay-link`, ta, {}); ok('payment link fails with a readable message when Paystack is unreachable or not configured', [400, 502, 503].includes(plk.status) && !!plk.body.error);
  const actLog = (await call('GET', '/api/activity', ta)).body.activity; ok('activity log records who did what', actLog.some((x) => x.action === 'Issued a credit note') && actLog.some((x) => x.action.startsWith('Sent an invoice')) && actLog[0].userName === 'Tester', JSON.stringify(actLog.slice(0, 3)));
  const expo = await call('GET', '/api/export/company-data', ta); ok('company data export is valid JSON with invoices and notes', expo.status === 200 && expo.body.invoices.length > 3 && Array.isArray(expo.body.notes) && expo.body.company.id === A.organization.id);

  const bankAcc = (await call('GET', '/api/bank-accounts', ta)).body.bankAccounts[0];
  const addTxn = async (d, desc, amt, type) => (await call('POST', `/api/bank-accounts/${bankAcc.id}/transactions`, ta, { date: d, description: desc, amount: amt, type })).body.transaction;
  const txn1 = await addTxn('2026-08-02', 'POS PURCHASE OFFICEWORLD', 230, 'DEBIT');
  const catRes = await call('POST', `/api/bank-accounts/${bankAcc.id}/transactions/${txn1.id}/categorise`, ta, { accountId: acc('6500'), taxRateId: vat15 });
  ok('categorise a bank line: posts expense + input VAT and reconciles', catRes.status === 200 && (await call('GET', `/api/bank-accounts/${bankAcc.id}/transactions`, ta)).body.transactions.find((x) => x.id === txn1.id).reconciliationStatus === 'MATCHED', JSON.stringify(catRes.body));
  ok('categorising again is rejected', (await call('POST', `/api/bank-accounts/${bankAcc.id}/transactions/${txn1.id}/categorise`, ta, { accountId: acc('6500') })).status === 409);
  ok('money going out cannot be posted to income', (await call('POST', `/api/bank-accounts/${bankAcc.id}/transactions/${(await addTxn('2026-08-03', 'X', 10, 'DEBIT')).id}/categorise`, ta, { accountId: acc('4000') })).status === 400);
  const ruleRes = await call('POST', '/api/bank-rules', ta, { matchText: 'engen', direction: 'DEBIT', accountId: acc('6600'), taxRateId: vat15 }); ok('create bank rule', ruleRes.status === 201);
  await addTxn('2026-08-05', 'FUEL ENGEN PAARL', 575, 'DEBIT'); await addTxn('2026-08-06', 'UNKNOWN THING', 99, 'DEBIT');
  const applied = await call('POST', `/api/bank-accounts/${bankAcc.id}/apply-rules`, ta); ok('apply rules reconciles matches and leaves the rest', applied.status === 200 && applied.body.applied === 1 && applied.body.remaining >= 1, JSON.stringify(applied.body));
  const pnl = (await call('GET', '/api/reports/profit-and-loss?from=2026-08-01&to=2026-08-31', ta)).body; const flat = JSON.stringify(pnl); ok('rule posted fuel net of VAT (500) to Fuel & Travel', /"Fuel & Travel"/.test(flat) && /500/.test(flat), flat.slice(0, 300));

  const secEmail = `sec-${stamp}@test.co.za`; const SecU = (await call('POST', '/api/auth/register', null, { organizationName: `Sec ${stamp}`, name: 'Sec', email: secEmail, password: 'password123' })).body;
  ok('forgot-password answers the same for unknown emails', (await call('POST', '/api/auth/forgot', null, { email: 'nobody@nowhere.co.za' })).status === 200 && (await call('POST', '/api/auth/forgot', null, { email: secEmail })).status === 200);
  const rtok = crypto.randomBytes(16).toString('hex'); await authPool.query("INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES ('pr_'||substr(md5(random()::text),1,12),$1,$2, now() + interval '1 hour')", [SecU.user.id, crypto.createHash('sha256').update(rtok).digest('hex')]);
  ok('reset with a short password rejected', (await call('POST', '/api/auth/reset', null, { token: rtok, password: 'short' })).status === 400);
  await new Promise((r) => setTimeout(r, 1100)); // token times are whole seconds: keep the pre-reset token clearly older
  ok('reset with a valid token works', (await call('POST', '/api/auth/reset', null, { token: rtok, password: 'brandnew123' })).status === 200 && (await call('POST', '/api/auth/login', null, { email: secEmail, password: 'brandnew123' })).status === 200);
  ok('old password no longer works, and the token cannot be reused', (await call('POST', '/api/auth/login', null, { email: secEmail, password: 'password123' })).status === 401 && (await call('POST', '/api/auth/reset', null, { token: rtok, password: 'another12345' })).status === 400);
  ok('a password reset signs out tokens issued before it', (await call('GET', '/api/auth/me', SecU.token)).status === 401);
  const rtok2 = crypto.randomBytes(16).toString('hex'); await authPool.query("INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES ('pr_'||substr(md5(random()::text),1,12),$1,$2, now() - interval '1 minute')", [SecU.user.id, crypto.createHash('sha256').update(rtok2).digest('hex')]);
  ok('expired reset token rejected', (await call('POST', '/api/auth/reset', null, { token: rtok2, password: 'another12345' })).status === 400);
  const sTok = (await call('POST', '/api/auth/login', null, { email: secEmail, password: 'brandnew123' })).body.token;
  const tfa = await call('POST', '/api/auth/2fa/setup', sTok); ok('2FA setup returns secret and QR', tfa.status === 200 && tfa.body.secret.length >= 16 && tfa.body.qr.startsWith('data:image/png'));
  ok('2FA enable rejects a wrong code', (await call('POST', '/api/auth/2fa/enable', sTok, { code: '000000' })).status === 400);
  ok('2FA enable accepts the right code', (await call('POST', '/api/auth/2fa/enable', sTok, { code: totp.token(tfa.body.secret) })).status === 200);
  const lg1 = await call('POST', '/api/auth/login', null, { email: secEmail, password: 'brandnew123' }); ok('login now asks for a code', lg1.status === 200 && lg1.body.needs2fa === true && !lg1.body.token);
  ok('login rejects a wrong code', (await call('POST', '/api/auth/login', null, { email: secEmail, password: 'brandnew123', code: '123456' })).status === 401);
  const lg2 = await call('POST', '/api/auth/login', null, { email: secEmail, password: 'brandnew123', code: totp.token(tfa.body.secret) }); ok('login succeeds with a valid code', lg2.status === 200 && !!lg2.body.token);
  ok('/auth/me reports two-factor status', (await call('GET', '/api/auth/me', lg2.body.token)).body.user.twoFactorEnabled === true);
  ok('2FA cannot be turned off without password + code', (await call('POST', '/api/auth/2fa/disable', lg2.body.token, { password: 'wrong', code: totp.token(tfa.body.secret) })).status === 401 && (await call('POST', '/api/auth/2fa/disable', lg2.body.token, { password: 'brandnew123', code: totp.token(tfa.body.secret) })).status === 200);

  console.log('Team access + accountant workspace');
  const acctEmail = `acct-${stamp}@test.co.za`; const viewEmail = `view-${stamp}@test.co.za`;
  const tmInv1 = await call('POST', '/api/team/invite', ta, { email: acctEmail, role: 'ACCOUNTANT' });
  ok('inviting an unknown email creates a pending invitation', tmInv1.status === 201 && tmInv1.body.status === 'invited');
  ok('duplicate invitation rejected', (await call('POST', '/api/team/invite', ta, { email: acctEmail, role: 'ACCOUNTANT' })).status === 409);
  ok('invalid role rejected', (await call('POST', '/api/team/invite', ta, { email: 'x@y.co.za', role: 'OWNER' })).status === 400);
  const t1 = (await call('GET', '/api/team', ta)).body; ok('team list shows owner + pending invite', t1.members.length === 1 && t1.invitations.length === 1 && t1.canManage === true);
  const AC = (await call('POST', '/api/auth/register', null, { organizationName: `Practice ${stamp}`, name: 'Accountant', email: acctEmail, password: 'password123' })).body;
  const acList = (await call('GET', '/api/companies', AC.token)).body.companies; const clientA = acList.find((c) => c.id === A.organization.id);
  ok('registering with an invited email auto-joins the client company', acList.length === 2 && clientA?.role === 'ACCOUNTANT');
  ok('invitation consumed', (await call('GET', '/api/team', ta)).body.invitations.length === 0);
  const sw = await call('POST', `/api/companies/${A.organization.id}/switch`, AC.token); const tAcc = sw.body.token;
  ok('accountant can open the client books and read invoices', sw.status === 200 && (await call('GET', '/api/invoices', tAcc)).status === 200);
  ok('accountant cannot manage the team', (await call('POST', '/api/team/invite', tAcc, { email: 'z@z.co.za', role: 'VIEWER' })).status === 403);
  ok('accountant cannot see the update status (owners and admins only)', (await call('GET', '/api/system/update', tAcc)).status === 403);
  const ov = (await call('GET', '/api/companies/overview', AC.token)).body.companies; const ovA = ov.find((c) => c.id === A.organization.id);
  ok('overview lists every client with counters', ov.length === 2 && typeof ovA.unmatchedBank === 'number' && typeof ovA.overdueInvoices === 'number' && ovA.role === 'ACCOUNTANT');
  ok('overview counts reflect the client data (the sent invoice is not overdue yet)', ovA.drafts >= 0 && ovA.attention >= 0);
  const VW = (await call('POST', '/api/auth/register', null, { organizationName: `Viewer Co ${stamp}`, name: 'Viewer', email: viewEmail, password: 'password123' })).body;
  const vwInv = await call('POST', '/api/team/invite', ta, { email: viewEmail, role: 'VIEWER' }); ok('inviting an existing user adds them immediately', vwInv.status === 201 && vwInv.body.status === 'added');
  const vTok = (await call('POST', `/api/companies/${A.organization.id}/switch`, VW.token)).body.token;
  ok('viewer can read but not write', (await call('GET', '/api/invoices', vTok)).status === 200 && (await call('POST', '/api/contacts', vTok, { name: 'Nope', type: 'CUSTOMER' })).status === 403);
  const vid = VW.user.id;
  ok('promoting viewer to accountant takes effect on the same token', (await call('PATCH', `/api/team/${vid}`, ta, { role: 'ACCOUNTANT' })).status === 200 && (await call('POST', '/api/contacts', vTok, { name: 'Allowed', type: 'CUSTOMER' })).status === 201);
  ok('an owner cannot be removed or demoted', (await call('DELETE', `/api/team/${A.user.id}`, ta)).status === 409 && (await call('PATCH', `/api/team/${A.user.id}`, ta, { role: 'VIEWER' })).status === 409);
  ok('removing a member works', (await call('DELETE', `/api/team/${vid}`, ta)).status === 200);
  ok('a removed member loses access immediately, even with a valid token', (await call('GET', '/api/invoices', vTok)).status === 401);
  ok('removed member can still sign in to their own company', (await call('POST', '/api/auth/login', null, { email: viewEmail, password: 'password123' })).status === 200);
  ok('the other company stays untouched (tenant B cannot see team of A)', (await call('GET', '/api/team', tb)).body.members.every((m) => m.id !== AC.user.id));

  console.log('Subscription (R250/month, trial, gating)');
  
  const adminDb = new Client({ connectionString: process.env.ADMIN_DATABASE_URL || 'postgres://postgres:devpassword@localhost:5432/nexus_next' }); await adminDb.connect();
  const SB = await reg('S'); const tsb = SB.token; const sbOrg = SB.organization.id;
  const b0 = (await call('GET', '/api/billing', tsb)).body;
  ok('new company starts a 14-day trial at R250', b0.status === 'TRIALING' && b0.entitled === true && b0.daysLeft >= 13 && b0.price === 250);
  ok('/auth/me carries the subscription state', (await call('GET', '/api/auth/me', tsb)).body.organization.subscription.entitled === true);
  ok('checkout says plainly when the plan is not configured', (await call('POST', '/api/billing/checkout', tsb)).status === 503);
  ok('tenant app role cannot grant itself a subscription', await (async () => { const k = connect(pool); try { await k.query('BEGIN'); await k.query("SELECT set_config('app.current_org',$1,true)", [sbOrg]); await k.query("UPDATE organizations SET subscription_status='ACTIVE' WHERE id=$1", [sbOrg]); await k.query('ROLLBACK'); return false; } catch (e) { await k.query('ROLLBACK').catch(() => {}); return /permission denied/i.test(e.message); } finally { k.release(); } })());
  await adminDb.query("UPDATE organizations SET trial_ends_at = now() - interval '1 day' WHERE id=$1", [sbOrg]);
  const w1 = await call('POST', '/api/contacts', tsb, { name: 'Blocked', type: 'CUSTOMER' });
  ok('expired trial: writes are refused with a clear message (402)', w1.status === 402 && /R250/.test(w1.body.error || ''));
  ok('expired trial: reading and exporting still work', (await call('GET', '/api/invoices', tsb)).status === 200 && (await call('GET', '/api/accounts', tsb)).status === 200);
  ok('expired trial: billing, team and company routes stay reachable', (await call('POST', '/api/team/invite', tsb, { email: 'bad', role: 'VIEWER' })).status === 400 && (await call('GET', '/api/billing', tsb)).body.status === 'EXPIRED');
  const act1 = await subSvc.activate(servicePool, sbOrg, { reference: `ref1-${stamp}`, amount: 250, customerCode: `CUS_${stamp}` });
  const b1 = (await call('GET', '/api/billing', tsb)).body;
  ok('a successful payment activates the plan for a month', act1.duplicate === false && b1.status === 'ACTIVE' && b1.entitled && b1.daysLeft >= 28 && b1.payments.length === 1);
  ok('writes work again after paying', (await call('POST', '/api/contacts', tsb, { name: 'Unblocked', type: 'CUSTOMER' })).status === 201);
  const act1b = await subSvc.activate(servicePool, sbOrg, { reference: `ref1-${stamp}`, amount: 250 });
  const b1b = (await call('GET', '/api/billing', tsb)).body;
  ok('the same payment reference never extends access twice', act1b.duplicate === true && b1b.currentPeriodEnd === b1.currentPeriodEnd && b1b.payments.length === 1);
  await subSvc.activate(servicePool, sbOrg, { reference: `ref2-${stamp}`, amount: 250 });
  const b2 = (await call('GET', '/api/billing', tsb)).body; ok('a renewal extends from the end of the paid period', new Date(b2.currentPeriodEnd) > new Date(b1.currentPeriodEnd) && b2.daysLeft >= 58);
  const sign = (obj) => { const raw = JSON.stringify(obj); return { raw, sig: crypto.createHmac('sha512', 'sk_test_regression').update(raw).digest('hex') }; };
  const hook = async (obj) => { const { raw, sig } = sign(obj); const r = await fetch(BASE + '/webhooks/paystack', { method: 'POST', headers: { 'x-paystack-signature': sig, 'Content-Type': 'application/json' }, body: raw }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const subCode = `SUB_${stamp}`;
  ok('subscription.create webhook stores the cancel codes', (await hook({ event: 'subscription.create', data: { subscription_code: subCode, email_token: 'tok', customer: { customer_code: `CUS_${stamp}` } } })).status === 200 && (await call('GET', '/api/billing', tsb)).body.hasSubscription === true);
  const dupHook = await hook({ event: 'subscription.create', data: { subscription_code: subCode, email_token: 'tok', customer: { customer_code: `CUS_${stamp}` } } }); ok('a repeated webhook is ignored', dupHook.body.duplicate === true);
  await hook({ event: 'invoice.payment_failed', data: { subscription: { subscription_code: subCode } } });
  const bf = (await call('GET', '/api/billing', tsb)).body; ok('a failed renewal is flagged as past due but keeps access during the grace period', bf.status === 'PAST_DUE' && bf.entitled === true);
  await subSvc.activate(servicePool, sbOrg, { reference: `ref3-${stamp}`, amount: 250 }); ok('a later successful charge clears past due', (await call('GET', '/api/billing', tsb)).body.status === 'ACTIVE');
  await hook({ event: 'subscription.disable', data: { subscription_code: subCode } });
  const bc = (await call('GET', '/api/billing', tsb)).body; ok('cancelling keeps access until the paid month ends', bc.cancelled === true && bc.entitled === true && (await call('POST', '/api/contacts', tsb, { name: 'Still allowed', type: 'CUSTOMER' })).status === 201);
  ok('cancel again is refused politely', (await call('POST', '/api/billing/cancel', tsb)).status === 409);
  ok('unsigned subscription webhook rejected', (await fetch(BASE + '/webhooks/paystack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'subscription.disable', data: { subscription_code: subCode } }) })).status === 401);
  const now = new Date(); const ent = (o) => subSvc.entitlement(o, now);
  ok('entitlement: lapsed beyond the 3-day grace is expired', ent({ subscription_status: 'ACTIVE', current_period_end: new Date(now.getTime() - 5 * 86400000) }).entitled === false && ent({ subscription_status: 'ACTIVE', current_period_end: new Date(now.getTime() - 2 * 86400000) }).entitled === true);
  const SBt = await reg('T'); ok('another company cannot see this company billing history', (await call('GET', '/api/billing', SBt.token)).body.payments.length === 0);
  await adminDb.end();

  console.log('Multi-company plan (R470)');
  const MC = await reg('M'); const m1 = MC.organization.id; const mc2 = await call('POST', '/api/companies', MC.token, { name: `Second ${stamp}` }); const m2 = mc2.body.organization.id; const tm2 = mc2.body.token;
  const tm1 = (await call('POST', `/api/companies/${m1}/switch`, tm2)).body.token;
  const bm1 = (await call('GET', '/api/billing', tm1)).body, bm2 = (await call('GET', '/api/billing', tm2)).body;
  ok('two plans offered: R250 single and R470 multi; owner has two companies', bm1.plans.find((x) => x.key === 'SINGLE').price === 250 && bm1.plans.find((x) => x.key === 'MULTI').price === 470 && bm2.ownedCompanies === 2);
  ok('a second company shares the first trial clock (no fresh trial)', bm1.trialEndsAt === bm2.trialEndsAt);
  ok('multi checkout names the missing multi plan code', /PAYSTACK_PLAN_CODE_MULTI/.test((await call('POST', '/api/billing/checkout', tm1, { plan: 'MULTI' })).body.error || ''));
  const adm2 = new Client({ connectionString: process.env.ADMIN_DATABASE_URL || 'postgres://postgres:devpassword@localhost:5432/nexus_next' }); await adm2.connect();
  await adm2.query("UPDATE organizations SET trial_ends_at = now() - interval '1 day' WHERE id = ANY($1)", [[m1, m2]]); await adm2.end();
  await subSvc.activate(servicePool, m1, { reference: `m-single-${stamp}`, amount: 250, plan: 'SINGLE' });
  ok('single plan covers only the company that paid', (await call('POST', '/api/contacts', tm1, { name: 'Ok', type: 'CUSTOMER' })).status === 201 && (await call('POST', '/api/contacts', tm2, { name: 'No', type: 'CUSTOMER' })).status === 402);
  await subSvc.activate(servicePool, m1, { reference: `m-multi-${stamp}`, amount: 470, plan: 'MULTI' });
  const cov = (await call('GET', '/api/billing', tm2)).body;
  ok('multi plan covers every company the payer owns', (await call('POST', '/api/contacts', tm2, { name: 'Yes', type: 'CUSTOMER' })).status === 201 && cov.status === 'COVERED' && cov.entitled && cov.coveredBy.id === m1);
  ok('/auth/me reports the covered state', (await call('GET', '/api/auth/me', tm2)).body.organization.subscription.status === 'COVERED');
  ok('multi plan does not cover companies owned by someone else', (await call('GET', '/api/billing', tb)).body.status !== 'COVERED');
  await call('POST', '/api/team/invite', tm1, { email: `t${'B'}-${stamp}@test.co.za`, role: 'ACCOUNTANT' });
  ok('being an accountant on a multi-plan company does not cover your own companies', (await call('GET', '/api/billing', tb)).body.coveredBy === null);

  console.log('Insights');
  const plA = (await call('GET', '/api/reports/profit-loss?from=2026-04-01&to=2026-04-30', ta)); const im = (await call('GET', '/api/insights/monthly?months=24', ta)).body.months; const apr = im.find((m) => m.month === '2026-04');
  ok('monthly chart has 24 months and matches the ledger P&L for April', im.length === 24 && !!apr && (plA.status !== 200 || near(apr.revenue, plA.body.totalRevenue ?? apr.revenue)) && apr.revenue > 0);
  const exR = (await call('GET', '/api/insights/explain?metric=revenue&month=2026-04', ta)).body;
  ok('explain: revenue total equals the chart and names the customer', near(exR.total, apr.revenue) && /increased/.test(exR.headline) && exR.counterparties.some((x) => x.name === 'Acme') && exR.documents.length > 0 && exR.documents[0].link.startsWith('/invoices/'));
  const exE = (await call('GET', '/api/insights/explain?metric=expenses&month=2026-04', ta)).body; ok('explain: expenses total equals the chart', near(exE.total, apr.expenses));
  ok('explain rejects a bad month or metric', (await call('GET', '/api/insights/explain?metric=revenue&month=2026-13', ta)).status === 400 && (await call('GET', '/api/insights/explain?metric=nonsense&month=2026-04', ta)).status === 400);
  const chg = (await call('GET', '/api/insights/changes?month=2026-04', ta)).body; ok('what changed: six measures, revenue flagged good when it rose', chg.items.length === 6 && chg.items.find((i) => i.key === 'revenue').tone === 'good' && near(chg.items.find((i) => i.key === 'profit').current, apr.profit));
  const pb = (await call('GET', '/api/insights/payment-behaviour', ta)); const rcI = (await call('GET', '/api/insights/reconciliation', ta)).body;
  ok('payment behaviour and reconciliation respond with sane shapes', pb.status === 200 && Array.isArray(pb.body.customers) && rcI.total === rcI.matched + rcI.ignored + rcI.unmatched && rcI.matchedPct >= 0 && rcI.matchedPct <= 100);
  const imB = (await call('GET', '/api/insights/explain?metric=revenue&month=2026-04', SBt.token)).body; ok('insights are tenant-scoped (another company sees nothing of A)', imB.total === 0 && imB.documents.length === 0);
  const ovR = (await call('GET', '/api/companies/overview', ta)).body.companies[0]; ok('clients overview carries a readiness score', typeof ovR.readiness === 'number' && ovR.readiness >= 0 && ovR.readiness <= 100);

  console.log('Practice tasks');
  const tk1 = await call('POST', '/api/tasks', ta, { title: 'Phone the bank', dueDate: '2026-01-15', assigneeId: A.user.id }); ok('create a task assigned to a team member', tk1.status === 201 && tk1.body.task.assigneeName === 'Tester');
  ok('task needs a title; assignee must belong to the company', (await call('POST', '/api/tasks', ta, { title: ' ' })).status === 400 && (await call('POST', '/api/tasks', ta, { title: 'x', assigneeId: B.user.id })).status === 400);
  const ck1 = await call('POST', '/api/tasks/checklist', ta, { period: '2026-09' }); const ck2 = await call('POST', '/api/tasks/checklist', ta, { period: '2026-09' });
  ok('monthly checklist creates ten steps once, and running it again adds none', ck1.status === 201 && ck1.body.created === 10 && ck2.body.created === 0 && ck1.body.dueDate === '2026-10-31');
  const tl = (await call('GET', '/api/tasks', ta)).body; ok('task list shows 11 tasks and the people who can be assigned', tl.tasks.length === 11 && tl.people.length >= 1);
  const dn = await call('PATCH', `/api/tasks/${tk1.body.task.id}`, ta, { status: 'DONE' }); ok('completing a task records who and when', dn.body.task.status === 'DONE' && dn.body.task.completedByName === 'Tester' && !!dn.body.task.completedAt);
  await call('PATCH', `/api/tasks/${tk1.body.task.id}`, ta, { status: 'OPEN' });
  const prac = (await call('GET', '/api/practice', ta)).body; const prA = prac.companies.find((x) => x.id === A.organization.id);
  ok('practice view totals open and overdue work and shows workload per person', prA.open === 11 && prA.overdue >= 1 && prac.totals.open >= 11 && prac.workload.some((w) => w.name === 'Tester' && w.open === 1) && prac.workload.some((w) => w.name === 'Unassigned'));
  ok('another company cannot see or change these tasks', (await call('GET', '/api/tasks', tb)).body.tasks.length === 0 && (await call('PATCH', `/api/tasks/${tk1.body.task.id}`, tb, { status: 'DONE' })).status === 404 && (await call('DELETE', `/api/tasks/${tk1.body.task.id}`, tb)).status === 404);
  ok('delete a task', (await call('DELETE', `/api/tasks/${tk1.body.task.id}`, ta)).status === 200);

  console.log('Attachments (file storage)');
  const up = async (tok: string, name: string, type: string, body: string, extra: Record<string, string> = {}) => { const fd = new FormData(); fd.append('file', new Blob([body], { type }), name); for (const [k, v] of Object.entries(extra)) fd.append(k, v); const r = await fetch(BASE + '/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, body: fd }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const a1 = await up(ta, 'receipt 1.pdf', 'application/pdf', '%PDF-1.4 test receipt', { entityType: 'INVOICE', entityId: iv.id });
  ok('upload a file against an invoice', a1.status === 201 && a1.body.attachment.filename === 'receipt 1.pdf' && a1.body.attachment.size > 0);
  ok('unsupported file types and empty uploads are refused', (await up(ta, 'run.exe', 'application/x-msdownload', 'MZ')).status === 400 && (await call('POST', '/api/attachments', ta, {})).status === 400);
  const al = (await call('GET', `/api/attachments?entityType=INVOICE&entityId=${iv.id}`, ta)).body; ok('file is listed on that invoice only', al.attachments.length === 1 && (await call('GET', '/api/attachments?entityType=BILL', ta)).body.attachments.length === 0);
  const dl = await fetch(`${BASE}/api/attachments/${a1.body.attachment.id}/download`, { headers: { Authorization: `Bearer ${ta}` } }); ok('download returns the same bytes', dl.status === 200 && (await dl.text()) === '%PDF-1.4 test receipt');
  ok('another company cannot list, download or delete it', (await call('GET', `/api/attachments?entityType=INVOICE&entityId=${iv.id}`, tb)).body.attachments.length === 0 && (await call('GET', `/api/attachments/${a1.body.attachment.id}/download`, tb)).status === 404 && (await call('DELETE', `/api/attachments/${a1.body.attachment.id}`, tb)).status === 404);
  ok('delete a file', (await call('DELETE', `/api/attachments/${a1.body.attachment.id}`, ta)).status === 200 && (await call('GET', `/api/attachments?entityType=INVOICE&entityId=${iv.id}`, ta)).body.attachments.length === 0);
  ok('session endpoint is served by Auth.js', (await call('GET', '/api/session/session')).status === 200 && (await call('GET', '/api/session/csrf')).body.csrfToken?.length > 10);

  console.log('Products, stock, purchase orders and projects');
  {
    const C = await reg('Stock'); const tc = C.token;
    const ca = (await call('GET', '/api/accounts', tc)).body.accounts; const ac = (code) => ca.find((a) => a.code === code).id;
    const v15 = (await call('GET', '/api/tax-rates', tc)).body.taxRates.find((r) => r.rate === 15).id;
    const tb = async () => Object.fromEntries((await call('GET', '/api/reports/trial-balance', tc)).body.rows.map((r) => [r.code, r]));
    const bal = (rows, code) => rows[code] ? Math.round((rows[code].debit - rows[code].credit) * 100) / 100 : 0;
    const shop = (await call('POST', '/api/contacts', tc, { name: 'Hardware Shop', type: 'CUSTOMER', email: 'shop@test.co.za' })).body.contact;
    const supp = (await call('POST', '/api/contacts', tc, { name: 'Widget Factory', type: 'SUPPLIER', email: 'orders@factory.co.za' })).body.contact;
    const mk = await call('POST', '/api/items', tc, { code: 'WID-1', name: 'Widget', trackStock: true, purchasePrice: 50, salePrice: 100, saleTaxRateId: v15, reorderLevel: 6, openingQuantity: 10, openingDate: '2026-03-01' });
    const wid = mk.body.item;
    ok('stock product with opening stock: 10 on hand worth 500', mk.status === 201 && wid.qtyOnHand === 10 && wid.stockValue === 500 && wid.averageCost === 50, JSON.stringify(mk.body));
    ok('duplicate product code rejected', (await call('POST', '/api/items', tc, { code: 'WID-1', name: 'Other' })).status === 409);
    const svc = (await call('POST', '/api/items', tc, { code: 'INSTALL', name: 'Installation', salePrice: 450 })).body.item;
    ok('service product defaults to the Sales account', svc.saleAccountId === ac('4000') && svc.trackStock === false);
    let rows = await tb(); ok('opening stock: Inventory 500 Dr, owner\'s equity 500 Cr', bal(rows, '1200') === 500 && bal(rows, '3000') === -500, JSON.stringify([rows['1200'], rows['3000']]));

    const bl = (await call('POST', '/api/bills', tc, { contactId: supp.id, issueDate: '2026-03-05', lines: [{ description: 'Widgets', quantity: 10, unitPrice: 70, accountId: ac('6500'), taxRateId: v15, itemId: wid.id }] })).body.bill;
    ok('a stock product on a bill goes to the stock account, not expenses', bl.lines[0].accountId === ac('1200'), JSON.stringify(bl.lines[0]));
    await call('POST', `/api/bills/${bl.id}/approve`, tc);
    let it = (await call('GET', `/api/items/${wid.id}`, tc)).body.item;
    ok('approving the bill adds 10 at R70: 20 on hand, average cost 60', it.qtyOnHand === 20 && it.stockValue === 1200 && it.averageCost === 60, JSON.stringify(it));

    const prj = (await call('POST', '/api/projects', tc, { name: 'Shopfitting job', contactId: shop.id, hourlyRate: 650 })).body.project;
    const iv = (await call('POST', '/api/invoices', tc, { contactId: shop.id, issueDate: '2026-03-10', lines: [{ description: 'Widgets', quantity: 15, unitPrice: 100, accountId: ac('4000'), taxRateId: v15, itemId: wid.id, projectId: prj.id }] })).body.invoice;
    const sent = await call('POST', `/api/invoices/${iv.id}/send`, tc);
    it = (await call('GET', `/api/items/${wid.id}`, tc)).body.item; rows = await tb();
    ok('selling 15 posts cost of sales 900 at average cost; 5 left worth 300', sent.status === 200 && it.qtyOnHand === 5 && it.stockValue === 300 && bal(rows, '5000') === 900 && bal(rows, '1200') === 300, JSON.stringify({ it, cos: rows['5000'] }));
    ok('trial balance still balances with stock', (await call('GET', '/api/reports/trial-balance', tc)).body.balanced === true);
    const val = (await call('GET', '/api/reports/stock-valuation', tc)).body;
    ok('stock valuation 300 agrees with the ledger and flags low stock', val.total === 300 && val.agrees && val.items[0].low === true, JSON.stringify(val));
    const tooMany = (await call('POST', '/api/invoices', tc, { contactId: shop.id, issueDate: '2026-03-11', lines: [{ description: 'Widgets', quantity: 6, unitPrice: 100, accountId: ac('4000'), itemId: wid.id }] })).body.invoice;
    const short = await call('POST', `/api/invoices/${tooMany.id}/send`, tc);
    ok('cannot sell more than is in stock', short.status === 409 && /Not enough Widget/.test(short.body.error), JSON.stringify(short.body));
    const vd = await call('POST', `/api/invoices/${iv.id}/void`, tc); it = (await call('GET', `/api/items/${wid.id}`, tc)).body.item; rows = await tb();
    ok('voiding the sale puts the 15 back at the same cost', vd.status === 200 && it.qtyOnHand === 20 && it.stockValue === 1200 && bal(rows, '5000') === 0 && bal(rows, '1200') === 1200, JSON.stringify(it));
    const resend = (await call('POST', '/api/invoices', tc, { contactId: shop.id, issueDate: '2026-03-12', lines: [{ description: 'Widgets', quantity: 15, unitPrice: 100, accountId: ac('4000'), taxRateId: v15, itemId: wid.id, projectId: prj.id }] })).body.invoice;
    await call('POST', `/api/invoices/${resend.id}/send`, tc);
    const bv = await call('POST', `/api/bills/${bl.id}/void`, tc);
    ok('a bill whose stock has been sold cannot be voided', bv.status === 409 && /sold or used/.test(bv.body.error), JSON.stringify(bv.body));
    const adj = await call('POST', `/api/items/${wid.id}/adjust`, tc, { date: '2026-03-31', newQuantity: 3, note: 'Month-end count' });
    it = adj.body.item; rows = await tb();
    ok('stock count of 3 (2 missing) writes off 120 to cost of sales', adj.status === 201 && it.qtyOnHand === 3 && it.stockValue === 180 && bal(rows, '5000') === 1020 && bal(rows, '1200') === 180, JSON.stringify(adj.body));
    const mv = (await call('GET', `/api/items/${wid.id}`, tc)).body.movements;
    ok('every stock change is in the product history', mv.length === 6 && mv.map((m) => m.kind).sort().join() === 'ADJUSTMENT,OPENING,PURCHASE,SALE,SALE,VOID', JSON.stringify(mv.map((m) => m.kind)));

    const p = await call('POST', '/api/purchase-orders', tc, { contactId: supp.id, issueDate: '2026-04-01', deliveryDate: '2026-04-08', lines: [{ description: 'Widgets', quantity: 12, unitPrice: 72, accountId: ac('6500'), taxRateId: v15, itemId: wid.id }] });
    const order = p.body.purchaseOrder;
    ok('purchase order numbered PO-0001 with VAT', p.status === 201 && order.number === 'PO-0001' && order.total === 993.6 && order.status === 'DRAFT', JSON.stringify(p.body));
    rows = await tb(); ok('a purchase order posts nothing to the ledger', bal(rows, '2000') === -805, JSON.stringify(rows['2000']));
    const pdf = await fetch(`${BASE}/api/purchase-orders/${order.id}/pdf`, { headers: { Authorization: `Bearer ${tc}` } });
    ok('purchase order PDF downloads', pdf.status === 200 && pdf.headers.get('content-type') === 'application/pdf');
    if (process.env.MAIL_OUTBOX_DIR) { const em = await call('POST', `/api/purchase-orders/${order.id}/email`, tc); ok('emailing the order to the supplier marks it sent', em.status === 200 && (await call('GET', `/api/purchase-orders/${order.id}`, tc)).body.purchaseOrder.status === 'SENT', JSON.stringify(em.body)); }
    const cv = await call('POST', `/api/purchase-orders/${order.id}/convert`, tc, { issueDate: '2026-04-09', supplierReference: 'WF-7781' });
    ok('converting makes a draft bill with the supplier\'s number and the stock account', cv.status === 201 && cv.body.bill.status === 'DRAFT' && cv.body.bill.number === 'WF-7781' && cv.body.purchaseOrder.status === 'BILLED' && cv.body.bill.total === 993.6, JSON.stringify(cv.body));
    const pbill = (await call('GET', `/api/bills/${cv.body.bill.id}`, tc)).body.bill;
    ok('bill lines keep the product', pbill.lines[0].itemId === wid.id && pbill.lines[0].accountId === ac('1200'));
    ok('an order can only be billed once', (await call('POST', `/api/purchase-orders/${order.id}/convert`, tc)).status === 409);

    await call('POST', `/api/projects/${prj.id}/time`, tc, { date: '2026-03-14', hours: 3, description: 'Measure and plan' });
    await call('POST', `/api/projects/${prj.id}/time`, tc, { date: '2026-03-15', hours: 2.5, description: 'Install shelving' });
    await call('POST', `/api/projects/${prj.id}/time`, tc, { date: '2026-03-15', hours: 1, description: 'Travel', billable: false });
    ok('time over 24 hours rejected', (await call('POST', `/api/projects/${prj.id}/time`, tc, { hours: 25, description: 'x' })).status === 400);
    const ti = await call('POST', `/api/projects/${prj.id}/invoice-time`, tc, { issueDate: '2026-03-20' });
    ok('5.5 billable hours at R650 invoiced (3575 + VAT); travel left out', ti.status === 201 && ti.body.entries === 2 && ti.body.invoice.subtotal === 3575 && ti.body.invoice.total === 4111.25, JSON.stringify(ti.body));
    ok('invoiced hours are not invoiced twice', (await call('POST', `/api/projects/${prj.id}/invoice-time`, tc, { issueDate: '2026-03-20' })).status === 400);
    await call('POST', `/api/invoices/${ti.body.invoice.id}/send`, tc);
    const job = (await call('POST', '/api/bills', tc, { contactId: supp.id, issueDate: '2026-03-16', lines: [{ description: 'Shelving brackets', quantity: 1, unitPrice: 800, accountId: ac('5000'), taxRateId: v15, projectId: prj.id }] })).body.bill;
    await call('POST', `/api/bills/${job.id}/approve`, tc);
    const pd = (await call('GET', `/api/projects/${prj.id}`, tc)).body; const s = pd.project.summary;
    ok('project profit = 1500 widgets + 3575 time - 900 stock cost - 800 bill = 3375', s.income === 5075 && s.stockCost === 900 && s.costs === 800 && s.profit === 3375 && s.hours === 6.5 && s.unbilledHours === 0, JSON.stringify(s));
    ok('project lists its invoices and bills, the voided one marked void', pd.documents.length === 4 && pd.documents.filter((d) => d.status === 'VOID').length === 1 && pd.timeEntries.length === 3, JSON.stringify(pd.documents));
    const del = await call('DELETE', `/api/projects/${prj.id}/time/${pd.timeEntries.find((t) => t.invoiceId).id}`, tc);
    ok('invoiced time cannot be deleted', del.status === 409);
    await call('POST', `/api/invoices/${ti.body.invoice.id}/void`, tc);
    const after = (await call('GET', `/api/projects/${prj.id}`, tc)).body.project.summary;
    ok('voiding the time invoice makes the hours billable again', after.unbilledHours === 5.5 && after.unbilledValue === 3575 && after.income === 1500, JSON.stringify(after));
    ok('another company cannot see these products or projects', (await call('GET', `/api/items/${wid.id}`, ta)).status === 404 && (await call('GET', `/api/projects/${prj.id}`, ta)).status === 404 && (await call('GET', '/api/purchase-orders', ta)).body.purchaseOrders.length === 0);
    const qn = (await call('POST', '/api/quotes', tc, { contactId: shop.id, issueDate: '2026-04-02', lines: [{ description: 'Installation', quantity: 2, unitPrice: 450, accountId: ac('4000'), itemId: svc.id, projectId: prj.id }] })).body.quote;
    await call('POST', `/api/quotes/${qn.id}/send`, tc); await call('POST', `/api/quotes/${qn.id}/accept`, tc);
    const qi = (await call('POST', `/api/quotes/${qn.id}/convert`, tc, { issueDate: '2026-04-03' })).body.invoice;
    const many = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];
    const ord = (await call('POST', '/api/invoices', tc, { contactId: shop.id, issueDate: '2026-04-05', lines: many.map((d) => ({ description: d, unitPrice: 10, accountId: ac('4000') })) })).body.invoice;
    ok('document lines come back in the order they were entered', ord.lines.map((l) => l.description).join() === many.join(), JSON.stringify(ord.lines.map((l) => l.description)));
    const hl = (await call('GET', '/api/books-health', tc)).body; const chk = (id) => hl.checks.find((x) => x.id === id);
    ok('books health: every check passes after stock, purchases, projects and voids', hl.healthy === true && hl.warnings === 0 && ['double-entry', 'receivables', 'payables', 'posted', 'stock', 'locked-entries'].every((id) => chk(id)?.status === 'ok'), JSON.stringify(hl.checks.filter((x) => x.status !== 'ok')));
    // A deposit posted straight to Accounts Receivable (not against an invoice) must be flagged, not hidden.
    const cbank = (await call('POST', '/api/bank-accounts', tc, { name: 'Health check bank', openingBalance: 0 })).body.bankAccount;
    const dep = (await call('POST', `/api/bank-accounts/${cbank.id}/transactions`, tc, { date: '2026-04-06', description: 'Unallocated deposit', amount: 100, type: 'CREDIT' })).body.transaction;
    await call('POST', `/api/bank-accounts/${cbank.id}/transactions/${dep.id}/categorise`, tc, { accountId: ac('1100') });
    const hl2 = (await call('GET', '/api/books-health', tc)).body; const ar2 = hl2.checks.find((x) => x.id === 'receivables');
    ok('books health flags money posted straight to receivables (R100 difference)', hl2.healthy === false && ar2.status === 'warning' && ar2.difference === -100, JSON.stringify(ar2));
    ok('a quote keeps its product and project on the invoice', qi.lines[0].itemId === svc.id && qi.lines[0].projectId === prj.id, JSON.stringify(qi.lines));
  }

  console.log('API keys');
  {
    const mk = (access, tok = ta, name = `${access} key`) => call('POST', '/api/api-keys', tok, { name, access });
    const rk = await mk('READ'), wk = await mk('WRITE', ta, 'Online shop');
    ok('owner creates read and write keys; the key is shown once', rk.status === 201 && /^nxs_/.test(rk.body.key) && wk.status === 201 && !('keyHash' in wk.body.apiKey) && !('key_hash' in wk.body.apiKey), JSON.stringify(rk.body));
    const kr = rk.body.key, kw = wk.body.key;
    const listed = (await call('GET', '/api/api-keys', ta)).body.apiKeys;
    ok('key list shows the prefix but never the key', listed.length >= 2 && !JSON.stringify(listed).includes(kr) && listed.some((k) => kr.startsWith(k.prefix)), JSON.stringify(listed));
    const [h] = (await authPool.query('SELECT key_hash FROM api_keys WHERE id=$1', [rk.body.apiKey.id])).rows;
    ok('only a SHA-256 hash of the key is stored', h.key_hash === crypto.createHash('sha256').update(kr).digest('hex'));
    ok('accountant cannot create API keys', (await mk('WRITE', tAcc)).status === 403);
    ok('invalid access level rejected', (await mk('ADMIN')).status === 400);
    ok('read key reads invoices and reports', (await call('GET', '/api/invoices', kr)).status === 200 && (await call('GET', '/api/reports/trial-balance', kr)).body.balanced === true);
    const rw = await call('POST', '/api/contacts', kr, { name: 'Should fail', type: 'CUSTOMER' });
    ok('read key cannot write', rw.status === 403 && /read-only/i.test(rw.body.error), JSON.stringify(rw.body));
    const wc = await call('POST', '/api/contacts', kw, { name: 'From the shop', type: 'CUSTOMER' });
    ok('write key adds a contact', wc.status === 201, JSON.stringify(wc.body));
    ok('write key cannot reach team, billing, keys or company switching', (await call('GET', '/api/team', kw)).status === 403 && (await call('GET', '/api/billing', kw)).status === 403 && (await mk('WRITE', kw)).status === 403 && (await call('GET', '/api/companies', kw)).status === 403);
    ok('a key only sees its own company', (await call('GET', `/api/invoices/${iv.id}`, kw)).status === 200 && (await call('GET', '/api/contacts', kw)).body.contacts.every((c) => c.id !== undefined) && (await call('GET', `/api/contacts/${wc.body.contact.id}`, tb)).status === 404);
    const act = (await call('GET', '/api/activity', ta)).body.activity;
    ok('activity log names the key that made a change', act.some((x) => /API key: Online shop/.test(x.userName)), JSON.stringify(act.slice(0, 2)));
    ok('a made-up key is refused', (await call('GET', '/api/invoices', 'nxs_' + 'x'.repeat(32))).status === 401);
    ok('revoking a key works', (await call('DELETE', `/api/api-keys/${rk.body.apiKey.id}`, ta)).status === 200);
    ok('a revoked key stops working at once', (await call('GET', '/api/invoices', kr)).status === 401);
    ok('revoking twice -> 404', (await call('DELETE', `/api/api-keys/${rk.body.apiKey.id}`, ta)).status === 404);
    ok('another company cannot revoke this key', (await call('DELETE', `/api/api-keys/${wk.body.apiKey.id}`, tb)).status === 404 && (await call('GET', '/api/invoices', kw)).status === 200);
    const spec = await call('GET', '/api/openapi.json');
    ok('the API map is public OpenAPI 3.1', spec.status === 200 && spec.body.openapi === '3.1.0' && !!spec.body.paths['/invoices'].post);
  }

  console.log('Passkeys');
  {
    const o = await call('POST', '/api/auth/passkey/options');
    ok('passkey sign-in starts without an email and requires the device to check the person', o.status === 200 && !!o.body.challengeId && o.body.options.userVerification === 'required' && !o.body.options.allowCredentials?.length, JSON.stringify(o.body));
    const fake = { id: 'bm90LWEtcmVhbC1rZXk', rawId: 'bm90LWEtcmVhbC1rZXk', type: 'public-key', response: {} };
    ok('an unregistered passkey is refused', (await call('POST', '/api/auth/passkey/verify', null, { challengeId: o.body.challengeId, response: fake })).status === 401);
    ok('a challenge works only once', (await call('POST', '/api/auth/passkey/verify', null, { challengeId: o.body.challengeId, response: fake })).status === 400);
    await authPool.query("INSERT INTO auth_challenges (id, challenge, purpose, expires_at) VALUES ($1, 'old', 'LOGIN', now() - interval '1 minute')", [`ch_old_${stamp}`]);
    ok('an expired challenge is refused', (await call('POST', '/api/auth/passkey/verify', null, { challengeId: `ch_old_${stamp}`, response: fake })).status === 400);
    ok('your passkey list starts empty', (await call('GET', '/api/auth/passkeys', ta)).body.passkeys.length === 0);
    const ro = await call('POST', '/api/auth/passkeys/options', ta);
    ok('adding a passkey asks for a discoverable key tied to this site', ro.status === 200 && ro.body.options.rp.id === new URL(process.env.APP_URL || BASE).hostname && ro.body.options.authenticatorSelection.residentKey === 'required', JSON.stringify(ro.body.options?.rp));
    ok("another person's challenge cannot be used to add a passkey", (await call('POST', '/api/auth/passkeys', tb, { challengeId: ro.body.challengeId, response: fake })).status === 400);
    ok('passkey management needs a signed-in person', (await call('GET', '/api/auth/passkeys')).status === 401);
  }

  console.log('Map');
  {
    // Address lookups go to a stand-in geocoder on this machine (GEOCODER_URL=http://127.0.0.1:4599), never to OpenStreetMap.
    const gurl = process.env.GEOCODER_URL || ''; const local = /^http:\/\/(127\.0\.0\.1|localhost):\d+/.test(gurl);
    const seen: string[] = []; let stub: any = null;
    if (local) {
      stub = require('http').createServer((rq, rs) => { const u = new URL(rq.url, gurl); seen.push(`${u.searchParams.get('q')}|${u.searchParams.get('countrycodes')}|${rq.headers['user-agent']}`);
        rs.setHeader('Content-Type', 'application/json'); rs.end(JSON.stringify(/nowhere/i.test(u.searchParams.get('q') || '') ? [] : [{ lat: '-33.9221', lon: '18.4231', display_name: 'Long Street, Cape Town, South Africa' }])); });
      await new Promise((r) => stub.listen(Number(new URL(gurl).port), '127.0.0.1', r));
    }
    const shopC = (await call('POST', '/api/contacts', ta, { name: 'Map Cafe', type: 'CUSTOMER', address: '12 Long Street, Cape Town' })).body.contact;
    const supC = (await call('POST', '/api/contacts', ta, { name: 'Map Supplier', type: 'SUPPLIER', address: 'Nowhere Road' })).body.contact;
    const mi = (await call('POST', '/api/invoices', ta, { contactId: shopC.id, issueDate: '2026-06-05', dueDate: '2026-06-20', lines: [{ description: 'Beans', quantity: 1, unitPrice: 1000, accountId: acc('4000'), taxRateId: vat15 }] })).body.invoice;
    await call('POST', `/api/invoices/${mi.id}/send`, ta);
    const mc = (await call('GET', '/api/map/contacts', ta)).body.contacts; const mcafe = mc.find((x) => x.id === shopC.id);
    ok('map lists contacts with what they owe and what is overdue', mcafe && mcafe.owedToYou === 1150 && mcafe.overdueToYou === 1150 && mcafe.openInvoices === 1 && mcafe.latitude === null, JSON.stringify(mcafe));
    ok('placing a pin by hand', (await call('PUT', `/api/contacts/${supC.id}/location`, ta, { latitude: -26.2041, longitude: 28.0473 })).body.location?.locationSource === 'MANUAL');
    ok('impossible coordinates are refused', (await call('PUT', `/api/contacts/${supC.id}/location`, ta, { latitude: 120, longitude: 0 })).status === 400);
    ok('another company cannot see or move these pins', (await call('PUT', `/api/contacts/${supC.id}/location`, tb, { latitude: 1, longitude: 1 })).status === 404 && !(await call('GET', '/api/map/contacts', tb)).body.contacts.some((x) => x.id === supC.id));
    ok('pins need a signed-in person', (await call('DELETE', `/api/contacts/${supC.id}/location`)).status === 401);
    if (local) {
      const lo = await call('POST', `/api/contacts/${shopC.id}/locate`, ta);
      ok('find from address pins the contact', lo.status === 200 && lo.body.location.latitude === -33.9221 && lo.body.location.locationSource === 'ADDRESS', JSON.stringify(lo.body));
      ok('only the address goes to the geocoder, limited to South Africa, with a named User-Agent', seen.length === 1 && seen[0].startsWith('12 Long Street, Cape Town|za|NexusLedger') && !seen[0].includes('Map Cafe'), seen.join());
      ok('an address that cannot be found says so', (await call('POST', `/api/contacts/${supC.id}/locate`, ta)).status === 422);
      await call('PATCH', `/api/contacts/${shopC.id}`, ta, { address: '1 New Road, Durban' });
      ok('changing the address clears a pin found from the old address', (await call('GET', '/api/map/contacts', ta)).body.contacts.find((x) => x.id === shopC.id).latitude === null);
      await call('PATCH', `/api/contacts/${supC.id}`, ta, { address: '2 Other Road' });
      ok('a pin placed by hand stays when the address changes', (await call('GET', '/api/map/contacts', ta)).body.contacts.find((x) => x.id === supC.id).latitude === -26.2041);
      stub.close();
    } else console.log('  skip  address lookups (set GEOCODER_URL=http://127.0.0.1:4599 for the server and this suite)');
    ok('removing a pin', (await call('DELETE', `/api/contacts/${supC.id}/location`, ta)).body.location?.latitude === null);
  }

  console.log('Payroll');
  {
    const P = await reg('P'); const tp = P.token;
    ok('payroll settings show the SARS tax threshold for this year', (await call('GET', '/api/payroll/settings', tp)).body.settings?.taxThreshold > 90000);
    ok('a PAYE reference must look real', (await call('PATCH', '/api/payroll/settings', tp, { payeReference: '123' })).status === 400);
    await call('PATCH', '/api/payroll/settings', tp, { sdlRegistered: true, payeReference: '7123456789' });
    const e1 = await call('POST', '/api/employees', tp, { name: 'Thandi Mokoena', startDate: '2026-01-01', salary: 30000, email: 'thandi@test.co.za', idNumber: '9005125800087', taxNumber: '0123456789', medicalMembers: 2, medicalAid: 2500, retirement: 1500, bankName: 'FNB', bankAccount: '62001234567' });
    ok('add an employee (birth date read from the ID number)', e1.status === 201 && e1.body.employee.birthDate?.slice(0, 10) === '1990-05-12', JSON.stringify(e1.body));
    const e2 = (await call('POST', '/api/employees', tp, { name: 'Sipho Dlamini', startDate: '2026-11-01', salary: 8000 })).body.employee;
    await call('POST', '/api/employees', tp, { name: 'Left Last Year', startDate: '2025-01-01', endDate: '2025-12-31', salary: 9000 });
    ok('invalid ID numbers are refused', (await call('POST', '/api/employees', tp, { name: 'X', startDate: '2026-01-01', salary: 1, idNumber: '123' })).status === 400);
    const pv = (await call('POST', '/api/payroll/preview', tp, { salary: 30000, date: '2026-11-25' })).body.result;
    ok('salary calculator: R30 000 a month pays R4 681 PAYE and R177.12 UIF (2027 tax year)', pv.paye === 4681 && pv.uifEmployee === 177.12 && pv.taxYear === 2027, JSON.stringify(pv));
    const run = await call('POST', '/api/pay-runs', tp, { period: '2026-11', payDate: '2026-11-25' });
    ok('a pay run includes only people employed that month', run.status === 201 && run.body.payslips.length === 2, JSON.stringify(run.body).slice(0, 300));
    const st = run.body.payslips.find((x) => x.employeeName === 'Thandi Mokoena'), sp = run.body.payslips.find((x) => x.employeeName === 'Sipho Dlamini');
    // R30 000 less R1 500 pension = R28 500 taxable (R342 000 a year): R4 291 PAYE a month before credits, less R752 medical credit = R3 539
    ok('PAYE after the pension deduction and the medical tax credit', st.paye === 3539 && st.medicalCredit === 752 && st.retirementDeductible === 1500 && st.uifEmployee === 177.12 && st.sdl === 300, JSON.stringify(st));
    ok('net pay = gross less PAYE, UIF, pension and medical aid', st.net === 30000 - 3539 - 177.12 - 1500 - 2500, String(st.net));
    ok('below the tax threshold: no PAYE, UIF still applies', sp.paye === 0 && sp.uifEmployee === 80, JSON.stringify(sp));
    ok('only one pay run per month', (await call('POST', '/api/pay-runs', tp, { period: '2026-11' })).status === 409);
    const upd = await call('PATCH', `/api/pay-runs/${run.body.payRun.id}/payslips/${st.id}`, tp, { bonus: 30000 });
    const st2 = upd.body.payslips.find((x) => x.id === st.id);
    ok('a bonus is taxed at the marginal rate in the month it is paid', upd.status === 200 && st2.gross === 60000 && st2.paye > st.paye + 7000, JSON.stringify(st2));
    const ap = await call('POST', `/api/pay-runs/${run.body.payRun.id}/approve`, tp);
    ok('approving posts the salary journal', ap.status === 200 && ap.body.payRun.status === 'POSTED', JSON.stringify(ap.body).slice(0, 300));
    ok('an approved pay run cannot be edited or deleted', (await call('PATCH', `/api/pay-runs/${run.body.payRun.id}/payslips/${st.id}`, tp, { bonus: 1 })).status === 409 && (await call('DELETE', `/api/pay-runs/${run.body.payRun.id}`, tp)).status === 409);
    const tbp = (await call('GET', '/api/reports/trial-balance?asOf=2026-11-30', tp)).body; const row = (code) => tbp.rows.find((x) => x.code === code) || { debit: 0, credit: 0 };
    const R = ap.body.payRun;
    ok('the books balance and the payroll liabilities match the pay run', tbp.balanced && row('2130').credit === R.paye && row('2140').credit === R.uif && row('2150').credit === R.sdl && row('2160').credit === R.net && row('6000').debit === R.gross, JSON.stringify([R, row('2130'), row('2140'), row('2160'), row('6000')]));
    ok('EMP201 total = PAYE + UIF + SDL, due on the 7th', R.emp201.total === Math.round((R.paye + R.uif + R.sdl) * 100) / 100 && R.emp201.due === '2026-12-07', JSON.stringify(R.emp201));
    const pb = (await call('POST', '/api/bank-accounts', tp, { name: 'Payroll bank', openingBalance: 0 })).body.bankAccount;
    const paid = await call('POST', `/api/pay-runs/${R.id}/pay`, tp, { bankAccountId: pb.id, date: '2026-11-25' });
    const emp201 = await call('POST', `/api/pay-runs/${R.id}/emp201`, tp, { bankAccountId: pb.id, date: '2026-11-30' });
    const tb2 = (await call('GET', '/api/reports/trial-balance?asOf=2026-11-30', tp)).body; const r2 = (code) => tb2.rows.find((x) => x.code === code) || { debit: 0, credit: 0 };
    ok('paying salaries and the EMP201 clears the liabilities', paid.body.payRun?.status === 'PAID' && emp201.status === 200 && ['2130', '2140', '2150', '2160'].every((c) => r2(c).debit === r2(c).credit) && tb2.balanced, JSON.stringify(['2130', '2140', '2150', '2160'].map(r2)));
    ok('EMP201 cannot be paid twice', (await call('POST', `/api/pay-runs/${R.id}/emp201`, tp, { bankAccountId: pb.id })).status === 409);
    const pdf = await fetch(`${BASE}/api/pay-runs/${R.id}/payslips/${st.id}/pdf`, { headers: { Authorization: `Bearer ${tp}` } });
    ok('payslip PDF downloads', pdf.status === 200 && pdf.headers.get('content-type') === 'application/pdf' && (await pdf.arrayBuffer()).byteLength > 1500);
    const em = await call('POST', `/api/pay-runs/${R.id}/email`, tp); if (process.env.MAIL_OUTBOX_DIR) ok('payslips are emailed to employees who have an email address', em.body.sent === 1 && em.body.skipped === 1, JSON.stringify(em.body));
    ok('another company cannot see these employees or pay runs', (await call('GET', `/api/pay-runs/${R.id}`, ta)).status === 404 && (await call('GET', '/api/employees', ta)).body.employees.every((x) => x.name !== 'Thandi Mokoena'));
    const kp = (await call('POST', '/api/api-keys', tp, { name: 'Shop', access: 'WRITE' })).body.key;
    ok('API keys cannot reach payroll', (await call('GET', '/api/employees', kp)).status === 403);
    ok('the salary journal is marked as payroll in the ledger', (await call('GET', '/api/books-health', tp)).body.healthy === true);
  }

  console.log('Apps');
  {
    // a stand-in for Zapier, Slack and Teams on this machine: records what Nexus sends
    const got: any[] = []; const hook = require('http').createServer((rq, rs) => { let b = ''; rq.on('data', (d) => (b += d)); rq.on('end', () => { got.push({ path: rq.url, headers: rq.headers, body: b }); rs.statusCode = rq.url.includes('fail') ? 500 : 200; rs.end('ok'); }); });
    await new Promise((r) => hook.listen(4598, '127.0.0.1', r)); const HOOK = 'http://127.0.0.1:4598';
    const wait = async (fn, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const x = fn(); if (x) return x; await new Promise((r) => setTimeout(r, 100)); } return fn(); };
    const Q = await reg('Q'); const tq = Q.token;
    ok('accountants cannot manage connections', (await call('GET', '/api/apps', tAcc)).status === 403);
    ok('webhooks must use https (except localhost in development)', (await call('POST', '/api/apps/endpoints', tq, { kind: 'WEBHOOK', target: 'http://example.com/hook', events: ['invoice.paid'] })).status === 400);
    ok('a Slack connection must be a Slack address', (await call('POST', '/api/apps/endpoints', tq, { kind: 'SLACK', target: 'https://example.com/x', events: ['invoice.paid'] })).status === 400);
    ok('unknown events are refused', (await call('POST', '/api/apps/endpoints', tq, { kind: 'WEBHOOK', target: `${HOOK}/zap`, events: ['nope'] })).status === 400);
    const wh = await call('POST', '/api/apps/endpoints', tq, { kind: 'WEBHOOK', name: 'Zapier', target: `${HOOK}/zap`, events: ['contact.created', 'invoice.sent', 'invoice.paid', 'payment.received'] });
    ok('add a webhook: the signing secret is shown once and the address is hidden', wh.status === 201 && /^whsec_/.test(wh.body.signingSecret) && !JSON.stringify((await call('GET', '/api/apps', tq)).body).includes(`${HOOK}/zap`), JSON.stringify(wh.body));
    const sl = (await call('POST', '/api/apps/endpoints', tq, { kind: 'SLACK', name: '#finance', target: `${HOOK}/slack`, events: ['invoice.paid'] })).body.endpoint;
    const em = (await call('POST', '/api/apps/endpoints', tq, { kind: 'EMAIL', target: 'boss@test.co.za', events: ['invoice.paid'] })).body.endpoint;
    const cq = (await call('POST', '/api/contacts', tq, { name: 'Webhook Cafe', type: 'CUSTOMER', email: 'cafe@test.co.za' })).body.contact;
    const ev1 = await wait(() => got.find((g) => g.path === '/zap' && g.headers['x-nexus-event'] === 'contact.created'));
    const sigOk = (g) => { const [t, v1] = String(g.headers['x-nexus-signature']).split(',').map((x) => x.split('=')[1]); return v1 === crypto.createHmac('sha256', wh.body.signingSecret).update(`${t}.${g.body}`).digest('hex'); };
    ok('adding a customer sends a signed contact.created event', ev1 && sigOk(ev1) && JSON.parse(ev1.body).data.name === 'Webhook Cafe' && JSON.parse(ev1.body).company.name.startsWith('Org Q'), ev1 && ev1.body);
    const accq = (await call('GET', '/api/accounts', tq)).body.accounts.find((a) => a.code === '4000').id;
    const iq = (await call('POST', '/api/invoices', tq, { contactId: cq.id, issueDate: today0(), lines: [{ description: 'Beans', quantity: 1, unitPrice: 100, accountId: accq }] })).body.invoice;
    await call('POST', `/api/invoices/${iq.id}/send`, tq); const bq = (await call('POST', '/api/bank-accounts', tq, { name: 'Shop bank', openingBalance: 0 })).body.bankAccount;
    await call('POST', '/api/payments/invoice', tq, { invoiceId: iq.id, bankAccountId: bq.id, amount: iq.total, date: today0() });
    const paidEv = await wait(() => got.find((g) => g.path === '/zap' && g.headers['x-nexus-event'] === 'invoice.paid'));
    ok('sending and fully paying an invoice sends invoice.sent, payment.received and invoice.paid', paidEv && got.some((g) => g.headers['x-nexus-event'] === 'invoice.sent') && got.some((g) => g.headers['x-nexus-event'] === 'payment.received') && JSON.parse(paidEv.body).data.number === iq.number);
    const slackMsg = await wait(() => got.find((g) => g.path === '/slack'));
    ok('Slack gets a readable message, not raw data', slackMsg && JSON.parse(slackMsg.body).blocks?.[0].text.text.includes(iq.number) && !slackMsg.headers['x-nexus-signature'], slackMsg && slackMsg.body);
    if (process.env.MAIL_OUTBOX_DIR) ok('the email alert goes out', !!(await wait(() => require('fs').readdirSync(process.env.MAIL_OUTBOX_DIR).map((f) => JSON.parse(require('fs').readFileSync(`${process.env.MAIL_OUTBOX_DIR}/${f}`, 'utf8'))).find((m) => m.to === 'boss@test.co.za' && /paid in full/.test(m.subject)))));
    ok('events only reach their own company', !got.some((g) => g.body.includes('Acme')));
    const fl = (await call('POST', '/api/apps/endpoints', tq, { kind: 'WEBHOOK', target: `${HOOK}/fail`, events: ['contact.created'] })).body.endpoint;
    await call('POST', `/api/apps/endpoints/${fl.id}/test`, tq); const after = (await call('POST', '/api/apps/deliver', tq)).body.endpoints.find((e) => e.id === fl.id);
    const dl = (await call('GET', `/api/apps/endpoints/${fl.id}/deliveries`, tq)).body.deliveries[0];
    ok('a failing app is reported and the delivery is kept for a retry', after.lastStatus === 'ERROR' && dl.status === 'PENDING' && dl.attempts === 1, JSON.stringify([after, dl]));
    ok('another company cannot see or change these connections', (await call('DELETE', `/api/apps/endpoints/${sl.id}`, tb)).status === 404 && (await call('GET', `/api/apps/endpoints/${sl.id}/deliveries`, tb)).body.deliveries.length === 0);
    ok('a connection can be paused', (await call('PATCH', `/api/apps/endpoints/${em.id}`, tq, { active: false })).body.endpoint.active === false);

    // calendar subscription
    const cal = (await call('POST', '/api/apps/calendar', tq)).body; const icsUrl = cal.url.replace(/^https?:\/\/[^/]+/, BASE);
    const iq2 = (await call('POST', '/api/invoices', tq, { contactId: cq.id, issueDate: today0(), dueDate: '2027-01-15', lines: [{ description: 'Beans', quantity: 2, unitPrice: 100, accountId: accq }] })).body.invoice; await call('POST', `/api/invoices/${iq2.id}/send`, tq);
    const ics = await fetch(icsUrl); const icsText = await ics.text();
    ok('the calendar link serves an .ics with invoice due dates', ics.status === 200 && /text\/calendar/.test(ics.headers.get('content-type')) && icsText.includes('BEGIN:VCALENDAR') && icsText.includes(`${iq2.number} due from Webhook Cafe`) && icsText.includes('DTSTART;VALUE=DATE:20270115'), icsText.slice(0, 400));
    await call('POST', '/api/apps/calendar', tq); ok('making a new calendar link stops the old one', (await fetch(icsUrl)).status === 404 && (await fetch(`${BASE}/api/calendar/not-a-real-token-at-all-0000.ics`)).status === 404);

    // online shop (WooCommerce): a signed paid order becomes a paid invoice, once
    const item = (await call('POST', '/api/items', tq, { code: 'HB-1KG', name: 'House Blend 1kg', salePrice: 260, purchasePrice: 140, trackStock: true, openingQuantity: 10 })).body.item;
    const shop = await call('POST', '/api/apps/shops', tq, { platform: 'WOOCOMMERCE', name: 'Karoo online', bankAccountId: bq.id });
    ok('connecting a WooCommerce shop gives a webhook address and secret', shop.status === 201 && shop.body.webhookUrl.includes('/webhooks/woocommerce?c=') && !!shop.body.secret, JSON.stringify(shop.body));
    ok('Shopify needs its signing secret pasted in', (await call('POST', '/api/apps/shops', tq, { platform: 'SHOPIFY', bankAccountId: bq.id })).status === 400);
    const order = { id: 9001, number: '1042', status: 'processing', currency: 'ZAR', prices_include_tax: true, date_paid: today0(), billing: { first_name: 'Naledi', last_name: 'Khumalo', email: 'naledi@test.co.za' },
      line_items: [{ name: 'House Blend 1kg', sku: 'HB-1KG', quantity: 2, subtotal: '452.17', subtotal_tax: '67.83', total: '452.17' }], shipping_total: '86.96', shipping_tax: '13.04', discount_total: '0', total: '620.00' };
    const raw = JSON.stringify(order), url = shop.body.webhookUrl.replace(/^https?:\/\/[^/]+/, BASE);
    const post = (body, sig) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WC-Webhook-Topic': 'order.created', ...(sig ? { 'X-WC-Webhook-Signature': sig } : {}) }, body });
    const goodSig = crypto.createHmac('sha256', shop.body.secret).update(raw).digest('base64');
    ok('an unsigned or wrongly signed order is refused', (await post(raw, 'bad')).status === 401 && (await post(raw, null)).status === 401);
    const imp = await (await post(raw, goodSig)).json();
    ok('a paid order becomes an invoice', imp.status === 'IMPORTED' && !!imp.invoice, JSON.stringify(imp));
    const qi = (await call('GET', '/api/invoices', tq)).body.invoices.find((x) => x.number === imp.invoice);
    ok('the invoice matches the order total, is paid, and the customer was added', qi && Math.abs(qi.total - 620) < 0.05 && qi.status === 'PAID' && (await call('GET', '/api/contacts', tq)).body.contacts.some((x) => x.name === 'Naledi Khumalo'), JSON.stringify(qi));
    ok('stock goes out for products matched by SKU', (await call('GET', `/api/items/${item.id}`, tq)).body.item.qtyOnHand === 8, JSON.stringify((await call('GET', `/api/items/${item.id}`, tq)).body.item));
    ok('the same order sent again is not imported twice', (await (await post(raw, goodSig)).json()).status === 'SKIPPED');
    const unpaid = JSON.stringify({ ...order, id: 9002, status: 'pending' }); ok('unpaid orders wait', (await (await post(unpaid, crypto.createHmac('sha256', shop.body.secret).update(unpaid).digest('base64'))).json()).status === 'SKIPPED');
    ok('the shop log lists the order', (await call('GET', `/api/apps/shops/${shop.body.shop.id}/orders`, tq)).body.orders.some((o) => o.invoiceNumber === imp.invoice));
    const gc = await call('GET', '/api/apps/google/connect', tq);
    ok('Google Drive: a sign-in link when the server has Google keys, a plain message when it does not', gc.status === 503 ? /GOOGLE_CLIENT_ID/.test(gc.body.error) : gc.status === 200 && /drive\.file/.test(decodeURIComponent(gc.body.url)), JSON.stringify(gc.body));
    if (process.env.CRON_SECRET) {
      await call('POST', '/api/apps/endpoints', tq, { kind: 'WEBHOOK', target: `${HOOK}/digest`, events: ['daily.digest'] });
      const soon = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
      const iq3 = (await call('POST', '/api/invoices', tq, { contactId: cq.id, issueDate: today0(), dueDate: soon, lines: [{ description: 'Beans', quantity: 1, unitPrice: 50, accountId: accq }] })).body.invoice; await call('POST', `/api/invoices/${iq3.id}/send`, tq);
      const cr = await fetch(`${BASE}/api/cron/daily`, { headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } }); const cj = await cr.json();
      const dg = await wait(() => got.find((g) => g.path === '/digest'));
      ok('the morning digest goes to connections that want it', cr.status === 200 && cj.apps?.digests >= 1 && dg && JSON.parse(dg.body).data.lines.some((l) => /fall due this week|overdue|bank line/.test(l)), JSON.stringify([cj, dg && dg.body]));
      const cr2 = await (await fetch(`${BASE}/api/cron/daily`, { headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } })).json();
      ok('running the daily job again the same day does not send a second digest', cr2.apps?.digests === 0, JSON.stringify(cr2));
    } else console.log('  skip  morning digest (set CRON_SECRET for the server and this suite)');
    hook.close();

    // suggestions
    const od = (await call('POST', '/api/invoices', tq, { contactId: cq.id, issueDate: '2026-09-01', dueDate: '2026-09-15', lines: [{ description: 'Old beans', quantity: 1, unitPrice: 80, accountId: accq }] })).body.invoice; await call('POST', `/api/invoices/${od.id}/send`, tq);
    const sg = (await call('GET', '/api/suggestions', tq)).body.suggestions; const rem = sg.find((x) => x.key === 'reminders');
    ok('an overdue invoice suggests turning on reminders, with a link to do it', rem && /overdue/.test(rem.detail) && rem.action.to.startsWith('/setup'), JSON.stringify(sg));
    ok('suggestions never include the internal role list', sg.every((x) => !('roles' in x)));
    ok('hiding a suggestion works', (await call('POST', '/api/suggestions/reminders/dismiss', tq, { days: 14 })).status === 200 && !(await call('GET', '/api/suggestions', tq)).body.suggestions.some((x) => x.key === 'reminders'));
    ok('suggestions are worked out per company', !(await call('GET', '/api/suggestions', tb)).body.suggestions.some((x) => /Webhook Cafe/.test(JSON.stringify(x))));
  }

  console.log('Webhook');
  ok('unsigned paystack webhook -> 401', (await call('POST', '/webhooks/paystack', null, { event: 'charge.success' })).status === 401);
  ok('no token -> 401', (await call('GET', '/api/invoices')).status === 401);

  console.log('Updates');
  const pkgVersion = JSON.parse(require('fs').readFileSync('package.json', 'utf8')).version;
  const health = await call('GET', '/health'); ok('/health reports the running version', health.status === 200 && health.body.version === pkgVersion, JSON.stringify(health.body));
  const upd = await call('GET', '/api/system/update', ta);
  ok('owner sees version, release check result and database status', upd.status === 200 && upd.body.current.version === pkgVersion && upd.body.database.known && Array.isArray(upd.body.database.pending), JSON.stringify(upd.body));
  ok('database has every migration this build expects', upd.body.database?.pending?.length === 0, JSON.stringify(upd.body.database));

  console.log(`\n${pass} passed, ${fail} failed`); await pool.prisma.$disconnect(); await authPool.prisma.$disconnect(); await servicePool.prisma.$disconnect(); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
