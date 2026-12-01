/**
 * Online shop orders → invoices. Shopify and WooCommerce call Nexus when an order is paid; Nexus checks the signature,
 * finds or adds the customer, creates the invoice (products matched by SKU, so stock goes out), sends it (posts it)
 * and records the payment into the shop's bank account. Each order is imported once, however often the shop retries.
 *
 * Signatures: Shopify  X-Shopify-Hmac-Sha256      = base64 HMAC-SHA256(raw body, the webhook signing secret from Shopify)
 *             WooCommerce X-WC-Webhook-Signature = base64 HMAC-SHA256(raw body, the secret entered in the WooCommerce webhook)
 */
import crypto from 'crypto';
import { pool, servicePool } from '../db';
import { unseal } from '../utils/auth';
import { money, today } from '../utils/helpers';
import * as invoices from '../controllers/invoicesController';
import { recordInvoicePayment } from './paymentsService';
import { emitEvent, dispatchPending } from './appEvents';

export type OrderLine = { description: string; sku?: string | null; quantity: number; unitPrice: number };
export type Order = { externalId: string; number: string; paid: boolean; currency: string; date: string; customer: { name: string; email?: string | null }; lines: OrderLine[]; shipping: number; discount: number; total: number; pricesIncludeTax: boolean | null };

export function verifySignature(platform: string, secret: string, raw: Buffer, given: string | undefined) {
  if (!given) return false; const want = crypto.createHmac('sha256', secret).update(raw).digest('base64');
  const a = Buffer.from(want), b = Buffer.from(String(given)); return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const name = (f?: string, l?: string, fallback = 'Online customer') => [f, l].filter(Boolean).join(' ').trim() || fallback;
/** Reads a Shopify order (orders/paid or orders/create webhook). */
export function fromShopify(o: any): Order {
  return { externalId: String(o.id), number: String(o.name || o.order_number || o.id), paid: ['paid', 'partially_refunded'].includes(o.financial_status), currency: o.currency || 'ZAR',
    date: String(o.processed_at || o.created_at || today()).slice(0, 10), customer: { name: name(o.customer?.first_name, o.customer?.last_name, o.billing_address?.name || o.email), email: o.email || o.customer?.email || null },
    lines: (o.line_items || []).map((l) => ({ description: l.title + (l.variant_title ? ` – ${l.variant_title}` : ''), sku: l.sku || null, quantity: Number(l.quantity) || 1, unitPrice: Number(l.price) || 0 })),
    shipping: (o.shipping_lines || []).reduce((s, l) => s + Number(l.price || 0), 0), discount: Number(o.total_discounts || 0), total: Number(o.total_price || 0), pricesIncludeTax: typeof o.taxes_included === 'boolean' ? o.taxes_included : null };
}
/** Reads a WooCommerce order (order.created / order.updated webhook). */
export function fromWoo(o: any): Order {
  return { externalId: String(o.id), number: `#${o.number || o.id}`, paid: ['processing', 'completed'].includes(o.status), currency: o.currency || 'ZAR', date: String(o.date_paid || o.date_created || today()).slice(0, 10),
    customer: { name: o.billing?.company || name(o.billing?.first_name, o.billing?.last_name), email: o.billing?.email || null },
    lines: (o.line_items || []).map((l) => ({ description: l.name, sku: l.sku || null, quantity: Number(l.quantity) || 1, unitPrice: (Number(l.subtotal) + (o.prices_include_tax ? Number(l.subtotal_tax || 0) : 0)) / (Number(l.quantity) || 1) })),
    shipping: Number(o.shipping_total || 0) + (o.prices_include_tax ? Number(o.shipping_tax || 0) : 0), discount: Number(o.discount_total || 0) + (o.prices_include_tax ? Number(o.discount_tax || 0) : 0),
    total: Number(o.total || 0), pricesIncludeTax: typeof o.prices_include_tax === 'boolean' ? o.prices_include_tax : null };
}

/** Runs a controller function from code (no HTTP request), inside the given transaction. */
async function callController(fn, c, orgId, params = {}, body = {}) {
  let out: any; const res: any = { status: () => res, json: (b) => { out = b; return res; }, setHeader: () => {} };
  await fn({ user: { orgId, userId: null, role: 'ACCOUNTANT' }, params, body, query: {} }, res, c); return out;
}

/** Imports one order. Returns what happened, for the shop's log. */
export async function importOrder(conn: any, order: Order): Promise<{ status: 'IMPORTED' | 'SKIPPED' | 'FAILED'; invoice?: string; message?: string }> {
  const orgId = conn.organization_id;
  const dup = await servicePool.query('SELECT status, invoice_id FROM shop_orders WHERE connection_id=$1 AND external_id=$2', [conn.id, order.externalId]);
  if (dup.rowCount && dup.rows[0].status === 'IMPORTED') return { status: 'SKIPPED', message: 'Already imported' };
  if (!order.paid) return { status: 'SKIPPED', message: 'Not paid yet' };
  const log = (status, invoiceId, error) => servicePool.query(`INSERT INTO shop_orders (organization_id, connection_id, external_id, number, invoice_id, total, status, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (connection_id, external_id) DO UPDATE SET status=EXCLUDED.status, invoice_id=EXCLUDED.invoice_id, error=EXCLUDED.error, total=EXCLUDED.total`, [orgId, conn.id, order.externalId, order.number, invoiceId, order.total, status, error]);
  if (order.currency !== 'ZAR') { await log('FAILED', null, `Orders in ${order.currency} are not imported automatically yet`); return { status: 'FAILED', message: `Currency ${order.currency}` }; }
  try {
    const owner = (await servicePool.query("SELECT user_id FROM memberships WHERE organization_id=$1 ORDER BY (role='OWNER') DESC LIMIT 1", [orgId])).rows[0]?.user_id;
    const result = await pool.tx(async (c) => {
      const rate = conn.tax_rate_id ? (await c.query('SELECT id, rate FROM tax_rates WHERE id=$1', [conn.tax_rate_id])).rows[0] : null;
      const incl = order.pricesIncludeTax ?? conn.prices_include_vat, k = rate && incl ? 1 + Number(rate.rate) / 100 : 1;
      // customer: by email, else by name, else a new contact
      let contact = order.customer.email ? (await c.query('SELECT id, name FROM contacts WHERE organization_id=$1 AND lower(email)=lower($2) LIMIT 1', [orgId, order.customer.email])).rows[0] : null;
      contact ??= (await c.query("SELECT id, name FROM contacts WHERE organization_id=$1 AND lower(name)=lower($2) AND type IN ('CUSTOMER','BOTH') LIMIT 1", [orgId, order.customer.name])).rows[0];
      contact ??= (await c.query("INSERT INTO contacts (organization_id, name, email, type) VALUES ($1,$2,$3,'CUSTOMER') RETURNING id, name", [orgId, order.customer.name.slice(0, 120), order.customer.email])).rows[0];
      const skus = order.lines.map((l) => l.sku).filter(Boolean);
      const items = new Map((skus.length ? (await c.query('SELECT id, code, sale_account_id FROM items WHERE organization_id=$1 AND code = ANY($2)', [orgId, skus])).rows : []).map((i) => [i.code, i]));
      const ex = (p: number) => money(p / k);
      const lines: any[] = order.lines.filter((l) => l.quantity > 0).map((l) => { const it: any = l.sku ? items.get(l.sku) : null;
        return { description: l.description.slice(0, 200), quantity: l.quantity, unitPrice: ex(l.unitPrice), accountId: it?.sale_account_id || conn.account_id, taxRateId: rate?.id || null, itemId: it?.id || undefined }; });
      if (order.shipping > 0) lines.push({ description: 'Delivery', quantity: 1, unitPrice: ex(order.shipping), accountId: conn.account_id, taxRateId: rate?.id || null });
      // a discount is spread over the lines (invoices have no negative lines), keeping the VAT right
      if (order.discount > 0) { const gross = lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0), f = Math.max(0, 1 - ex(order.discount) / gross); lines.forEach((l) => { l.unitPrice = money(l.unitPrice * f); }); }
      const notes = `${conn.platform === 'SHOPIFY' ? 'Shopify' : 'WooCommerce'} order ${order.number}`;
      const draft = await callController(invoices.create, c, orgId, {}, { contactId: contact.id, issueDate: order.date, dueDate: order.date, notes, lines });
      const sent = (await callController(invoices.send, c, orgId, { id: draft.invoice.id }, {})).invoice;
      await recordInvoicePayment(c, { orgId, invoiceId: sent.id, bankAccountId: conn.bank_account_id, amount: Number(sent.total), date: order.date, reference: `${conn.platform === 'SHOPIFY' ? 'Shopify' : 'Woo'} ${order.number}` });
      if (owner) await c.query('INSERT INTO activity_log (organization_id, user_id, user_name, action, method, path) VALUES ($1,$6,$2,$3,$4,$5)', [orgId, `${conn.name} (online shop)`, `Imported shop order ${order.number} as invoice ${sent.number}`, 'POST', '/webhooks/shop', owner]);
      await emitEvent(c, orgId, 'shop.order.imported', { order: order.number, invoice: sent.number, invoiceId: sent.id, total: Number(sent.total), customer: contact.name, shop: conn.name,
        difference: money(Number(sent.total) - order.total) });
      return sent;
    }, orgId);
    await log('IMPORTED', result.id, Math.abs(Number(result.total) - order.total) > 0.05 ? `Invoice total ${result.total} differs from the shop's ${order.total} (rounding or tax settings)` : null);
    await servicePool.query('UPDATE shop_connections SET orders_imported=orders_imported+1, last_order_at=now(), last_error=NULL WHERE id=$1', [conn.id]);
    dispatchPending(50, orgId).catch(() => {});
    return { status: 'IMPORTED', invoice: result.number };
  } catch (e: any) {
    const msg = String(e.message || e).slice(0, 300); await log('FAILED', null, msg); await servicePool.query('UPDATE shop_connections SET last_error=$2 WHERE id=$1', [conn.id, msg]);
    return { status: 'FAILED', message: msg };
  }
}

/** The public webhook: /webhooks/shopify?c=<connection id> or /webhooks/woocommerce?c=<connection id>. */
export async function handleShopWebhook(platform: 'SHOPIFY' | 'WOOCOMMERCE', connectionId: string, raw: Buffer, headers: Record<string, string>) {
  const conn = (await servicePool.query('SELECT * FROM shop_connections WHERE id=$1 AND platform=$2', [connectionId || '', platform])).rows[0];
  if (!conn || !conn.active) return { status: 404, body: { error: 'Unknown shop connection' } };
  // WooCommerce pings a new webhook with a form body and no signature; answer 200 so it can be saved
  if (platform === 'WOOCOMMERCE' && !headers['x-wc-webhook-signature'] && /^webhook_id=\d+/.test(raw.toString('utf8'))) return { status: 200, body: { ok: true } };
  const sig = platform === 'SHOPIFY' ? headers['x-shopify-hmac-sha256'] : headers['x-wc-webhook-signature'];
  if (!verifySignature(platform, unseal(conn.secret_sealed), raw, sig)) return { status: 401, body: { error: 'Signature does not match. Check the secret in Nexus matches the one in your shop.' } };
  let body: any; try { body = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, body: { error: 'Invalid JSON' } }; }
  const order = platform === 'SHOPIFY' ? fromShopify(body) : fromWoo(body);
  const r = await importOrder(conn, order);
  return { status: 200, body: r };   // 200 even when skipped or failed, so the shop does not retry forever; the reason is on the Apps page
}
