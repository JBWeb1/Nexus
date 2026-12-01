/**
 * Connections to other apps: events out of Nexus.
 *
 * Something happens (an invoice is paid, a bill is approved, payroll is approved) → an event is written to the outbox
 * (app_deliveries) in the SAME transaction as the change, one row per connection that wants it → after the commit the
 * outbox is delivered: a signed JSON POST for webhooks (Zapier, Make, n8n, your own server), a message for Slack and
 * Teams, or an email. Failed deliveries are retried (1 min, 5 min, 30 min, 2 h, 12 h) and then marked failed.
 *
 * Webhook signature (check it on the receiving side):
 *   X-Nexus-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with the connection's signing secret>
 */
import crypto from 'crypto'; import dns from 'dns/promises'; import net from 'net';
import type { Queryable } from '../db';
import { servicePool } from '../db';
import { seal, unseal } from '../utils/auth';
import { sendMail } from '../utils/mailer';

export const EVENTS: Record<string, string> = {
  'invoice.created': 'An invoice is created', 'invoice.sent': 'An invoice is sent', 'invoice.paid': 'An invoice is paid in full', 'payment.received': 'A customer payment is recorded',
  'quote.accepted': 'A quote is accepted', 'bill.approved': 'A bill is approved', 'bill.paid': 'A bill is paid', 'contact.created': 'A customer or supplier is added',
  'payroll.approved': 'A pay run is approved (totals only, never individual salaries)', 'shop.order.imported': 'An online shop order becomes an invoice',
  'daily.digest': 'Every morning: what is overdue, due this week and tax deadlines',
};
export const KINDS = ['WEBHOOK', 'SLACK', 'TEAMS', 'EMAIL'] as const;
const RETRY_MIN = [1, 5, 30, 120, 720];
const money = (n) => `R ${Number(n || 0).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ── Where events may go ─────────────────────────────────────────────────────────────────────────────
// Production refuses http:// and private-network addresses. ALLOW_LOCAL_APP_TARGETS=1 lifts that for automated tests
// against a stand-in on the same machine; never set it on a real server.
const prod = () => process.env.NODE_ENV === 'production' && process.env.ALLOW_LOCAL_APP_TARGETS !== '1';
/** Checks an address before it is saved. Webhooks and chat hooks must be https (http://localhost is allowed only in development). */
export function checkTarget(kind: string, target: string): { target: string; hint: string } {
  const t = String(target || '').trim(); if (!t) throw Object.assign(new Error('Enter the address'), { status: 400 });
  if (kind === 'EMAIL') { if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t)) throw Object.assign(new Error('That email address does not look right'), { status: 400 }); return { target: t, hint: t.replace(/^(.).*(@.*)$/, '$1…$2') }; }
  let u: URL; try { u = new URL(t); } catch { throw Object.assign(new Error('Paste the full address, starting with https://'), { status: 400 }); }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && !prod())) throw Object.assign(new Error('The address must start with https://'), { status: 400 });
  if (u.username || u.password) throw Object.assign(new Error('Leave the user name and password out of the address'), { status: 400 });
  if (kind === 'SLACK' && !(u.hostname === 'hooks.slack.com' || (local && !prod()))) throw Object.assign(new Error('A Slack address starts with https://hooks.slack.com/'), { status: 400 });
  if (kind === 'TEAMS' && !(/(\.webhook\.office\.com|\.logic\.azure\.com|\.powerplatform\.com|\.powerautomate\.com)$/.test(u.hostname) || (local && !prod())))
    throw Object.assign(new Error('Paste the address from a Teams "Workflows" or incoming webhook (it ends in webhook.office.com, logic.azure.com or powerplatform.com)'), { status: 400 });
  const hint = `${u.hostname}${u.pathname.length > 12 ? u.pathname.slice(0, 8) + '…' + u.pathname.slice(-4) : u.pathname}`;
  return { target: u.toString(), hint };
}
const PRIVATE = [/^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^::1$/, /^f[cd]/i, /^fe80/i, /^::ffff:(10|127|192\.168|169\.254)\./i];
/** Refuses to send to the server's own network (so a webhook cannot be used to reach internal services). */
async function assertPublic(url: string) {
  if (!prod()) return; const host = new URL(url).hostname;
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (!addrs.length || addrs.some((a) => PRIVATE.some((re) => re.test(a)))) throw new Error('That address points to a private network');
}

// ── Recording events (inside the caller's transaction) ──────────────────────────────────────────────
/** Queues an event for every active connection of this company that wants it. Returns how many were queued. */
export async function emitEvent(c: Queryable, orgId: string, type: string, data: any, onlyEndpointId?: string) {
  const eps = (await c.query(`SELECT id FROM app_endpoints WHERE organization_id=$1 AND active AND ($2::text IS NULL OR id=$2) AND ($3 = ANY(events) OR $2::text IS NOT NULL)`, [orgId, onlyEndpointId || null, type])).rows;
  if (!eps.length) return 0;
  const org = (await c.query('SELECT id, name FROM organizations WHERE id=$1', [orgId])).rows[0];
  const payload = { id: `evt_${crypto.randomBytes(12).toString('hex')}`, type, created: new Date().toISOString(), company: { id: org.id, name: org.name }, data };
  for (const e of eps) await c.query('INSERT INTO app_deliveries (organization_id, endpoint_id, event, payload) VALUES ($1,$2,$3,$4)', [orgId, e.id, type, JSON.stringify(payload)]);
  return eps.length;
}

/** Maps a successful request to the event it stands for. Runs inside the request's transaction, after the handler. */
const ROUTES: [string, RegExp, (body: any, c: Queryable, orgId: string) => Promise<[string, any][]>][] = [
  ['POST', /^\/invoices$/, async (b) => [['invoice.created', b.invoice]]],
  ['POST', /^\/invoices\/[^/]+\/send$/, async (b) => [['invoice.sent', b.invoice]]],
  ['POST', /^\/payments\/invoice$/, async (b, c, orgId) => {
    const inv = (await c.query('SELECT id, number, status, total, amount_paid, contact_id, (SELECT name FROM contacts WHERE id=contact_id) AS contact FROM invoices WHERE id=$1 AND organization_id=$2', [b.payment?.invoice_id || b.payment?.invoiceId, orgId])).rows[0];
    const out: [string, any][] = [['payment.received', { payment: b.payment, invoice: inv }]]; if (inv?.status === 'PAID') out.push(['invoice.paid', inv]); return out;
  }],
  ['POST', /^\/quotes\/[^/]+\/accept$/, async (b) => [['quote.accepted', b.quote]]],
  ['POST', /^\/bills\/[^/]+\/approve$/, async (b) => [['bill.approved', b.bill]]],
  ['POST', /^\/payments\/bill$/, async (b) => [['bill.paid', { payment: b.payment }]]],
  ['POST', /^\/contacts$/, async (b) => [['contact.created', b.contact]]],
  ['POST', /^\/pay-runs\/[^/]+\/approve$/, async (b) => { const r = b.payRun; return [['payroll.approved', { period: r.period, payDate: r.payDate, employees: b.payslips?.length, gross: r.gross, net: r.net, paye: r.paye, uif: r.uif, sdl: r.sdl, emp201Due: r.emp201?.due }]]; }],
];
export async function emitFromRequest(c: Queryable, req, res) {
  if (!req.user?.orgId || res.statusCode >= 400 || !res.body) return false;
  const hit = ROUTES.find(([m, re]) => m === req.method && re.test(req.path)); if (!hit) return false;
  try {
    await c.query('SAVEPOINT app_events'); let n = 0;
    for (const [type, data] of await hit[2](res.body, c, req.user.orgId)) n += await emitEvent(c, req.user.orgId, type, data);
    await c.query('RELEASE SAVEPOINT app_events'); return n > 0;
  } catch (e) { await c.query('ROLLBACK TO SAVEPOINT app_events').catch(() => {}); console.error('[app events]', e); return false; }
}

// ── Messages for people (Slack, Teams, email) ───────────────────────────────────────────────────────
export function describe(p: any): { title: string; lines: string[]; link?: string } {
  const d = p.data || {}, app = (process.env.APP_URL || '').replace(/\/$/, ''), name = (x) => x?.contact || x?.contactName || x?.contact_name || '';
  switch (p.type) {
    case 'invoice.created': return { title: `Draft invoice ${d.number}`, lines: [`${money(d.total)}`], link: app && `${app}/invoices/${d.id}` };
    case 'invoice.sent': return { title: `Invoice ${d.number} sent`, lines: [`${money(d.total)}, due ${String(d.dueDate || d.due_date || '').slice(0, 10)}`], link: app && `${app}/invoices/${d.id}` };
    case 'invoice.paid': return { title: `💰 Invoice ${d.number} paid in full`, lines: [`${name(d)} paid ${money(d.total)}`], link: app && `${app}/invoices/${d.id}` };
    case 'payment.received': return { title: `Payment received: ${money(d.payment?.amount)}`, lines: [d.invoice ? `For invoice ${d.invoice.number}${name(d.invoice) ? ` from ${name(d.invoice)}` : ''}` : ''] };
    case 'quote.accepted': return { title: `Quote ${d.number} accepted`, lines: [money(d.total)] };
    case 'bill.approved': return { title: `Bill ${d.number || ''} approved`, lines: [`${money(d.total)}, due ${String(d.dueDate || d.due_date || '').slice(0, 10)}`] };
    case 'bill.paid': return { title: `Bill paid: ${money(d.payment?.amount)}`, lines: [] };
    case 'contact.created': return { title: `New ${String(d.type || 'contact').toLowerCase()}: ${d.name}`, lines: [d.email || ''] };
    case 'payroll.approved': return { title: `Payroll approved for ${String(d.period).slice(0, 7)}`, lines: [`${d.employees} people · net pay ${money(d.net)}`, `EMP201 to SARS: ${money(Number(d.paye) + Number(d.uif) + Number(d.sdl))} by ${d.emp201Due}`] };
    case 'shop.order.imported': return { title: `🛒 Shop order ${d.order} → invoice ${d.invoice}`, lines: [`${money(d.total)} from ${d.customer}`] };
    case 'daily.digest': return { title: `☀️ Today at ${p.company?.name}`, lines: d.lines || [] };
    case 'test': return { title: '✅ Nexus Ledger is connected', lines: [`This channel will get: ${(d.events || []).map((e) => EVENTS[e] || e).join('; ')}.`] };
    default: return { title: p.type, lines: [] };
  }
}
const slackBody = (p) => { const m = describe(p); return { text: m.title, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `*${m.title}*${m.lines.filter(Boolean).length ? '\n' + m.lines.filter(Boolean).join('\n') : ''}${m.link ? `\n<${m.link}|Open in Nexus>` : ''}` } }, { type: 'context', elements: [{ type: 'mrkdwn', text: p.company?.name || 'Nexus Ledger' }] }] }; };
const teamsBody = (p) => { const m = describe(p); return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
  body: [{ type: 'TextBlock', text: m.title, weight: 'Bolder', size: 'Medium', wrap: true }, ...m.lines.filter(Boolean).map((l) => ({ type: 'TextBlock', text: l, wrap: true, spacing: 'Small' })), { type: 'TextBlock', text: p.company?.name || 'Nexus Ledger', isSubtle: true, size: 'Small' }],
  actions: m.link ? [{ type: 'Action.OpenUrl', title: 'Open in Nexus', url: m.link }] : [] } }] }; };

// ── Delivery ────────────────────────────────────────────────────────────────────────────────────────
export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)) { return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`; }
async function deliverOne(d, ep) {
  const target = unseal(ep.target_sealed), p = d.payload;
  if (ep.kind === 'EMAIL') { const m = describe(p); await sendMail({ to: target, subject: m.title.replace(/^[^\w]+/, ''), text: [...m.lines.filter(Boolean), '', m.link || '', '', `— Nexus Ledger for ${p.company?.name}. Change these alerts under Apps in Nexus.`].join('\n') }); return 200; }
  await assertPublic(target);
  const body = JSON.stringify(ep.kind === 'SLACK' ? slackBody(p) : ep.kind === 'TEAMS' ? teamsBody(p) : p);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'NexusLedger-Webhooks/1' };
  if (ep.kind === 'WEBHOOK') Object.assign(headers, { 'X-Nexus-Event': p.type, 'X-Nexus-Delivery': d.id, 'X-Nexus-Signature': sign(unseal(ep.secret_sealed), body) });
  const r = await fetch(target, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(8000) });
  if (r.status < 200 || r.status >= 300) throw Object.assign(new Error(`The other app answered ${r.status}`), { code: r.status });
  return r.status;
}
let running: Promise<any> | null = null;
/** Sends everything due in the outbox (all companies). Safe to call often: one run at a time. */
export function dispatchPending(limit = 50, orgId?: string) {
  running ??= (async () => {
    try {
      const due = (await servicePool.query(`SELECT d.*, row_to_json(e) AS ep FROM app_deliveries d JOIN app_endpoints e ON e.id=d.endpoint_id
          WHERE d.status='PENDING' AND d.next_attempt_at <= now() AND ($2::text IS NULL OR d.organization_id=$2) ORDER BY d.created_at LIMIT $1`, [limit, orgId || null])).rows;
      for (const d of due) {
        let ok = false, code: number | null = null, err: string | null = null;
        try { code = await deliverOne(d, d.ep); ok = true; } catch (e: any) { err = String(e.message || e).slice(0, 300); code = typeof e.code === 'number' ? e.code : null; }
        const attempts = d.attempts + 1, failed = !ok && attempts >= RETRY_MIN.length;
        await servicePool.query(`UPDATE app_deliveries SET status=$2, attempts=$3, response_code=$4, error=$5, sent_at=CASE WHEN $2='SENT' THEN now() END, next_attempt_at=now() + ($6 || ' minutes')::interval WHERE id=$1`,
          [d.id, ok ? 'SENT' : failed ? 'FAILED' : 'PENDING', attempts, code, err, String(RETRY_MIN[Math.min(attempts, RETRY_MIN.length - 1)])]);
        await servicePool.query('UPDATE app_endpoints SET last_status=$2, last_error=$3, last_delivered_at=CASE WHEN $2=\'OK\' THEN now() ELSE last_delivered_at END WHERE id=$1', [d.endpoint_id, ok ? 'OK' : 'ERROR', err]);
      }
      return due.length;
    } finally { running = null; }
  })();
  return running;
}
export { seal };
