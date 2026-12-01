/** Apps: connections from Nexus to other apps (webhooks, Slack, Teams, email, calendar, Google Drive, online shops). */
import crypto from 'crypto';
import { ApiError, toCamel, today } from '../utils/helpers';
import { servicePool } from '../db';
import { seal } from '../utils/auth';
import { EVENTS, KINDS, checkTarget, emitEvent, dispatchPending } from '../services/appEvents';
import { deadlines, toIcs } from '../services/deadlines';
import { googleConfigured, authUrl, finishConnect, readState, backupNow } from '../services/googleService';

const appUrl = () => (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const EP_COLS = 'id, kind, name, target_hint, events, active, created_at, last_status, last_error, last_delivered_at';

async function overview(req, res, c) {
  const orgId = req.user.orgId;
  const endpoints = (await c.query(`SELECT ${EP_COLS} FROM app_endpoints WHERE organization_id=$1 ORDER BY created_at`, [orgId])).rows;
  const shops = (await c.query(`SELECT s.id, s.platform, s.name, s.active, s.prices_include_vat, s.orders_imported, s.last_order_at, s.last_error, s.created_at, b.name AS bank_name
      FROM shop_connections s JOIN bank_accounts b ON b.id=s.bank_account_id WHERE s.organization_id=$1 ORDER BY s.created_at`, [orgId])).rows;
  const google = (await c.query('SELECT email, connected_at, last_backup_at, last_backup_file, last_error FROM google_connections WHERE organization_id=$1', [orgId])).rows[0] || null;
  const cal = (await c.query('SELECT calendar_token_hash IS NOT NULL AS on FROM organizations WHERE id=$1', [orgId])).rows[0];
  res.json({ endpoints: toCamel(endpoints), shops: toCamel(shops).map((s) => ({ ...s, webhookUrl: `${appUrl()}/webhooks/${s.platform === 'SHOPIFY' ? 'shopify' : 'woocommerce'}?c=${s.id}` })),
    google: google ? toCamel(google) : null, googleConfigured: googleConfigured(), calendar: { on: cal.on }, events: Object.entries(EVENTS).map(([key, label]) => ({ key, label })) });
}

// ── Webhooks, Slack, Teams, email ───────────────────────────────────────────────────────────────────
function events(list) {
  const ev = Array.isArray(list) ? [...new Set(list.map(String))] : [];
  if (!ev.length) throw new ApiError(400, 'Choose at least one thing to send'); const bad = ev.find((e) => !EVENTS[e]); if (bad) throw new ApiError(400, `Unknown event ${bad}`); return ev;
}
async function createEndpoint(req, res, c) {
  const b = req.body || {}, kind = String(b.kind || '').toUpperCase(); if (!KINDS.includes(kind as any)) throw new ApiError(400, 'Choose webhook, Slack, Teams or email');
  const name = String(b.name || '').trim().slice(0, 80) || { WEBHOOK: 'Webhook', SLACK: 'Slack', TEAMS: 'Microsoft Teams', EMAIL: 'Email alerts' }[kind];
  let t; try { t = checkTarget(kind, b.target); } catch (e: any) { throw new ApiError(e.status || 400, e.message); }
  const n = (await c.query('SELECT count(*)::int n FROM app_endpoints WHERE organization_id=$1', [req.user.orgId])).rows[0].n; if (n >= 25) throw new ApiError(400, 'A company can have up to 25 connections');
  const secret = kind === 'WEBHOOK' ? `whsec_${crypto.randomBytes(24).toString('base64url')}` : null;
  const r = await c.query(`INSERT INTO app_endpoints (organization_id, kind, name, target_sealed, target_hint, secret_sealed, events, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${EP_COLS}`,
    [req.user.orgId, kind, name, seal(t.target), t.hint, secret ? seal(secret) : null, events(b.events), req.user.userId]);
  res.status(201).json({ endpoint: toCamel(r.rows[0]), signingSecret: secret });   // the secret is shown once
}
async function updateEndpoint(req, res, c) {
  const b = req.body || {};
  const r = await c.query(`UPDATE app_endpoints SET name=COALESCE($3,name), events=COALESCE($4,events), active=COALESCE($5,active) WHERE id=$1 AND organization_id=$2 RETURNING ${EP_COLS}`,
    [req.params.id, req.user.orgId, b.name ? String(b.name).trim().slice(0, 80) : null, b.events ? events(b.events) : null, typeof b.active === 'boolean' ? b.active : null]);
  if (!r.rowCount) throw new ApiError(404, 'Connection not found'); res.json({ endpoint: toCamel(r.rows[0]) });
}
async function removeEndpoint(req, res, c) {
  const r = await c.query('DELETE FROM app_endpoints WHERE id=$1 AND organization_id=$2', [req.params.id, req.user.orgId]); if (!r.rowCount) throw new ApiError(404, 'Connection not found'); res.json({ ok: true });
}
async function deliveries(req, res, c) {
  const r = await c.query('SELECT id, event, status, attempts, response_code, error, created_at, sent_at FROM app_deliveries WHERE endpoint_id=$1 AND organization_id=$2 ORDER BY created_at DESC LIMIT 30', [req.params.id, req.user.orgId]);
  res.json({ deliveries: toCamel(r.rows) });
}
/** Queues a test message; the page then calls /deliver to send it and shows the result. */
async function testEndpoint(req, res, c) {
  const ep = (await c.query('SELECT id, events FROM app_endpoints WHERE id=$1 AND organization_id=$2', [req.params.id, req.user.orgId])).rows[0]; if (!ep) throw new ApiError(404, 'Connection not found');
  await emitEvent(c, req.user.orgId, 'test', { events: ep.events, message: 'This is a test from Nexus Ledger.' }, ep.id); res.json({ queued: true });
}
/** Sends this company's queued messages now and reports the latest result per connection. */
async function deliverNow(req, res, c) {
  await dispatchPending(50, req.user.orgId);
  const r = await servicePool.query(`SELECT ${EP_COLS} FROM app_endpoints WHERE organization_id=$1`, [req.user.orgId]); res.json({ endpoints: toCamel(r.rows) });
}

// ── Calendar subscription ───────────────────────────────────────────────────────────────────────────
async function calendarOn(req, res, c) {
  const token = crypto.randomBytes(24).toString('base64url');
  await c.query('UPDATE organizations SET calendar_token_hash=$2 WHERE id=$1', [req.user.orgId, hash(token)]);
  res.json({ url: `${appUrl()}/api/calendar/${token}.ics` });   // shown once; making a new link stops the old one
}
async function calendarOff(req, res, c) { await c.query('UPDATE organizations SET calendar_token_hash=NULL WHERE id=$1', [req.user.orgId]); res.json({ ok: true }); }
/** Public: the calendar app fetches this every few hours. The secret link is the only key, so it shows dates and names, not bank details. */
async function calendarFeed(req, res) {
  const token = String(req.params.token || '').replace(/\.ics$/, '');
  const org = token.length > 20 ? (await servicePool.query('SELECT id, name FROM organizations WHERE calendar_token_hash=$1', [hash(token)])).rows[0] : null;
  if (!org) { res.status(404).json({ error: 'This calendar link was switched off. Make a new one under Apps in Nexus.' }); return; }
  const from = new Date(Date.now() - 31 * 86400_000).toISOString().slice(0, 10), to = new Date(Date.now() + 366 * 86400_000).toISOString().slice(0, 10);
  const items = await servicePool.tx((c) => deadlines(c, org.id, from, to), org.id);
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8'); res.setHeader('Cache-Control', 'private, max-age=900'); res.send(toIcs(org.name, items));
}

// ── Google Drive ────────────────────────────────────────────────────────────────────────────────────
async function googleConnect(req, res) {
  if (!googleConfigured()) throw new ApiError(503, 'Google is not set up on this server yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (see KEYS.md).');
  res.json({ url: authUrl(req.user.orgId, req.user.userId) });
}
/** Public: Google sends the person back here. The signed state says which company started it. */
async function googleCallback(req, res) {
  const s = readState(req.query.state), back = (q: string) => { res.status(302); res.setHeader('Location', `${appUrl()}/apps?google=${q}`); res.send(''); };
  if (!s || !req.query.code) return back('failed');
  try { await finishConnect(String(req.query.code), s.orgId, s.userId); return back('connected'); } catch (e) { console.error('[google]', e); return back('failed'); }
}
async function googleBackup(req, res) {
  try { res.json(await backupNow(req.user.orgId)); } catch (e: any) { throw new ApiError(502, `The backup did not finish: ${e.message}`); }
}
async function googleDisconnect(req, res, c) { await c.query('DELETE FROM google_connections WHERE organization_id=$1', [req.user.orgId]); res.json({ ok: true }); }

// ── Online shops ────────────────────────────────────────────────────────────────────────────────────
async function createShop(req, res, c) {
  const orgId = req.user.orgId, b = req.body || {}, platform = String(b.platform || '').toUpperCase();
  if (!['SHOPIFY', 'WOOCOMMERCE'].includes(platform)) throw new ApiError(400, 'Choose Shopify or WooCommerce');
  if (!(await c.query('SELECT 1 FROM bank_accounts WHERE id=$1 AND organization_id=$2', [b.bankAccountId, orgId])).rowCount) throw new ApiError(400, 'Choose the bank account the shop pays into');
  const account = b.accountId || (await c.query("SELECT id FROM accounts WHERE organization_id=$1 AND code IN ('4020','4000') ORDER BY code DESC LIMIT 1", [orgId])).rows[0]?.id;
  if (!(await c.query("SELECT 1 FROM accounts WHERE id=$1 AND organization_id=$2 AND type='REVENUE'", [account, orgId])).rowCount) throw new ApiError(400, 'Choose an income account for shop sales');
  const tax = b.taxRateId === null ? null : b.taxRateId || (await c.query('SELECT id FROM tax_rates WHERE organization_id=$1 AND is_default LIMIT 1', [orgId])).rows[0]?.id || null;
  let secret = String(b.secret || '').trim();
  if (platform === 'SHOPIFY' && secret.length < 16) throw new ApiError(400, 'Paste the webhook signing secret from Shopify (Settings › Notifications › Webhooks)');
  if (!secret) secret = crypto.randomBytes(24).toString('base64url');
  const r = await c.query(`INSERT INTO shop_connections (organization_id, platform, name, secret_sealed, bank_account_id, account_id, tax_rate_id, prices_include_vat) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, platform, name`,
    [orgId, platform, String(b.name || '').trim().slice(0, 80) || (platform === 'SHOPIFY' ? 'Shopify' : 'WooCommerce'), seal(secret), b.bankAccountId, account, tax, b.pricesIncludeVat !== false]);
  const s = r.rows[0];
  res.status(201).json({ shop: toCamel(s), webhookUrl: `${appUrl()}/webhooks/${platform === 'SHOPIFY' ? 'shopify' : 'woocommerce'}?c=${s.id}`, secret: platform === 'WOOCOMMERCE' ? secret : undefined });
}
async function updateShop(req, res, c) {
  const b = req.body || {}; const r = await c.query('UPDATE shop_connections SET active=COALESCE($3,active), prices_include_vat=COALESCE($4,prices_include_vat) WHERE id=$1 AND organization_id=$2 RETURNING id',
    [req.params.id, req.user.orgId, typeof b.active === 'boolean' ? b.active : null, typeof b.pricesIncludeVat === 'boolean' ? b.pricesIncludeVat : null]);
  if (!r.rowCount) throw new ApiError(404, 'Shop not found'); res.json({ ok: true });
}
async function removeShop(req, res, c) { const r = await c.query('DELETE FROM shop_connections WHERE id=$1 AND organization_id=$2', [req.params.id, req.user.orgId]); if (!r.rowCount) throw new ApiError(404, 'Shop not found'); res.json({ ok: true }); }
async function shopOrders(req, res, c) {
  const r = await c.query(`SELECT o.external_id, o.number, o.total, o.status, o.error, o.created_at, i.id AS invoice_id, i.number AS invoice_number FROM shop_orders o LEFT JOIN invoices i ON i.id=o.invoice_id
      WHERE o.connection_id=$1 AND o.organization_id=$2 ORDER BY o.created_at DESC LIMIT 50`, [req.params.id, req.user.orgId]);
  res.json({ orders: toCamel(r.rows) });
}

// ── Every morning (called from /api/cron/daily) ─────────────────────────────────────────────────────
const R = (n) => `R ${Number(n).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export async function morningDigest(c, orgId: string) {
  const t = today(), week = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
  const od = (await c.query(`SELECT count(*)::int n, COALESCE(SUM((total-amount_paid)*exchange_rate),0) s FROM invoices WHERE organization_id=$1 AND status IN ('SENT','PARTIAL') AND due_date < $2`, [orgId, t])).rows[0];
  const soon = await deadlines(c, orgId, t, week), lines: string[] = [];
  if (od.n) lines.push(`⚠️ ${od.n} invoice${od.n === 1 ? ' is' : 's are'} overdue: ${R(od.s)} owed to you`);
  const bills = soon.filter((d) => d.kind === 'BILL'); if (bills.length) lines.push(`📄 ${bills.length} bill${bills.length === 1 ? '' : 's'} due this week: ${R(bills.reduce((s, d) => s + (d.amount || 0), 0))}`);
  const inv = soon.filter((d) => d.kind === 'INVOICE'); if (inv.length) lines.push(`🧾 ${inv.length} invoice${inv.length === 1 ? '' : 's'} fall due this week: ${R(inv.reduce((s, d) => s + (d.amount || 0), 0))}`);
  for (const d of soon.filter((x) => x.kind === 'VAT201' || x.kind === 'EMP201')) lines.push(`🏛️ ${d.title} on ${d.date}${d.amount ? ` (${R(d.amount)})` : ''}`);
  const unmatched = (await c.query("SELECT count(*)::int n FROM bank_transactions t JOIN bank_accounts b ON b.id=t.bank_account_id WHERE b.organization_id=$1 AND t.reconciliation_status='UNMATCHED'", [orgId])).rows[0].n;
  if (unmatched) lines.push(`🏦 ${unmatched} bank line${unmatched === 1 ? '' : 's'} to match`);
  if (lines.length) await emitEvent(c, orgId, 'daily.digest', { date: t, lines });
  return lines.length;
}
export async function dailyApps() {
  const out = { digests: 0, backups: 0, backupErrors: 0, delivered: 0 };
  // once a day each, however often the job runs (it can run every few minutes to retry deliveries sooner)
  const orgs = (await servicePool.query(`SELECT DISTINCT e.organization_id FROM app_endpoints e WHERE e.active AND 'daily.digest' = ANY(e.events)
      AND NOT EXISTS (SELECT 1 FROM app_deliveries d WHERE d.organization_id=e.organization_id AND d.event='daily.digest' AND d.created_at >= date_trunc('day', now()))`)).rows;
  for (const o of orgs) { try { if (await servicePool.tx((c) => morningDigest(c, o.organization_id), o.organization_id)) out.digests++; } catch (e) { console.error('[digest]', o.organization_id, e); } }
  if (googleConfigured()) for (const g of (await servicePool.query("SELECT organization_id FROM google_connections WHERE last_backup_at IS NULL OR last_backup_at < date_trunc('day', now())")).rows) { try { await backupNow(g.organization_id); out.backups++; } catch { out.backupErrors++; } }
  out.delivered = await dispatchPending(500);
  return out;
}

export { overview, createEndpoint, updateEndpoint, removeEndpoint, deliveries, testEndpoint, deliverNow, calendarOn, calendarOff, calendarFeed, googleConnect, googleCallback, googleBackup, googleDisconnect, createShop, updateShop, removeShop, shopOrders };
