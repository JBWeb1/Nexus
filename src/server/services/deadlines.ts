/**
 * Dates that matter, in one list: invoices falling due, bills to pay, VAT201 and EMP201 deadlines.
 * Feeds the calendar subscription (.ics), the morning digest and the suggestions.
 */
import type { Queryable } from '../db';
import { emp201DueDate } from './payrollTax';

export type Deadline = { key: string; date: string; kind: 'INVOICE' | 'BILL' | 'VAT201' | 'EMP201'; title: string; detail: string; amount?: number; path: string };
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addMonths = (y: number, m: number, n: number) => { const d = new Date(Date.UTC(y, m - 1 + n, 1)); return [d.getUTCFullYear(), d.getUTCMonth() + 1]; };
/** Last working day (Mon–Fri) of a month: when a VAT201 filed on eFiling is due. */
export function lastWorkday(y: number, m: number) { const d = new Date(Date.UTC(y, m, 0)); while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1); return iso(d); }
/** VAT period end months by category: A odd months, B even months, C every month, D February and August. */
export function vatPeriodEnds(cycle: string, from: string, months = 12) {
  const [y0, m0] = from.split('-').map(Number); const out: string[] = [];
  for (let i = -2; i < months; i++) {
    const [y, m] = addMonths(y0, m0, i); const ok = cycle === 'C' ? true : cycle === 'A' ? m % 2 === 1 : cycle === 'D' ? m === 2 || m === 8 : m % 2 === 0;
    if (ok) out.push(iso(new Date(Date.UTC(y, m, 0))));
  }
  return out;
}
const R = (n) => `R ${Number(n).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function deadlines(c: Queryable, orgId: string, from: string, to: string): Promise<Deadline[]> {
  const out: Deadline[] = [];
  const inv = (await c.query(`SELECT i.id, i.number, i.due_date, (i.total - i.amount_paid) * i.exchange_rate AS owing, ct.name FROM invoices i JOIN contacts ct ON ct.id=i.contact_id
      WHERE i.organization_id=$1 AND i.status IN ('SENT','PARTIAL') AND i.due_date BETWEEN $2 AND $3`, [orgId, from, to])).rows;
  for (const i of inv) out.push({ key: `inv-${i.id}`, date: String(i.due_date).slice(0, 10), kind: 'INVOICE', title: `${i.number} due from ${i.name}`, detail: `${R(i.owing)} still owing`, amount: Number(i.owing), path: `/invoices/${i.id}` });
  const bills = (await c.query(`SELECT b.id, b.number, b.due_date, (b.total - b.amount_paid) * b.exchange_rate AS owing, ct.name FROM bills b JOIN contacts ct ON ct.id=b.contact_id
      WHERE b.organization_id=$1 AND b.status IN ('APPROVED','PARTIAL') AND b.due_date BETWEEN $2 AND $3`, [orgId, from, to])).rows;
  for (const b of bills) out.push({ key: `bill-${b.id}`, date: String(b.due_date).slice(0, 10), kind: 'BILL', title: `Pay ${b.name}${b.number ? ` (${b.number})` : ''}`, detail: `${R(b.owing)} to pay`, amount: Number(b.owing), path: `/bills/${b.id}` });
  const org = (await c.query('SELECT vat_registered, vat_cycle FROM organizations WHERE id=$1', [orgId])).rows[0];
  if (org?.vat_registered) {
    const filed = new Set((await c.query('SELECT period_end FROM vat_periods WHERE organization_id=$1', [orgId])).rows.map((r) => String(r.period_end).slice(0, 10)));
    for (const end of vatPeriodEnds(org.vat_cycle || 'B', from)) {
      const [y, m] = end.split('-').map(Number), [dy, dm] = addMonths(y, m, 1), due = lastWorkday(dy, dm);
      if (due >= from && due <= to) out.push({ key: `vat-${end}`, date: due, kind: 'VAT201', title: filed.has(end) ? 'VAT201 due (period finalised in Nexus)' : 'VAT201 due on eFiling', detail: `VAT period ending ${end}`, path: '/vat201' });
    }
  }
  const runs = (await c.query(`SELECT period, paye + uif + sdl AS total, emp201_paid_at FROM pay_runs WHERE organization_id=$1 AND status <> 'DRAFT'`, [orgId])).rows;
  const hasStaff = (await c.query('SELECT 1 FROM employees WHERE organization_id=$1 AND end_date IS NULL LIMIT 1', [orgId])).rowCount > 0;
  const seen = new Set<string>();
  for (const r of runs) { const p = String(r.period).slice(0, 10), due = emp201DueDate(p); seen.add(p);
    if (!r.emp201_paid_at && due >= from && due <= to) out.push({ key: `emp201-${p}`, date: due, kind: 'EMP201', title: 'EMP201 due: pay PAYE, UIF and SDL', detail: `${R(r.total)} for ${p.slice(0, 7)}`, amount: Number(r.total), path: '/payroll' }); }
  if (hasStaff) { const [y, m] = from.split('-').map(Number);
    for (let i = -1; i < 12; i++) { const [py, pm] = addMonths(y, m, i), p = `${py}-${String(pm).padStart(2, '0')}-01`, due = emp201DueDate(p);
      if (!seen.has(p) && due >= from && due <= to) out.push({ key: `emp201-${p}`, date: due, kind: 'EMP201', title: 'EMP201 due: pay PAYE, UIF and SDL', detail: `For ${p.slice(0, 7)} payroll`, path: '/payroll' }); } }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
}

// ── Calendar subscription (.ics) ────────────────────────────────────────────────────────────────────
const esc = (s: string) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function fold(line: string) { const out: string[] = []; let s = line; while (Buffer.byteLength(s) > 74) { let n = 74; while (Buffer.byteLength(s.slice(0, n)) > 74) n--; out.push(s.slice(0, n)); s = ' ' + s.slice(n); } out.push(s); return out.join('\r\n'); }
export function toIcs(orgName: string, items: Deadline[], appUrl = process.env.APP_URL || '') {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'), base = appUrl.replace(/\/$/, '');
  const ymd = (d: string) => d.replace(/-/g, ''), next = (d: string) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return ymd(iso(x)); };
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Nexus Ledger//Deadlines//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${esc(`Nexus · ${orgName}`)}`, 'X-PUBLISHED-TTL:PT6H', 'REFRESH-INTERVAL;VALUE=DURATION:PT6H'];
  for (const d of items) {
    lines.push('BEGIN:VEVENT', `UID:${d.key}@nexusledger`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${ymd(d.date)}`, `DTEND;VALUE=DATE:${next(d.date)}`, `SUMMARY:${esc(d.title)}`, `DESCRIPTION:${esc(d.detail + (base ? `\n${base}${d.path}` : ''))}`, `CATEGORIES:${d.kind}`, 'TRANSP:TRANSPARENT');
    if (base) lines.push(`URL:${base}${d.path}`);
    if (d.kind === 'VAT201' || d.kind === 'EMP201') lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(d.title)}`, 'TRIGGER:-P3D', 'END:VALARM');
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR'); return lines.map(fold).join('\r\n') + '\r\n';
}
