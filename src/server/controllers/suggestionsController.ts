/**
 * Suggestions: the next useful thing to do, worked out from the company's own books. Each rule looks at one thing
 * (overdue invoices, unmatched bank lines, a deadline, payroll not run, a shop that could be connected) and, if it
 * applies, proposes one step with a button. Anyone can hide a suggestion for two weeks.
 */
import { ApiError, today } from '../utils/helpers';
import { deadlines } from '../services/deadlines';
import { googleConfigured } from '../services/googleService';
import { SDL_THRESHOLD } from '../services/payrollTax';

type S = { key: string; priority: 1 | 2 | 3; title: string; detail: string; action: { label: string; to: string }; roles?: string[] };
const R = (n) => `R ${Number(n).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ADMIN = ['OWNER', 'ADMIN'], BOOKS = ['OWNER', 'ADMIN', 'ACCOUNTANT'];

export async function buildSuggestions(c, orgId: string, role: string): Promise<S[]> {
  const t = today(), q = async (sql: string, p: any[] = [orgId]) => (await c.query(sql, p)).rows[0];
  const out: S[] = [];
  const org = await q('SELECT reminders_enabled, vat_registered, sdl_registered, calendar_token_hash IS NOT NULL AS cal FROM organizations WHERE id=$1');

  const od = await q(`SELECT count(*)::int n, COALESCE(SUM((total-amount_paid)*exchange_rate),0) s FROM invoices WHERE organization_id=$1 AND status IN ('SENT','PARTIAL') AND due_date < CURRENT_DATE`);
  if (od.n && !org.reminders_enabled) out.push({ key: 'reminders', priority: 1, title: 'Turn on payment reminders', detail: `${plural(od.n, 'invoice is', 'invoices are')} overdue (${R(od.s)}). Nexus can remind customers politely by email or WhatsApp.`, action: { label: 'Set up reminders', to: '/setup#reminders' }, roles: ADMIN });
  else if (od.n) out.push({ key: 'overdue', priority: 2, title: `Follow up ${plural(od.n, 'overdue invoice')}`, detail: `${R(od.s)} is overdue. Reminders are on; a call helps with the oldest ones.`, action: { label: 'See invoices', to: '/invoices' } });

  const bank = await q(`SELECT count(*)::int n FROM bank_transactions t JOIN bank_accounts b ON b.id=t.bank_account_id WHERE b.organization_id=$1 AND t.reconciliation_status='UNMATCHED'`);
  if (bank.n) out.push({ key: 'bank-match', priority: bank.n > 20 ? 1 : 2, title: `Match ${plural(bank.n, 'bank line')}`, detail: 'Matching keeps your bank balance and your books in agreement. Bank rules can do most of it for you.', action: { label: 'Open banking', to: '/banking' }, roles: BOOKS });

  const soon = await deadlines(c, orgId, t, new Date(Date.now() + 10 * 86400_000).toISOString().slice(0, 10));
  for (const d of soon.filter((x) => x.kind === 'VAT201' || x.kind === 'EMP201'))
    out.push({ key: `${d.kind.toLowerCase()}-${d.date}`, priority: 1, title: `${d.kind} due on ${d.date}`, detail: d.kind === 'VAT201' ? 'Check the VAT201 figures, finalise the period and file on eFiling.' : `${d.detail}. Submit and pay on eFiling, then record the payment.`,
      action: { label: d.kind === 'VAT201' ? 'Open VAT201' : 'Open payroll', to: d.path }, roles: BOOKS });
  const bills = soon.filter((d) => d.kind === 'BILL' && d.date <= new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10));
  if (bills.length) out.push({ key: `bills-${t.slice(0, 7)}`, priority: 2, title: `Pay ${plural(bills.length, 'bill')} due this week`, detail: `${R(bills.reduce((s, b) => s + (b.amount || 0), 0))} to suppliers by ${bills[bills.length - 1].date}.`, action: { label: 'See bills', to: '/bills' }, roles: BOOKS });

  const drafts = await q(`SELECT count(*)::int n FROM invoices WHERE organization_id=$1 AND status='DRAFT' AND created_at < now() - interval '2 days'`);
  if (drafts.n) out.push({ key: 'drafts', priority: 2, title: `Send ${plural(drafts.n, 'draft invoice')}`, detail: 'Drafts are not in the books yet and customers have not seen them.', action: { label: 'See drafts', to: '/invoices' } });

  // payroll
  const staff = await q(`SELECT count(*)::int n, COALESCE(SUM(salary),0)*12 AS yearly FROM employees WHERE organization_id=$1 AND end_date IS NULL`);
  if (staff.n) {
    const month = `${t.slice(0, 7)}-01`, run = await q('SELECT id, status FROM pay_runs WHERE organization_id=$1 AND period=$2', [orgId, month]), label = new Date(month + 'T00:00:00Z').toLocaleDateString('en-ZA', { month: 'long', timeZone: 'UTC' });
    if (!run && Number(t.slice(8, 10)) >= 18) out.push({ key: `payroll-${month}`, priority: 1, title: `Run payroll for ${label}`, detail: `${plural(staff.n, 'person', 'people')} to pay. Nexus works out PAYE, UIF and SDL.`, action: { label: 'Start pay run', to: '/payroll' }, roles: BOOKS });
    else if (run?.status === 'DRAFT') out.push({ key: `payroll-approve-${month}`, priority: 1, title: `Approve the ${label} pay run`, detail: 'It is still a draft, so it is not in the books and payslips have not gone out.', action: { label: 'Open pay run', to: `/payroll/runs/${run.id}` }, roles: BOOKS });
    if (!org.sdl_registered && Number(staff.yearly) > SDL_THRESHOLD) out.push({ key: 'sdl', priority: 2, title: 'You may need to register for SDL', detail: `Your salaries add up to about ${R(staff.yearly)} a year. Above ${R(SDL_THRESHOLD)} the company pays a 1% Skills Development Levy.`, action: { label: 'Payroll settings', to: '/payroll#settings' }, roles: BOOKS });
  }

  const low = await q(`SELECT count(*)::int n FROM items WHERE organization_id=$1 AND track_stock AND reorder_level IS NOT NULL AND qty_on_hand <= reorder_level`);
  if (low.n) out.push({ key: `restock-${t}`, priority: 2, title: `${plural(low.n, 'product is', 'products are')} running low`, detail: 'They are at or below their reorder level. A purchase order takes a minute.', action: { label: 'See products', to: '/products' }, roles: BOOKS });

  // connections that would save time
  const apps = await q(`SELECT (SELECT count(*)::int FROM app_endpoints WHERE organization_id=$1) eps, (SELECT count(*)::int FROM shop_connections WHERE organization_id=$1) shops,
      (SELECT count(*)::int FROM google_connections WHERE organization_id=$1) g, (SELECT count(*)::int FROM invoices WHERE organization_id=$1 AND created_at > now() - interval '30 days') inv`);
  if (!apps.shops && apps.inv >= 15) out.push({ key: 'connect-shop', priority: 3, title: 'Selling online? Connect your shop', detail: `You made ${apps.inv} invoices this month. Shopify and WooCommerce orders can become paid invoices by themselves.`, action: { label: 'Connect a shop', to: '/apps' }, roles: ADMIN });
  if (!apps.eps && apps.inv >= 5) out.push({ key: 'alerts', priority: 3, title: 'Hear when you are paid', detail: 'Get a Slack, Teams or email message when an invoice is paid, plus a morning summary of what is due.', action: { label: 'Set up alerts', to: '/apps' }, roles: ADMIN });
  if (!org.cal && (org.vat_registered || staff.n)) out.push({ key: 'calendar', priority: 3, title: 'Put tax deadlines in your calendar', detail: 'VAT201 and EMP201 dates, and invoices and bills falling due, in Google Calendar, Outlook or Apple Calendar.', action: { label: 'Get the link', to: '/apps' }, roles: ADMIN });
  if (!apps.g && googleConfigured()) out.push({ key: 'backup', priority: 3, title: 'Back up to Google Drive', detail: 'A full copy of your books saved to your own Drive every night.', action: { label: 'Connect Drive', to: '/apps' }, roles: ADMIN });

  const hidden = new Set((await c.query('SELECT key FROM suggestion_dismissals WHERE organization_id=$1 AND until > now()', [orgId])).rows.map((r) => r.key));
  return out.filter((s) => !hidden.has(s.key) && (!s.roles || s.roles.includes(role))).sort((a, b) => a.priority - b.priority);
}

async function list(req, res, c) { res.json({ suggestions: (await buildSuggestions(c, req.user.orgId, req.user.role)).map(({ roles, ...s }) => s) }); }
async function dismiss(req, res, c) {
  const key = String(req.params.key || '').slice(0, 100); if (!key) throw new ApiError(400, 'Which suggestion?');
  const days = Math.min(90, Math.max(1, Number(req.body?.days) || 14));
  await c.query(`INSERT INTO suggestion_dismissals (organization_id, key, until) VALUES ($1,$2, now() + ($3 || ' days')::interval) ON CONFLICT (organization_id, key) DO UPDATE SET until=EXCLUDED.until`, [req.user.orgId, key, String(days)]);
  res.json({ ok: true });
}
export { list, dismiss };
