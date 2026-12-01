// Fast checks that need no database or server. Run: npm run test:unit
delete process.env.DISABLE_RATE_LIMIT; (process.env as any).NODE_ENV = 'development';
import crypto from 'crypto';
import { accountLock, rateLimit } from '../src/server/middleware/rateLimit';
import { Router, dispatch } from '../src/server/http';
import ExcelJS from 'exceljs';
import { parseExpenseSpreadsheet, parseSigned } from '../src/server/services/importService';
import { readReceipt, normaliseReading } from '../src/server/services/receiptService';
import { receiptLines } from '../src/server/controllers/receiptsController';
import { dueStage, reminderText } from '../src/server/services/reminderService';
import { checkTarget, sign, describe } from '../src/server/services/appEvents';
import { vatPeriodEnds, lastWorkday, toIcs } from '../src/server/services/deadlines';
import { fromShopify, fromWoo, verifySignature } from '../src/server/services/shopService';
import { readState, authUrl } from '../src/server/services/googleService';
import { calculatePay, threshold, TAX_TABLES, taxOnAnnual, emp201DueDate, ageAtYearEnd, medicalCredit } from '../src/server/services/payrollTax';
import { appFiles, clearAppFilesCache, downloadsRepo } from '../src/server/services/appDownloads';
import { geocode } from '../src/server/services/geocodeService';
import { jwtSecret, weakSecret } from '../src/server/utils/auth';
import { hashKey, newKey, keyRole, isApiKey, KEY_BLOCKED } from '../src/server/services/apiKeyService';
import { compareVersions, latestRelease, clearReleaseCache, databaseStatus, updateStatus } from '../src/server/services/updateService';
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra: any = '') => { cond ? pass++ : fail++; console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${cond ? '' : '  ' + (typeof extra === 'string' ? extra : JSON.stringify(extra))}`); };
const throws = (f: () => void) => { try { f(); return false; } catch (e: any) { return e.status === 429; } };
(async () => {
  console.log('Account lockout');
  const k = 'victim@test.co.za';
  for (let i = 0; i < 9; i++) accountLock.fail(k);
  ok('nine failures still allowed', !throws(() => accountLock.check(k)));
  accountLock.fail(k);
  ok('tenth failure locks the account', throws(() => accountLock.check(k)));
  ok('other accounts unaffected', !throws(() => accountLock.check('someone-else@test.co.za')));
  accountLock.clear(k);
  ok('a successful sign-in clears the count', !throws(() => accountLock.check(k)));

  console.log('Client IP for rate limiting');
  const r = new Router(); let seen = '';
  r.use(rateLimit({ limit: 2, windowMs: 60_000, name: 'unit' }));
  r.get('/ip', (req, res) => { seen = (req as any).ip; res.json({ ok: true }); });
  const hit = (xff: string) => dispatch(r, new Request('http://x/api/ip', { headers: { 'x-forwarded-for': xff } }), '/api');
  await hit('1.1.1.1, 203.0.113.9');
  ok('uses the address added by our own proxy, not the client-supplied one', seen === '203.0.113.9', seen);
  await hit('2.2.2.2, 203.0.113.9');
  const third = await hit('3.3.3.3, 203.0.113.9');
  ok('changing the spoofable part does not reset the limit', third.status === 429, String(third.status));

  console.log('Import: which way did the money go?');
  ok('signed amounts: "(99,00)", "-99", "99-", "R 1 250,00", "1,500.00"', parseSigned('(99,00)') === -99 && parseSigned('-99') === -99 && parseSigned('99-') === -99 && parseSigned('R 1 250,00') === 1250 && parseSigned('1,500.00') === 1500 && parseSigned('TOTAL') === null);
  const sheet = async (head: string[], body: any[][]) => { const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('S'); ws.addRow(head); body.forEach((r) => ws.addRow(r));
    return parseExpenseSpreadsheet({ buffer: Buffer.from(await wb.xlsx.writeBuffer()), originalname: 'x.xlsx', mimetype: '' }); };
  const book = await sheet(['Date', 'Details', 'Amount'], [['01/07/2026', 'Rent', 12000], ['02/07/2026', 'Refund', '(99,00)'], ['03/07/2026', 'Fuel', '450,50']]);
  ok('expense book: positive = expense, brackets = refund', book.convention === 'POSITIVE_IS_EXPENSE' && book.rows.map((r) => r.direction).join() === 'EXPENSE,REFUND,EXPENSE' && book.rows[1].amount === 99, book.rows);
  const bankx = await sheet(['Date', 'Description', 'Amount', 'Balance'], [['01/07/2026', 'Eskom', -1850], ['02/07/2026', 'Telkom', -899], ['03/07/2026', 'Takealot refund', 2299], ['04/07/2026', 'Engen', -400], ['05/07/2026', 'Rent', -12000]]);
  ok('bank export (mostly negative): negative = expense, positive = refund', bankx.convention === 'NEGATIVE_IS_EXPENSE' && bankx.rows.map((r) => r.direction).join() === 'EXPENSE,EXPENSE,REFUND,EXPENSE,EXPENSE' && bankx.rows.every((r) => r.amount! > 0), bankx.rows);
  const small = await sheet(['Date', 'Description', 'Amount', 'Balance'], [['01/07/2026', 'Eskom', -1850], ['02/07/2026', 'Refund', 99]]);
  ok('a Balance column marks a bank export even when half the lines are refunds', small.convention === 'NEGATIVE_IS_EXPENSE' && small.rows.map((r) => r.direction).join() === 'EXPENSE,REFUND', small.rows);
  const inout = await sheet(['Date', 'Description', 'Money out', 'Money in'], [['01/07/2026', 'Eskom', 1850, null], ['02/07/2026', 'Refund', null, 99]]);
  ok('Money in / Money out columns', inout.convention === 'IN_OUT_COLUMNS' && inout.rows.map((r) => r.direction).join() === 'EXPENSE,REFUND' && inout.rows[1].amount === 99, inout.rows);
  const debit = await sheet(['Date', 'Narrative', 'Debit'], [['01/07/2026', 'Eskom', 1850]]);
  ok('a lone Debit column is the amount column', debit.rows[0].amount === 1850 && debit.rows[0].direction === 'EXPENSE', debit.rows);
  const cat = await sheet(['Date', 'Description', 'Category', 'Amount (R)'], [['01/07/2026', 'Rent', 'Rent', 12000]]);
  ok('a Category column is picked up', cat.rows[0].category === 'Rent' && cat.detectedColumns.amount === 4, cat);

  console.log('Updates');
  ok('versions compare as numbers, not text', compareVersions('2.10.0', '2.9.1') > 0 && compareVersions('v2.1.0', '2.1.0') === 0 && compareVersions('2.1.0', '2.1.1') < 0 && compareVersions('3', '2.99.99') > 0);
  ok('a pre-release sorts before its release', compareVersions('2.2.0-beta', '2.2.0') < 0 && compareVersions('2.2.0-beta', '2.1.9') > 0);
  const feed = (status: number, body: any) => (async () => new Response(JSON.stringify(body), { status })) as any;
  clearReleaseCache(); let calls = 0;
  const counted = (async () => { calls++; return new Response(JSON.stringify({ tag_name: 'v2.2.0', name: 'Nexus Ledger 2.2.0', body: '- faster reports', html_url: 'https://example/r', published_at: '2026-11-01T00:00:00Z' }), { status: 200 }); }) as any;
  const r1 = await latestRelease(counted); await latestRelease(counted);
  ok('reads the newest release from the feed, and caches it', r1.release?.version === '2.2.0' && r1.release.notes === '- faster reports' && calls === 1, r1);
  clearReleaseCache(); const r404 = await latestRelease(feed(404, {}));
  ok('no releases yet (or a private repo) is reported, not thrown', !r404.release && /No releases|private/.test(r404.error || ''), r404);
  clearReleaseCache(); const rdown = await latestRelease((async () => { throw new Error('getaddrinfo ENOTFOUND'); }) as any);
  ok('feed unreachable is reported, not thrown', !rdown.release && /ENOTFOUND/.test(rdown.error || ''), rdown);
  clearReleaseCache(); process.env.UPDATE_CHECK = 'off'; const roff = await latestRelease(counted); delete process.env.UPDATE_CHECK;
  ok('UPDATE_CHECK=off makes no request', !roff.release && /turned off/.test(roff.error || '') && calls === 1, roff);
  const fakeDb = (names: string[]) => ({ query: async () => ({ rows: names.map((migration_name) => ({ migration_name })) }) }) as any;
  process.env.NEXUS_MIGRATIONS = '0001_init,0002_attachments,0003_x';
  const behind = await databaseStatus(fakeDb(['0001_init', '0002_attachments']));
  ok('database behind the code: the missing step is listed', behind.known && behind.pending.join() === '0003_x' && !behind.unknown.length, behind);
  const ahead = await databaseStatus(fakeDb(['0001_init', '0002_attachments', '0003_x', '0004_newer']));
  ok('database ahead of the code (a newer version ran before) is spotted', ahead.pending.length === 0 && ahead.unknown.join() === '0004_newer', ahead);
  process.env.NEXUS_VERSION = '2.1.0'; clearReleaseCache();
  const st = await updateStatus(fakeDb(['0001_init', '0002_attachments', '0003_x']), counted);
  ok('update available when the release is newer than what is running', st.updateAvailable && st.current.version === '2.1.0' && st.latest?.version === '2.2.0' && /npm run update/.test(st.howToUpdate), st);
  clearReleaseCache(); const same = await updateStatus(fakeDb([]), feed(200, { tag_name: 'v2.1.0' }));
  ok('no update when already on the newest release', !same.updateAvailable, same);

  console.log('Payment reminders');
  const sched = [-3, 0, 7, 30];
  ok('nothing before the first stage', dueStage(sched, -5) === null);
  ok('3 days before, due day, 7 and 30 days late', dueStage(sched, -3) === -3 && dueStage(sched, -1) === -3 && dueStage(sched, 0) === 0 && dueStage(sched, 10) === 7 && dueStage(sched, 84) === 30);
  const txt = reminderText({ stage: 7, org: { name: 'Karoo', phone: '021' }, contact: { name: 'Deli' }, inv: { number: 'KCR-0002', due_date: '2026-08-09', currency: 'ZAR' }, owing: 4487.5, link: 'https://x/portal/abc' });
  ok('late reminder: firmer subject, amount, days late and the pay link', /^Overdue/.test(txt.subject) && /R4\s?487,50/.test(txt.text) && /7 days overdue/.test(txt.text) && txt.text.includes('https://x/portal/abc'), txt);
  ok('early reminder is friendly', /^Reminder/.test(reminderText({ stage: -3, org: { name: 'K' }, contact: { name: 'D' }, inv: { number: 'X', due_date: '2026-08-09', currency: 'ZAR' }, owing: 10, link: 'l' }).subject));

  console.log('Receipts');
  const rl1 = receiptLines({ total: 115, vatAmount: 15, rate: 15, zeroRateId: 'z', taxRateId: 's', accountId: 'a', description: 'Paper' });
  ok('R115 incl. VAT: one line of R100 + R15 VAT', rl1.length === 1 && rl1[0].unitPrice === 100, rl1);
  const r2 = receiptLines({ total: 100, vatAmount: 0, rate: 15, zeroRateId: 'z', taxRateId: 's', accountId: 'a', description: 'X' });
  ok('net + rounded VAT lands exactly on an awkward total (R100)', r2.length === 1 && Math.round((r2[0].unitPrice + Math.round(r2[0].unitPrice * 15) / 100) * 100) / 100 === 100, r2);
  const r3 = receiptLines({ total: 250, vatAmount: 15, rate: 15, zeroRateId: 'z', taxRateId: 's', accountId: 'a', description: 'Groceries' });
  ok('till slip with zero-rated items: R100 standard + R135 zero-rated, VAT R15 as printed', r3.length === 2 && r3[0].unitPrice === 100 && r3[1].unitPrice === 135 && r3[1].taxRateId === 'z', r3);
  ok('no VAT chosen: one line for the full amount', (() => { const r = receiptLines({ total: 650, vatAmount: 0, rate: 0, zeroRateId: 'z', taxRateId: null, accountId: 'a', description: 'Fuel' }); return r.length === 1 && r[0].unitPrice === 650 && !r[0].taxRateId; })());
  const nr = normaliseReading({ supplierName: ' Engen Paarl ', date: '28/09/2026', total: -650, vatAmount: 900, accountCode: '9999', confidence: 'sure', paymentMethod: 'card', currency: 'rand' }, ['6600']);
  ok('cleans the reading: bad date dropped, negative made positive, VAT above total dropped, unknown account dropped', nr.supplierName === 'Engen Paarl' && nr.date === null && nr.total === 650 && nr.vatAmount === null && nr.accountCode === null && nr.confidence === 'low' && nr.currency === 'ZAR' && /VAT/.test(nr.notes), nr);
  let sent: any = null;
  const fake = (reply: any) => ({ beta: { messages: { create: async (req: any) => { sent = req; return reply; } } } }) as any;
  const good = { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ supplierName: 'Sasol Paarl', supplierVatNumber: '4123456789', documentNumber: 'T-881', date: '2026-09-28', currency: 'ZAR', total: 650, vatAmount: 0, isTaxInvoice: true, description: 'Diesel for delivery van', accountCode: '6600', paymentMethod: 'card', confidence: 'high', notes: '' }) }] };
  const rr = await readReceipt({ buffer: Buffer.from('fakejpeg'), mimetype: 'image/jpeg' }, [{ code: '6600', name: 'Fuel & Travel' }], fake(good));
  ok('reads a receipt: fields come back cleaned', rr.supplierName === 'Sasol Paarl' && rr.total === 650 && rr.accountCode === '6600' && rr.date === '2026-09-28', rr);
  ok('request: image + account list, JSON schema output, server-side fallback on', sent.messages[0].content[0].type === 'image' && /6600 Fuel & Travel/.test(sent.messages[0].content[1].text) && sent.output_config.format.type === 'json_schema' && sent.fallbacks === 'default' && sent.betas.includes('server-side-fallback-2026-07-01'), sent);
  await readReceipt({ buffer: Buffer.from('%PDF-1.4'), mimetype: 'application/pdf' }, [], fake(good));
  ok('a PDF is sent as a document', sent.messages[0].content[0].type === 'document');
  const err = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e; } };
  ok('a refusal becomes a clear "enter it by hand" error', (await err(readReceipt({ buffer: Buffer.from('x'), mimetype: 'image/png' }, [], fake({ stop_reason: 'refusal', content: [] }))))?.status === 422);
  ok('HEIC and other file types are turned away with advice', /JPEG/.test((await err(readReceipt({ buffer: Buffer.from('x'), mimetype: 'image/heic' }, [], fake(good))))?.message || ''));
  const prevKey = process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_AUTH_TOKEN;
  ok('without ANTHROPIC_API_KEY it says how to set it up', (await err(readReceipt({ buffer: Buffer.from('x'), mimetype: 'image/png' }, [])))?.status === 503);
  if (prevKey) process.env.ANTHROPIC_API_KEY = prevKey;

  console.log('Geocoder');
  {
    let url = ''; let headers: any = {};
    const fake = (body: any, status = 200) => (async (u: any, init: any) => { url = String(u); headers = init.headers; return new Response(JSON.stringify(body), { status }); }) as any;
    const g = await geocode('12  Long Street,\n Cape Town', fake([{ lat: '-33.92210049', lon: '18.4231', display_name: 'Long Street' }]));
    ok('geocode returns rounded coordinates', g?.latitude === -33.9221 && g?.longitude === 18.4231, g);
    const q = new URL(url).searchParams; ok('geocode sends only the tidied address, limited to South Africa, with a named User-Agent', q.get('q') === '12 Long Street, Cape Town' && q.get('countrycodes') === 'za' && /^NexusLedger/.test(headers['User-Agent']), url);
    ok('geocode returns null when nothing matches', (await geocode('Nowhere Road', fake([]))) === null);
    let threw = ''; try { await geocode('Some Road', fake({}, 503)); } catch (e: any) { threw = e.message; } ok('geocode explains when the service is down', /not answering/.test(threw), threw);
    const t0 = Date.now(); await geocode('A Road', fake([])); await geocode('B Road', fake([])); ok('geocode waits a second between lookups (OpenStreetMap policy)', Date.now() - t0 >= 990, Date.now() - t0);
  }

  console.log('App downloads');
  {
    let asked = ''; const rel = (assets: any[], status = 200) => (async (u: any) => { asked = String(u); return new Response(JSON.stringify({ assets }), { status }); }) as any;
    const a = (name: string, state = 'uploaded') => ({ name, state, size: 104857600, updated_at: '2026-11-24T10:00:00Z', browser_download_url: `https://github.com/x/y/releases/download/apps/${name}` });
    clearAppFilesCache(); const files = await appFiles(rel([a('Nexus-Ledger-Setup.exe'), a('Nexus-Ledger-Mac.dmg', 'starter'), a('Nexus-Ledger.apk'), a('notes.txt')]));
    ok('download page lists only finished installers it knows', files.map((f) => f.kind).join() === 'windows,android' && files[0].sizeMb === 100, files);
    ok('download page asks the "apps" release of the update repository', asked === `https://api.github.com/repos/${downloadsRepo()}/releases/tags/apps` && downloadsRepo() === 'JBWeb1/Nexus', asked);
    clearAppFilesCache(); ok('no apps release yet: the page still works, with browser install only', (await appFiles(rel([], 404))).length === 0);
    clearAppFilesCache(); ok('GitHub unreachable: no crash', (await appFiles((async () => { throw new Error('offline'); }) as any)).length === 0);
    clearAppFilesCache();
  }

  console.log('Payroll tax (SARS tables)');
  {
    const T7 = TAX_TABLES[2027], T6 = TAX_TABLES[2026];
    ok('2027 tax thresholds match SARS: R99 000 / R153 250 / R171 300', threshold(30, T7) === 99000 && threshold(70, T7) === 153250 && threshold(80, T7) === 171300);
    ok('2026 tax thresholds match SARS: R95 750 / R148 217 / R165 689', threshold(30, T6) === 95750 && threshold(70, T6) === 148217 && threshold(80, T6) === 165689);
    ok('bracket base amounts match the SARS table (R44 118, R79 998, R125 599, R185 215, R259 783, R666 339)', [245100, 383100, 530200, 695800, 887000, 1878600].map((x) => Math.round(taxOnAnnual(x, T7))).join() === '44118,79998,125599,185215,259783,666339');
    const p30 = calculatePay({ date: '2026-11-25', salary: 30000 });
    ok('R30 000 a month (2027): PAYE R4 681, UIF R177.12, net R25 141.88', p30.paye === 4681 && p30.uifEmployee === 177.12 && p30.net === 25141.88, p30);
    ok('at the threshold (R8 250 a month) no PAYE is due', calculatePay({ date: '2026-11-25', salary: 8250 }).paye === 0);
    ok('medical credit: R376 + R376 + R254 for three people; it cannot make PAYE negative', medicalCredit(3, T7) === 1006 && calculatePay({ date: '2026-11-25', salary: 9000, medicalMembers: 4 }).paye === 0);
    ok('people 65 and older get the secondary rebate (age on the last day of the tax year)', ageAtYearEnd('1961-12-01', 2027) === 65 && calculatePay({ date: '2026-11-25', salary: 12000, birthDate: '1961-12-01' }).paye === 0 && calculatePay({ date: '2026-11-25', salary: 12000, birthDate: '1990-01-01' }).paye > 0);
    ok('a pay date in February 2026 uses the 2026 table', calculatePay({ date: '2026-02-25', salary: 30000 }).taxYear === 2026);
    ok('UIF is capped at R177.12 and can be switched off; SDL only when registered', calculatePay({ date: '2026-11-25', salary: 50000 }).uifEmployee === 177.12 && calculatePay({ date: '2026-11-25', salary: 50000, uifExempt: true }).uifEmployee === 0 && calculatePay({ date: '2026-11-25', salary: 50000 }).sdl === 0 && calculatePay({ date: '2026-11-25', salary: 50000, sdlRegistered: true }).sdl === 500);
    ok('retirement contributions are capped at 27.5% of pay', calculatePay({ date: '2026-11-25', salary: 10000, retirement: 5000 }).retirementDeductible === 2750);
    ok('EMP201 is due on the 7th, or the Friday before when the 7th is a weekend', emp201DueDate('2026-11-01') === '2026-12-07' && emp201DueDate('2027-02-01') === '2027-03-05');
  }

  console.log('Apps');
  {
    const bad = (k, t) => { try { checkTarget(k, t); return false; } catch { return true; } };
    ok('connection addresses: https only, Slack and Teams must be their own services', bad('WEBHOOK', 'http://example.com') && bad('SLACK', 'https://example.com/x') && bad('TEAMS', 'https://evil.example/hook') && bad('WEBHOOK', 'https://user:pw@example.com') && bad('EMAIL', 'nope')
      && !bad('SLACK', 'https://hooks.slack.com/services/T0/B0/xyz') && !bad('TEAMS', 'https://prod-01.westeurope.logic.azure.com/workflows/abc') && !bad('WEBHOOK', 'https://hooks.zapier.com/hooks/catch/1/abc'));
    { const env = process.env.NODE_ENV; (process.env as any).NODE_ENV = 'production'; delete process.env.ALLOW_LOCAL_APP_TARGETS;
      ok('in production, connections to http:// or localhost are refused', bad('WEBHOOK', 'http://127.0.0.1:4598/x') && bad('SLACK', 'http://localhost/slack')); (process.env as any).NODE_ENV = env; }
    ok('the stored hint hides most of the address', checkTarget('WEBHOOK', 'https://hooks.zapier.com/hooks/catch/123456/abcdef').hint === 'hooks.zapier.com/hooks/c…cdef');
    const sig = sign('whsec_test', '{"a":1}', 1700000000); ok('webhook signature is HMAC-SHA256 of "t.body"', sig === `t=1700000000,v1=${crypto.createHmac('sha256', 'whsec_test').update('1700000000.{"a":1}').digest('hex')}`);
    ok('messages for people read naturally', describe({ type: 'invoice.paid', data: { number: 'INV-0042', total: 3450, contact: 'Bean There' } }).title.includes('INV-0042 paid in full'));
    ok('VAT periods: category B ends in even months, A in odd, D in Feb and Aug', vatPeriodEnds('B', '2026-11-15', 4).includes('2026-12-31') && vatPeriodEnds('A', '2026-11-15', 4).includes('2026-11-30') && vatPeriodEnds('D', '2026-11-15', 6).includes('2027-02-28'));
    ok('VAT201 is due on the last working day of the next month', lastWorkday(2027, 1) === '2027-01-29' && lastWorkday(2026, 12) === '2026-12-31');
    const ics = toIcs('Karoo, Coffee; Roasters', [{ key: 'inv-1', date: '2027-01-15', kind: 'INVOICE', title: 'INV-0042 due from Bean There, Cafe', detail: 'R 3 450,00 still owing', path: '/invoices/1' }, { key: 'vat-1', date: '2027-01-29', kind: 'VAT201', title: 'VAT201 due on eFiling', detail: 'x', path: '/vat201' }], 'https://books.example.co.za');
    ok('the calendar file is valid iCalendar: escaped text, all-day dates, a reminder for tax deadlines, lines folded at 75 bytes', ics.startsWith('BEGIN:VCALENDAR\r\n') && ics.includes('SUMMARY:INV-0042 due from Bean There\\, Cafe') && ics.includes('DTSTART;VALUE=DATE:20270115') && ics.includes('DTEND;VALUE=DATE:20270116') && ics.includes('TRIGGER:-P3D') && ics.split('\r\n').every((l) => Buffer.byteLength(l) <= 75), ics);
    const so = fromShopify({ id: 5, name: '#1001', financial_status: 'paid', currency: 'ZAR', taxes_included: true, email: 'a@b.co', customer: { first_name: 'Ann', last_name: 'Bee' }, line_items: [{ title: 'Mug', variant_title: 'Blue', sku: 'MUG-B', quantity: 2, price: '115.00' }], shipping_lines: [{ price: '60.00' }], total_discounts: '10.00', total_price: '280.00' });
    ok('a Shopify order is read correctly', so.paid && so.number === '#1001' && so.customer.name === 'Ann Bee' && so.lines[0].description === 'Mug – Blue' && so.lines[0].unitPrice === 115 && so.shipping === 60 && so.discount === 10 && so.pricesIncludeTax === true, so);
    const wo = fromWoo({ id: 7, number: '88', status: 'pending', currency: 'ZAR', prices_include_tax: false, billing: { first_name: 'Cee', last_name: 'Dee' }, line_items: [{ name: 'Beans', quantity: 3, subtotal: '300' }], shipping_total: '50', total: '402.50' });
    ok('a WooCommerce order is read correctly (unpaid orders are not imported)', !wo.paid && wo.number === '#88' && wo.lines[0].unitPrice === 100 && wo.shipping === 50, wo);
    const body = Buffer.from('{"id":1}'), secret = 'shpss_abc'; ok('shop signatures are checked with HMAC-SHA256 (base64)', verifySignature('SHOPIFY', secret, body, crypto.createHmac('sha256', secret).update(body).digest('base64')) && !verifySignature('SHOPIFY', secret, body, 'nope') && !verifySignature('SHOPIFY', secret, body, undefined));
    process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'cs';
    const st = new URL(authUrl('org_1', 'usr_1')).searchParams;
    ok('Google sign-in asks only for drive.file and offline access, with a signed state', st.get('scope')!.includes('drive.file') && !st.get('scope')!.includes('auth/drive ') && st.get('access_type') === 'offline' && readState(st.get('state')!)?.orgId === 'org_1');
    ok('a tampered Google state is refused', readState(st.get('state')!.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))) === null && readState('x.y') === null);
    delete process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_SECRET;
  }

  console.log('Secrets and API keys');
  {
    const env = { ...process.env }; const set = (o: Record<string, string | undefined>) => Object.assign(process.env, o);
    const throws = (f: () => any, re: RegExp) => { try { f(); return false; } catch (e: any) { return re.test(e.message); } };
    set({ NODE_ENV: 'production', JWT_SECRET: 'dev-only-change-me', AUTH_SECRET: 'x'.repeat(40) });
    ok('production refuses the example JWT secret', throws(jwtSecret, /JWT_SECRET is too weak/));
    set({ JWT_SECRET: 'short' }); ok('production refuses a short JWT secret', throws(jwtSecret, /too weak/));
    set({ JWT_SECRET: newKey().key + newKey().key, AUTH_SECRET: 'dev-only-change-me' }); ok('production refuses the example AUTH secret', throws(jwtSecret, /AUTH_SECRET is too weak/));
    set({ AUTH_SECRET: newKey().key }); ok('production accepts long random secrets', !throws(jwtSecret, /./));
    Object.assign(process.env, { NODE_ENV: env.NODE_ENV, JWT_SECRET: env.JWT_SECRET ?? '', AUTH_SECRET: env.AUTH_SECRET ?? '' });
    ok('weakSecret flags the example value only', weakSecret('dev-only-change-me') && !weakSecret(newKey().key));
    const k = newKey(); ok('API keys look like nxs_ + 32 random characters, and only the hash is stored', isApiKey(k.key) && k.key.length === 36 && k.hash === hashKey(k.key) && k.hash !== k.key && k.key.startsWith(k.prefix), k);
    ok('API key access is capped: read -> viewer, write -> accountant, never more than the creator', keyRole('READ', 'OWNER') === 'VIEWER' && keyRole('WRITE', 'OWNER') === 'ACCOUNTANT' && keyRole('WRITE', 'VIEWER') === 'VIEWER');
    ok('API keys are kept away from team, billing, keys and sign-in', ['/api/team', '/api/billing/checkout', '/api/api-keys', '/api/auth/passkeys', '/api/auth/2fa/setup', '/api/companies/x/switch'].every((p) => KEY_BLOCKED.test(p)) && !['/api/invoices', '/api/auth/me', '/api/teams-report'].some((p) => KEY_BLOCKED.test(p)));
  }

  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
