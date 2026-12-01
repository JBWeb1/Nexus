"use client";
// Payroll: monthly pay runs, employees, a salary calculator and the payroll settings (SDL, PAYE reference).
import { useEffect, useState } from "react"; import { Link, useNavigate } from "@/ui/lib/router";
import { api } from "../api/client"; import Panel from "../components/Panel"; import Button from "../components/Button"; import ErrorNote from "../components/ErrorNote";
import StatusPill from "../components/StatusPill"; import { useAuth } from "../context/AuthContext"; import { canSee } from "../layouts/nav"; import { formatMoney } from "../components/Money"; import { toast } from "../components/Toaster"; import { SkeletonRows } from "../components/ui/skeleton";

const R = (n) => formatMoney(n);
const monthName = (p: string) => new Date(String(p).slice(0, 10) + "T00:00:00Z").toLocaleDateString("en-ZA", { month: "long", year: "numeric", timeZone: "UTC" });
const thisMonth = () => new Date().toISOString().slice(0, 7);
const TABS = [["runs", "Pay runs"], ["people", "Employees"], ["calc", "Salary calculator"], ["settings", "Settings"]] as const;

export default function Payroll() {
  const { user } = useAuth(); if (user && !canSee("/payroll", user.role)) return <NoAccess title="Payroll" who="owners, admins and accountants" />;
  return <PayrollInner />;
}
function NoAccess({ title, who }: { title: string; who: string }) {
  return (<div className="space-y-6"><h1 className="font-display text-3xl">{title}</h1><Panel><p className="text-sm">Only {who} can open {title.toLowerCase()}. Ask the company owner if you need access.</p></Panel></div>);
}
function PayrollInner() {
  const [tab, setTab] = useState<string>("runs"); const [error, setError] = useState(null);
  useEffect(() => { const h = typeof window !== "undefined" ? window.location.hash.slice(1) : ""; if (TABS.some(([k]) => k === h)) setTab(h); }, []);
  const go = (k) => { setTab(k); if (typeof window !== "undefined") history.replaceState(null, "", `#${k}`); };
  return (<div className="space-y-6">
    <div><h1 className="font-display text-3xl">Payroll</h1><p className="text-sm text-ink-soft mt-1">Pay your team, with PAYE, UIF and SDL worked out from the SARS tables and posted to the books.</p></div>
    <div className="flex flex-wrap gap-2">{TABS.map(([k, l]) => <button key={k} onClick={() => go(k)} className={`rounded-full border px-4 py-1.5 text-sm ${tab === k ? "border-primary bg-primary text-primary-foreground" : "border-border text-ink-soft hover:text-foreground"}`}>{l}</button>)}</div>
    <ErrorNote error={error} />
    {tab === "runs" && <Runs onError={setError} />}{tab === "people" && <People onError={setError} />}{tab === "calc" && <Calculator onError={setError} />}{tab === "settings" && <Settings onError={setError} />}
  </div>);
}

function Runs({ onError }) {
  const nav = useNavigate(); const [runs, setRuns] = useState(null); const [period, setPeriod] = useState(thisMonth()); const [payDate, setPayDate] = useState(""); const [busy, setBusy] = useState(false);
  useEffect(() => { api.get("/pay-runs").then((d) => setRuns(d.payRuns)).catch((e) => onError(e.message)); }, []);
  async function create(e) { e.preventDefault(); setBusy(true); onError(null); try { const d = await api.post("/pay-runs", { period, payDate: payDate || undefined }); toast(`Pay run for ${monthName(d.payRun.period)} created`); nav(`/payroll/runs/${d.payRun.id}`); } catch (err) { onError(err.message); setBusy(false); } }
  return (<>
    <Panel title="Start a pay run"><form onSubmit={create} className="flex flex-wrap items-end gap-3">
      <div><label className="label">Month</label><input type="month" required className="field" value={period} onChange={(e) => setPeriod(e.target.value)} /></div>
      <div><label className="label">Pay date (optional)</label><input type="date" className="field" value={payDate} onChange={(e) => setPayDate(e.target.value)} /></div>
      <Button type="submit" disabled={busy}>{busy ? "Working it out…" : "Create pay run"}</Button>
      <p className="w-full text-xs text-ink-soft">Everyone employed that month is included. You can add overtime, allowances or a bonus before you approve it.</p></form></Panel>
    <Panel title="Pay runs">{!runs ? <SkeletonRows rows={3} /> : runs.length === 0 ? <p className="text-sm text-ink-soft">No pay runs yet. Add your employees, then start one above.</p> :
      <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left text-ink-soft ledger-rule"><th className="pb-2 font-normal">Month</th><th className="pb-2 font-normal">People</th><th className="pb-2 font-normal text-right">Gross</th><th className="pb-2 font-normal text-right">PAYE</th><th className="pb-2 font-normal text-right">Net pay</th><th className="pb-2 font-normal">Status</th><th className="pb-2 font-normal">EMP201</th></tr></thead>
        <tbody>{runs.map((r) => <tr key={r.id} className="ledger-rule"><td className="py-2"><Link className="text-primary hover:underline" to={`/payroll/runs/${r.id}`}>{monthName(r.period)}</Link></td><td>{r.employees}</td>
          <td className="figure text-right">{R(r.gross)}</td><td className="figure text-right">{R(r.paye)}</td><td className="figure text-right">{R(r.net)}</td><td><StatusPill status={r.status === "POSTED" ? "APPROVED" : r.status} /></td>
          <td className="text-xs text-ink-soft">{r.emp201PaidAt ? "Paid" : r.status === "DRAFT" ? "" : "To pay"}</td></tr>)}</tbody></table></div>}</Panel>
  </>);
}

const blank = { name: "", jobTitle: "", startDate: new Date().toISOString().slice(0, 10), salary: "", email: "", idNumber: "", taxNumber: "", employeeNumber: "", retirement: "", medicalMembers: "0", medicalAid: "", otherDeductions: "", uifExempt: false, bankName: "", bankAccount: "", endDate: "" };
function People({ onError }) {
  const [list, setList] = useState(null); const [form, setForm] = useState(null); const [busy, setBusy] = useState(false);
  const load = () => api.get("/employees").then((d) => setList(d.employees)).catch((e) => onError(e.message)); useEffect(() => { load(); }, []);
  const edit = (e) => setForm({ ...blank, ...Object.fromEntries(Object.entries(e).map(([k, v]) => [k, v == null ? "" : typeof v === "string" && /Date$/.test(k) ? v.slice(0, 10) : v])), medicalMembers: String(e.medicalMembers) });
  const set = (k) => (ev) => setForm({ ...form, [k]: ev.target.type === "checkbox" ? ev.target.checked : ev.target.value });
  async function save(ev) {
    ev.preventDefault(); setBusy(true); onError(null);
    const body = { ...form }; delete body.id; delete body.createdAt; delete body.birthDate; if (!body.endDate) body.endDate = null;
    try { if (form.id) await api.patch(`/employees/${form.id}`, body); else await api.post("/employees", body); toast(form.id ? "Employee updated" : "Employee added"); setForm(null); load(); } catch (e) { onError(e.message); } finally { setBusy(false); }
  }
  const F = (k, label, props: any = {}) => <div className={props.wide ? "md:col-span-2" : ""}><label className="label">{label}</label><input className={`field ${props.fig ? "figure" : ""}`} value={form[k] ?? ""} onChange={set(k)} {...props.input} /></div>;
  return (<>
    {form ? <Panel title={form.id ? `Edit ${form.name}` : "Add an employee"}><form onSubmit={save} className="grid grid-cols-1 md:grid-cols-3 gap-3">
      {F("name", "Full name", { input: { required: true } })}{F("jobTitle", "Job title")}{F("employeeNumber", "Employee number")}
      {F("startDate", "Start date", { input: { type: "date", required: true } })}{F("salary", "Monthly salary (R)", { fig: true, input: { required: true, inputMode: "decimal" } })}{F("email", "Email (for payslips)", { input: { type: "email" } })}
      {F("idNumber", "SA ID number", { fig: true, input: { inputMode: "numeric", maxLength: 13 } })}{F("taxNumber", "Income tax number", { fig: true, input: { inputMode: "numeric", maxLength: 10 } })}{F("endDate", "Last day (if leaving)", { input: { type: "date" } })}
      {F("retirement", "Pension / provident / RA per month", { fig: true, input: { inputMode: "decimal" } })}{F("medicalMembers", "People on medical aid (incl. employee)", { fig: true, input: { type: "number", min: 0, max: 20 } })}{F("medicalAid", "Employee's medical aid per month", { fig: true, input: { inputMode: "decimal" } })}
      {F("otherDeductions", "Other deductions per month", { fig: true, input: { inputMode: "decimal" } })}{F("bankName", "Bank")}{F("bankAccount", "Account number", { fig: true })}
      <label className="flex items-center gap-2 text-sm md:col-span-3"><input type="checkbox" checked={!!form.uifExempt} onChange={set("uifExempt")} /> Not a UIF contributor (works fewer than 24 hours a month, or is a learner on a learnership)</label>
      <div className="md:col-span-3 flex gap-3"><Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save employee"}</Button><Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button></div></form></Panel>
      : <div className="flex justify-end"><Button variant="gold" onClick={() => setForm({ ...blank })}>Add employee</Button></div>}
    <Panel title="Employees">{!list ? <SkeletonRows rows={3} /> : list.length === 0 ? <p className="text-sm text-ink-soft">No employees yet.</p> :
      <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left text-ink-soft ledger-rule"><th className="pb-2 font-normal">Name</th><th className="pb-2 font-normal">Job</th><th className="pb-2 font-normal">Started</th><th className="pb-2 font-normal text-right">Monthly salary</th><th className="pb-2" /></tr></thead>
        <tbody>{list.map((e) => <tr key={e.id} className={`ledger-rule ${e.endDate ? "text-ink-soft" : ""}`}><td className="py-2">{e.name}{e.endDate && <span className="ml-2 text-xs">left {e.endDate.slice(0, 10)}</span>}</td><td>{e.jobTitle}</td><td>{e.startDate.slice(0, 10)}</td>
          <td className="figure text-right">{R(e.salary)}</td><td className="text-right"><button className="text-xs text-primary hover:underline" onClick={() => edit(e)}>Edit</button></td></tr>)}</tbody></table></div>}</Panel>
  </>);
}

function Calculator({ onError }) {
  const [f, setF] = useState({ salary: "25000", bonus: "", retirement: "", medicalMembers: "0", birthDate: "", date: new Date().toISOString().slice(0, 10) }); const [r, setR] = useState(null);
  useEffect(() => { const t = setTimeout(() => api.post("/payroll/preview", f).then((d) => { setR(d.result); onError(null); }).catch((e) => onError(e.message)), 250); return () => clearTimeout(t); }, [JSON.stringify(f)]);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const row = (l, v, strong = false) => <div className={`flex justify-between py-1.5 ledger-rule ${strong ? "font-semibold" : ""}`}><span>{l}</span><span className="figure">{R(v)}</span></div>;
  return (<div className="grid gap-6 md:grid-cols-2">
    <Panel title="What will it cost?"><div className="grid grid-cols-2 gap-3">
      {[["salary", "Monthly salary"], ["bonus", "Bonus this month"], ["retirement", "Pension / RA per month"], ["medicalMembers", "People on medical aid"]].map(([k, l]) => <div key={k}><label className="label">{l}</label><input className="field figure" inputMode="decimal" value={f[k]} onChange={set(k)} /></div>)}
      <div><label className="label">Date of birth (for the age rebates)</label><input type="date" className="field" value={f.birthDate} onChange={set("birthDate")} /></div>
      <div><label className="label">Pay date</label><input type="date" className="field" value={f.date} onChange={set("date")} /></div></div></Panel>
    <Panel title={r ? `Tax year ${r.taxYear - 1}/${String(r.taxYear).slice(2)}` : "Result"}>{r && <div className="text-sm">
      {row("Gross pay", r.gross)}{row("PAYE", -r.paye)}{r.medicalCredit > 0 && <p className="text-xs text-ink-soft pb-1">after a medical tax credit of {R(r.medicalCredit)}</p>}{row("UIF (employee 1%)", -r.uifEmployee)}{Number(f.retirement) > 0 && row("Pension / RA", -Number(f.retirement))}
      {row("Take-home pay", r.net, true)}<div className="pt-3 text-ink-soft">{row("Employer UIF (1%)", r.uifEmployer)}{row("Total cost to the company (before SDL)", r.gross + r.uifEmployer)}</div>
      {!r.tablesExact && <p className="mt-3 text-xs text-warning">SARS has not published tables for that date yet, so the latest tables were used.</p>}</div>}</Panel>
  </div>);
}

function Settings({ onError }) {
  const [s, setS] = useState(null); const [ref, setRef] = useState("");
  const load = () => api.get("/payroll/settings").then((d) => { setS(d.settings); setRef(d.settings.payeReference || ""); }).catch((e) => onError(e.message)); useEffect(() => { load(); }, []);
  const save = async (body) => { try { const d = await api.patch("/payroll/settings", body); setS(d.settings); toast("Payroll settings saved"); onError(null); } catch (e) { onError(e.message); } };
  if (!s) return <SkeletonRows rows={3} />;
  return (<Panel title="Payroll settings"><div className="space-y-5 text-sm">
    <div><div className="font-medium">PAYE reference number</div><p className="text-ink-soft mt-1">From your SARS employer registration (10 digits starting with 7). It goes on payslips and your EMP201.</p>
      <div className="mt-2 flex gap-3"><input className="field figure w-48" maxLength={10} value={ref} onChange={(e) => setRef(e.target.value.replace(/\D/g, ""))} /><Button variant="secondary" onClick={() => save({ payeReference: ref })}>Save</Button></div></div>
    <div className="pt-4 ledger-rule"><label className="flex items-center gap-2 font-medium"><input type="checkbox" checked={s.sdlRegistered} onChange={(e) => save({ sdlRegistered: e.target.checked })} /> Registered for the Skills Development Levy (SDL)</label>
      <p className="text-ink-soft mt-1">SDL is 1% of payroll, paid by the company, once the yearly payroll is over {R(s.sdlThreshold)}. Your current salaries add up to about {R(s.yearlyPayroll)} a year{s.yearlyPayroll > s.sdlThreshold && !s.sdlRegistered ? ", so you probably need to register" : ""}.</p></div>
    <div className="pt-4 ledger-rule text-ink-soft">Tax tables in use: {s.taxYear - 1}/{String(s.taxYear).slice(2)} (people under 65 pay no tax below {R(s.taxThreshold)} a year). PAYE, UIF and SDL are worked out with the SARS method for monthly pay. Check unusual cases (directors, commission, travel allowances, fringe benefits) with a payroll professional. Nexus does not file the EMP201 or EMP501 for you: it gives you the figures to enter on SARS eFiling.</div>
  </div></Panel>);
}
