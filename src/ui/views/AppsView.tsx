"use client";
// Apps: connect Nexus to the other software a business uses, and see suggestions for what to set up next.
import { useEffect, useState } from "react"; import { Link } from "@/ui/lib/router";
import { Webhook, MessageSquare, Mail, CalendarDays, HardDrive, ShoppingBag, KeyRound, Copy, Check } from "lucide-react";
import { api } from "../api/client"; import Panel from "../components/Panel"; import Button from "../components/Button"; import ErrorNote from "../components/ErrorNote";
import { toast } from "../components/Toaster"; import { SkeletonRows } from "../components/ui/skeleton"; import Suggestions from "../components/Suggestions"; import { useAuth } from "../context/AuthContext"; import { canSee } from "../layouts/nav";

const when = (d) => (d ? new Date(d).toLocaleString("en-ZA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never");
const KIND = { WEBHOOK: { label: "Zapier, Make or webhook", icon: Webhook, help: "Paste the address from Zapier (Webhooks by Zapier › Catch Hook), Make (Custom webhook), n8n or your own server." },
  SLACK: { label: "Slack", icon: MessageSquare, help: "In Slack: Apps › Incoming Webhooks › Add to a channel, then paste the webhook URL (https://hooks.slack.com/…)." },
  TEAMS: { label: "Microsoft Teams", icon: MessageSquare, help: "In Teams: the channel's ⋯ › Workflows › “Post to a channel when a webhook request is received”, then paste the address it gives you." },
  EMAIL: { label: "Email", icon: Mail, help: "Alerts go to this address. Email must be set up on the server (RESEND_API_KEY)." } };
const DEFAULT_EVENTS = { WEBHOOK: ["invoice.sent", "invoice.paid", "contact.created", "shop.order.imported"], SLACK: ["invoice.paid", "shop.order.imported", "payroll.approved", "daily.digest"], TEAMS: ["invoice.paid", "payroll.approved", "daily.digest"], EMAIL: ["daily.digest"] };

function CopyBox({ value, label }) {
  const [done, setDone] = useState(false);
  return (<div className="mt-2"><div className="text-xs text-ink-soft">{label}</div><div className="mt-1 flex gap-2"><input readOnly className="field figure flex-1 text-xs" value={value} onFocus={(e) => e.target.select()} />
    <Button variant="secondary" onClick={async () => { try { await navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1500); } catch {} }}>{done ? <Check className="size-4" /> : <Copy className="size-4" />}{done ? "Copied" : "Copy"}</Button></div></div>);
}

export default function AppsView() {
  const { user } = useAuth(); if (user && !canSee("/apps", user.role)) return <div className="space-y-6"><h1 className="font-display text-3xl">Apps</h1><Panel><p className="text-sm">Only owners and admins can connect Nexus to other apps. Ask the company owner if you need something connected.</p></Panel><Suggestions /></div>;
  return <AppsInner />;
}
function AppsInner() {
  const [d, setD] = useState(null); const [error, setError] = useState(null);
  const load = () => api.get("/apps").then(setD).catch((e) => setError(e.message));
  useEffect(() => { load(); const g = new URLSearchParams(window.location.search).get("google"); if (g === "connected") toast("Google Drive connected"); if (g === "failed") setError("Google Drive was not connected. Please try again."); }, []);
  return (<div className="space-y-6">
    <div><h1 className="font-display text-3xl">Apps</h1><p className="text-sm text-ink-soft mt-1">Connect Nexus to the tools you already use, so the right people hear about the right things and nobody types the same thing twice.</p></div>
    <ErrorNote error={error} />
    <Suggestions title="Suggested for you" />
    {!d ? <SkeletonRows rows={6} /> : <>
      <Alerts d={d} reload={load} onError={setError} />
      <div className="grid gap-6 lg:grid-cols-2"><CalendarCard d={d} reload={load} onError={setError} /><DriveCard d={d} reload={load} onError={setError} /></div>
      <Shops d={d} reload={load} onError={setError} />
      <Panel title={<span className="flex items-center gap-2"><KeyRound className="size-4" />Your own software</span>}><p className="text-sm text-ink-soft">Build your own connection with an API key (Settings › API keys). Every endpoint is listed on the <Link className="text-primary underline" to="/developers">API page</Link>.</p></Panel>
    </>}
  </div>);
}

function Alerts({ d, reload, onError }) {
  const [form, setForm] = useState(null); const [secret, setSecret] = useState(null); const [busy, setBusy] = useState(false); const [log, setLog] = useState({});
  const start = (kind) => { setSecret(null); setForm({ kind, name: "", target: "", events: DEFAULT_EVENTS[kind] }); };
  async function save(e) { e.preventDefault(); setBusy(true); onError(null); try { const r = await api.post("/apps/endpoints", form); setForm(null); if (r.signingSecret) setSecret({ name: r.endpoint.name, value: r.signingSecret }); toast(`${r.endpoint.name} connected`); reload(); } catch (err) { onError(err.message); } finally { setBusy(false); } }
  async function test(ep) { try { await api.post(`/apps/endpoints/${ep.id}/test`); const r = await api.post("/apps/deliver"); const x = r.endpoints.find((e) => e.id === ep.id); x?.lastStatus === "OK" ? toast(`Test sent to ${ep.name}`) : onError(`${ep.name}: ${x?.lastError || "not delivered yet"}`); reload(); } catch (e) { onError(e.message); } }
  const toggle = (k) => setForm({ ...form, events: form.events.includes(k) ? form.events.filter((x) => x !== k) : [...form.events, k] });
  return (<Panel title="Alerts and automations">
    <p className="text-sm text-ink-soft">Send events from Nexus to other apps: a message in Slack when an invoice is paid, a morning summary by email, or a Zap that adds new customers to your mailing list.</p>
    <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{Object.entries(KIND).map(([k, v]) => { const I = v.icon; return <button key={k} onClick={() => start(k)} className={`rounded-lg border p-4 text-left hover:border-primary ${form?.kind === k ? "border-primary bg-primary/5" : "border-border"}`}><I className="size-5 text-primary" /><div className="mt-2 font-medium">{v.label}</div></button>; })}</div>
    {form && <form onSubmit={save} className="mt-4 space-y-3 rounded-lg border border-border p-4">
      <p className="text-sm text-ink-soft">{KIND[form.kind].help}</p>
      <div className="grid gap-3 md:grid-cols-3"><div><label className="label">Name</label><input className="field" placeholder={form.kind === "SLACK" ? "#finance" : KIND[form.kind].label} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
        <div className="md:col-span-2"><label className="label">{form.kind === "EMAIL" ? "Email address" : "Address (URL)"}</label><input required className="field" type={form.kind === "EMAIL" ? "email" : "url"} value={form.target} onChange={(e) => setForm({ ...form, target: e.target.value })} /></div></div>
      <div><div className="label">Send when</div><div className="grid gap-1.5 sm:grid-cols-2">{d.events.map((ev) => <label key={ev.key} className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={form.events.includes(ev.key)} onChange={() => toggle(ev.key)} /><span>{ev.label}</span></label>)}</div></div>
      <div className="flex gap-3"><Button type="submit" disabled={busy}>{busy ? "Connecting…" : "Connect"}</Button><Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button></div></form>}
    {secret && <div className="mt-4 rounded-lg border border-success/40 bg-success/5 p-4 text-sm"><div className="font-medium">Signing secret for {secret.name}</div><p className="text-ink-soft mt-1">Shown once. Your server can use it to check each delivery really came from Nexus (header X-Nexus-Signature; see the API page). Zapier and Make do not need it.</p><CopyBox value={secret.value} label="Signing secret" /><Button className="mt-3" variant="ghost" onClick={() => setSecret(null)}>Done</Button></div>}
    {d.endpoints.length > 0 && <ul className="mt-5 divide-y divide-border rounded-md border border-border">{d.endpoints.map((ep) => <li key={ep.id} className="p-3 text-sm">
      <div className="flex flex-wrap items-center gap-3"><span className={`inline-block size-2 rounded-full ${!ep.active ? "bg-muted-foreground" : ep.lastStatus === "ERROR" ? "bg-destructive" : ep.lastStatus === "OK" ? "bg-success" : "bg-warning"}`} />
        <div className="min-w-0 flex-1"><div className="font-medium">{ep.name} <span className="text-xs text-ink-soft">· {KIND[ep.kind].label} · {ep.targetHint}</span></div>
          <div className="text-xs text-ink-soft">{ep.events.length} event{ep.events.length === 1 ? "" : "s"} · last delivered {when(ep.lastDeliveredAt)}{ep.lastError ? ` · ${ep.lastError}` : ""}{!ep.active ? " · paused" : ""}</div></div>
        <Button variant="ghost" onClick={() => test(ep)}>Send test</Button>
        <Button variant="ghost" onClick={async () => { await api.patch(`/apps/endpoints/${ep.id}`, { active: !ep.active }).catch((e) => onError(e.message)); reload(); }}>{ep.active ? "Pause" : "Resume"}</Button>
        <Button variant="ghost" onClick={async () => { setLog({ ...log, [ep.id]: log[ep.id] ? null : (await api.get(`/apps/endpoints/${ep.id}/deliveries`)).deliveries }); }}>History</Button>
        <Button variant="ghost" onClick={async () => { if (!window.confirm(`Disconnect ${ep.name}?`)) return; await api.delete(`/apps/endpoints/${ep.id}`).catch((e) => onError(e.message)); reload(); }}>Remove</Button></div>
      {log[ep.id] && <table className="mt-2 w-full text-xs"><tbody>{log[ep.id].length === 0 ? <tr><td className="text-ink-soft py-1">Nothing sent yet.</td></tr> : log[ep.id].map((x) => <tr key={x.id} className="ledger-rule"><td className="py-1">{when(x.createdAt)}</td><td>{x.event}</td><td>{x.status === "SENT" ? "Delivered" : x.status === "FAILED" ? "Failed" : `Retrying (${x.attempts} tries)`}</td><td className="text-ink-soft">{x.error || x.responseCode || ""}</td></tr>)}</tbody></table>}
    </li>)}</ul>}
  </Panel>);
}

function CalendarCard({ d, reload, onError }) {
  const [url, setUrl] = useState(null);
  const make = async () => { if (d.calendar.on && !window.confirm("Make a new link? The old one will stop working in any calendar that uses it.")) return; try { setUrl((await api.post("/apps/calendar")).url); reload(); } catch (e) { onError(e.message); } };
  return (<Panel title={<span className="flex items-center gap-2"><CalendarDays className="size-4" />Deadlines in your calendar</span>}><div className="text-sm space-y-3">
    <p className="text-ink-soft">VAT201 and EMP201 deadlines, invoices falling due and bills to pay, in Google Calendar, Outlook or Apple Calendar. It updates by itself.</p>
    {url ? <><CopyBox value={url} label="Your private calendar link (shown once)" /><ol className="list-decimal pl-5 text-ink-soft space-y-1"><li><b>Google Calendar</b>: Other calendars › + › From URL, paste, Add calendar.</li><li><b>Outlook</b>: Add calendar › Subscribe from web.</li><li><b>iPhone / Mac</b>: Calendar › File › New Calendar Subscription.</li></ol></> :
      <div className="flex gap-3"><Button variant="secondary" onClick={make}>{d.calendar.on ? "Make a new link" : "Get calendar link"}</Button>{d.calendar.on && <Button variant="ghost" onClick={async () => { await api.delete("/apps/calendar").catch((e) => onError(e.message)); toast("Calendar link switched off"); reload(); }}>Switch off</Button>}</div>}
    {d.calendar.on && !url && <p className="text-xs text-success">Your calendar link is on.</p>}
  </div></Panel>);
}

function DriveCard({ d, reload, onError }) {
  const [busy, setBusy] = useState(false); const g = d.google;
  return (<Panel title={<span className="flex items-center gap-2"><HardDrive className="size-4" />Google Drive backups</span>}><div className="text-sm space-y-3">
    <p className="text-ink-soft">Every night Nexus saves a full copy of your books to a “Nexus Ledger backups” folder in your Google Drive. Nexus can only see the files it creates there.</p>
    {!d.googleConfigured ? <p className="text-xs text-ink-soft">Not available on this server yet: the administrator needs to add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.</p>
      : !g ? <Button variant="secondary" onClick={async () => { try { window.location.assign((await api.get("/apps/google/connect")).url); } catch (e) { onError(e.message); } }}>Connect Google Drive</Button>
      : <><p>Connected{g.email ? ` as ${g.email}` : ""}. Last backup: {when(g.lastBackupAt)}{g.lastBackupFile ? ` (${g.lastBackupFile})` : ""}.</p>{g.lastError && <p className="text-xs text-destructive">{g.lastError}</p>}
        <div className="flex gap-3"><Button variant="secondary" disabled={busy} onClick={async () => { setBusy(true); try { const r = await api.post("/apps/google/backup"); toast(`Saved ${r.file}`); reload(); } catch (e) { onError(e.message); } finally { setBusy(false); } }}>{busy ? "Backing up…" : "Back up now"}</Button>
          <Button variant="ghost" onClick={async () => { if (!window.confirm("Stop backing up to Google Drive? Files already saved stay in your Drive.")) return; await api.delete("/apps/google").catch((e) => onError(e.message)); reload(); }}>Disconnect</Button></div></>}
  </div></Panel>);
}

function Shops({ d, reload, onError }) {
  const [form, setForm] = useState(null); const [made, setMade] = useState(null); const [banks, setBanks] = useState([]); const [orders, setOrders] = useState({}); const [busy, setBusy] = useState(false);
  useEffect(() => { api.get("/bank-accounts").then((x) => setBanks(x.bankAccounts)).catch(() => {}); }, []);
  async function save(e) { e.preventDefault(); setBusy(true); onError(null); try { const r = await api.post("/apps/shops", form); setMade({ ...r, platform: form.platform }); setForm(null); reload(); } catch (err) { onError(err.message); } finally { setBusy(false); } }
  return (<Panel title={<span className="flex items-center gap-2"><ShoppingBag className="size-4" />Online shop</span>}><div className="text-sm space-y-3">
    <p className="text-ink-soft">Each paid order becomes an invoice, paid into your bank account, with the customer added and stock taken out for products whose SKU matches a product code in Nexus.</p>
    {!form && <div className="flex gap-3">{["SHOPIFY", "WOOCOMMERCE"].map((p) => <Button key={p} variant="secondary" onClick={() => { setMade(null); setForm({ platform: p, name: "", bankAccountId: banks[0]?.id || "", secret: "", pricesIncludeVat: true }); }}>Connect {p === "SHOPIFY" ? "Shopify" : "WooCommerce"}</Button>)}</div>}
    {form && <form onSubmit={save} className="space-y-3 rounded-lg border border-border p-4">
      <div className="grid gap-3 md:grid-cols-3"><div><label className="label">Name</label><input className="field" placeholder={form.platform === "SHOPIFY" ? "Shopify" : "WooCommerce"} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
        <div><label className="label">Money from the shop goes into</label><select required className="field" value={form.bankAccountId} onChange={(e) => setForm({ ...form, bankAccountId: e.target.value })}>{banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>{!banks.length && <p className="text-xs text-warning mt-1">Add a bank account under Banking first.</p>}</div>
        <label className="flex items-center gap-2 pt-6"><input type="checkbox" checked={form.pricesIncludeVat} onChange={(e) => setForm({ ...form, pricesIncludeVat: e.target.checked })} /> Shop prices include VAT</label></div>
      {form.platform === "SHOPIFY" && <div><label className="label">Webhook signing secret from Shopify</label><input required className="field figure" value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })} /><p className="text-xs text-ink-soft mt-1">Shopify admin › Settings › Notifications › Webhooks: the line “Your webhooks will be signed with …”.</p></div>}
      <div className="flex gap-3"><Button type="submit" disabled={busy || !form.bankAccountId}>Connect</Button><Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button></div></form>}
    {made && <div className="rounded-lg border border-success/40 bg-success/5 p-4"><div className="font-medium">Last step: tell your shop where to send orders</div>
      <CopyBox value={made.webhookUrl} label="Webhook address" />{made.secret && <CopyBox value={made.secret} label="Secret (shown once)" />}
      <ol className="mt-3 list-decimal pl-5 text-ink-soft space-y-1">{made.platform === "SHOPIFY" ? <><li>Shopify admin › Settings › Notifications › Webhooks › Create webhook.</li><li>Event: <b>Order payment</b>. Format: JSON. Paste the address above. Save.</li></>
        : <><li>WordPress › WooCommerce › Settings › Advanced › Webhooks › Add webhook.</li><li>Topic: <b>Order updated</b>, status Active. Paste the address and the secret above. Save.</li></>}</ol>
      <Button className="mt-3" variant="ghost" onClick={() => setMade(null)}>Done</Button></div>}
    {d.shops.length > 0 && <ul className="divide-y divide-border rounded-md border border-border">{d.shops.map((s) => <li key={s.id} className="p-3">
      <div className="flex flex-wrap items-center gap-3"><div className="min-w-0 flex-1"><div className="font-medium">{s.name} <span className="text-xs text-ink-soft">· {s.platform === "SHOPIFY" ? "Shopify" : "WooCommerce"} · into {s.bankName}</span></div>
        <div className="text-xs text-ink-soft">{s.ordersImported} order{s.ordersImported === 1 ? "" : "s"} imported · last {when(s.lastOrderAt)}{s.lastError ? ` · ${s.lastError}` : ""}{!s.active ? " · paused" : ""}</div></div>
        <Button variant="ghost" onClick={async () => setOrders({ ...orders, [s.id]: orders[s.id] ? null : (await api.get(`/apps/shops/${s.id}/orders`)).orders })}>Orders</Button>
        <Button variant="ghost" onClick={async () => { await api.patch(`/apps/shops/${s.id}`, { active: !s.active }).catch((e) => onError(e.message)); reload(); }}>{s.active ? "Pause" : "Resume"}</Button>
        <Button variant="ghost" onClick={async () => { if (!window.confirm(`Disconnect ${s.name}? Invoices already made stay.`)) return; await api.delete(`/apps/shops/${s.id}`).catch((e) => onError(e.message)); reload(); }}>Remove</Button></div>
      <details className="mt-1 text-xs"><summary className="cursor-pointer text-ink-soft">Webhook address</summary><CopyBox value={s.webhookUrl} label="" /></details>
      {orders[s.id] && <table className="mt-2 w-full text-xs"><tbody>{orders[s.id].length === 0 ? <tr><td className="text-ink-soft py-1">No orders yet.</td></tr> : orders[s.id].map((o) => <tr key={o.externalId} className="ledger-rule"><td className="py-1">{o.number}</td><td>{when(o.createdAt)}</td>
        <td>{o.invoiceId ? <Link className="text-primary underline" to={`/invoices/${o.invoiceId}`}>{o.invoiceNumber}</Link> : o.status === "SKIPPED" ? "Skipped" : "Failed"}</td><td className="text-ink-soft">{o.error || ""}</td></tr>)}</tbody></table>}
    </li>)}</ul>}
  </div></Panel>);
}
