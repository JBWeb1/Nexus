"use client";
// One pay run: each person's payslip (editable while a draft), approve, pay salaries, pay the EMP201, payslips.
import { useEffect, useState } from "react"; import { Link, useNavigate, useParams } from "@/ui/lib/router";
import { api } from "../api/client"; import Panel from "../components/Panel"; import Button from "../components/Button"; import ErrorNote from "../components/ErrorNote";
import StatusPill from "../components/StatusPill"; import { formatMoney } from "../components/Money"; import { toast } from "../components/Toaster"; import { downloadFile } from "../api/download"; import { PageSkeleton } from "../components/ui/skeleton";

const R = (n) => formatMoney(n);
const monthName = (p: string) => new Date(String(p).slice(0, 10) + "T00:00:00Z").toLocaleDateString("en-ZA", { month: "long", year: "numeric", timeZone: "UTC" });

import { useAuth } from "../context/AuthContext"; import { canSee } from "../layouts/nav";
export default function PayRunDetail() {
  const { user } = useAuth(); if (user && !canSee("/payroll", user.role)) return <div className="space-y-6"><h1 className="font-display text-3xl">Payroll</h1><Panel><p className="text-sm">Only owners, admins and accountants can open payroll.</p></Panel></div>;
  return <PayRunInner />;
}
function PayRunInner() {
  const { id } = useParams(); const nav = useNavigate(); const [d, setD] = useState(null); const [error, setError] = useState(null); const [busy, setBusy] = useState(false);
  const [banks, setBanks] = useState([]); const [bank, setBank] = useState(""); const [edit, setEdit] = useState(null);
  const load = () => api.get(`/pay-runs/${id}`).then(setD).catch((e) => setError(e.message));
  useEffect(() => { load(); api.get("/bank-accounts").then((x) => { setBanks(x.bankAccounts); setBank(x.bankAccounts[0]?.id || ""); }).catch(() => {}); }, [id]);
  const act = async (fn, msg) => { setBusy(true); setError(null); try { const r = await fn(); if (r?.payRun) setD(r); toast(msg); } catch (e) { setError(e.message); } finally { setBusy(false); } };
  if (!d) return error ? <ErrorNote error={error} /> : <PageSkeleton />;
  const run = d.payRun, draft = run.status === "DRAFT";
  return (<div className="space-y-6">
    <div className="flex flex-wrap items-start justify-between gap-3"><div><Link to="/payroll" className="text-xs text-ink-soft hover:underline">← Payroll</Link>
      <h1 className="font-display text-3xl mt-1">{monthName(run.period)}</h1><p className="text-sm text-ink-soft">Paid on {run.payDate.slice(0, 10)} · tax year {d.payRun.taxYear - 1}/{String(d.payRun.taxYear).slice(2)}</p></div>
      <StatusPill status={run.status === "POSTED" ? "APPROVED" : run.status} /></div>
    <ErrorNote error={error} />
    {!d.payRun.tablesExact && <p className="rounded-md border border-warning/40 bg-warning/10 px-4 py-2 text-sm">SARS tables for this tax year are not in Nexus yet, so the latest tables were used. Check the PAYE before you approve.</p>}
    <div className="grid gap-4 sm:grid-cols-4">{[["Gross pay", run.gross], ["PAYE", run.paye], ["Net pay to employees", run.net], ["Cost to the company", run.employerCost]].map(([l, v]) => <Panel key={l}><div className="text-xs text-ink-soft">{l}</div><div className="figure text-2xl mt-1">{R(v)}</div></Panel>)}</div>
    <Panel title="Payslips" action={draft && <Button variant="ghost" disabled={busy} onClick={() => act(() => api.post(`/pay-runs/${id}/recalculate`), "Recalculated from the latest employee details")}>Recalculate</Button>}>
      <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left text-ink-soft ledger-rule"><th className="pb-2 font-normal">Employee</th><th className="pb-2 font-normal text-right">Gross</th><th className="pb-2 font-normal text-right">PAYE</th><th className="pb-2 font-normal text-right">UIF</th><th className="pb-2 font-normal text-right">Other deductions</th><th className="pb-2 font-normal text-right">Net pay</th><th className="pb-2" /></tr></thead>
        <tbody>{d.payslips.map((s) => <tr key={s.id} className="ledger-rule"><td className="py-2">{s.employeeName}{(s.bonus > 0 || s.overtime > 0) && <span className="ml-2 text-xs text-ink-soft">{s.bonus > 0 ? `bonus ${R(s.bonus)}` : ""} {s.overtime > 0 ? `overtime ${R(s.overtime)}` : ""}</span>}</td>
          <td className="figure text-right">{R(s.gross)}</td><td className="figure text-right">{R(s.paye)}</td><td className="figure text-right">{R(s.uifEmployee)}</td><td className="figure text-right">{R(Number(s.retirement) + Number(s.medicalAid) + Number(s.otherDeductions))}</td><td className="figure text-right font-medium">{R(s.net)}</td>
          <td className="text-right whitespace-nowrap">{draft ? <button className="text-xs text-primary hover:underline" onClick={() => setEdit({ id: s.id, name: s.employeeName, salary: s.salary, overtime: s.overtime || "", allowances: s.allowances || "", bonus: s.bonus || "", otherDeductions: s.otherDeductions || "" })}>Adjust</button>
            : <button className="text-xs text-primary hover:underline" onClick={() => downloadFile(`/pay-runs/${id}/payslips/${s.id}/pdf`, `payslip-${run.period.slice(0, 7)}-${s.employeeName}.pdf`).catch((e) => setError(e.message))}>Payslip</button>}</td></tr>)}</tbody></table></div>
      {edit && <form className="mt-4 grid grid-cols-2 md:grid-cols-6 gap-3 items-end rounded-md border border-border p-4" onSubmit={(e) => { e.preventDefault(); const { id: sid, name, ...body } = edit; act(() => api.patch(`/pay-runs/${id}/payslips/${sid}`, body), `${name}'s pay updated`).then(() => setEdit(null)); }}>
        <div className="col-span-2 md:col-span-6 font-medium">{edit.name} this month</div>
        {[["salary", "Salary"], ["overtime", "Overtime"], ["allowances", "Allowances"], ["bonus", "Bonus"], ["otherDeductions", "Other deductions"]].map(([k, l]) => <div key={k}><label className="label">{l}</label><input className="field figure" inputMode="decimal" value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /></div>)}
        <div className="flex gap-2"><Button type="submit" disabled={busy}>Save</Button><Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button></div></form>}
    </Panel>
    {draft ? <Panel title="Approve"><p className="text-sm text-ink-soft">Approving posts the salaries, PAYE, UIF and SDL to the books. After that the payslips are final.</p>
      <div className="mt-3 flex gap-3"><Button disabled={busy} onClick={() => act(() => api.post(`/pay-runs/${id}/approve`), "Pay run approved and posted")}>Approve pay run</Button>
        <Button variant="ghost" disabled={busy} onClick={async () => { if (!window.confirm("Delete this draft pay run?")) return; try { await api.delete(`/pay-runs/${id}`); nav("/payroll"); } catch (e) { setError(e.message); } }}>Delete draft</Button></div></Panel>
    : <div className="grid gap-6 md:grid-cols-2">
      <Panel title="Pay salaries">{run.status === "PAID" ? <p className="text-sm text-success">Net pay of {R(run.net)} recorded as paid.</p> : <>
        <p className="text-sm text-ink-soft">Pay {R(run.net)} to your employees from your bank, then record it here.</p>
        {!banks.length && <p className="mt-2 text-xs text-warning">Add your bank account under <Link className="underline" to="/banking">Banking</Link> first.</p>}
        <div className="mt-3 flex flex-wrap gap-3"><select className="field w-auto" value={bank} onChange={(e) => setBank(e.target.value)}>{banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
          <Button disabled={busy || !bank} onClick={() => act(() => api.post(`/pay-runs/${id}/pay`, { bankAccountId: bank }), "Salaries recorded as paid")}>Record salaries paid</Button></div></>}
        <div className="mt-4 pt-4 ledger-rule flex flex-wrap gap-3"><Button variant="secondary" disabled={busy} onClick={() => act(async () => { const r = await api.post(`/pay-runs/${id}/email`); toast(`Emailed ${r.sent} payslip${r.sent === 1 ? "" : "s"}${r.skipped ? `; ${r.skipped} without an email address` : ""}`); }, "Payslips sent")}>Email payslips</Button></div></Panel>
      <Panel title="EMP201 for SARS"><div className="text-sm">
        {[["PAYE", run.emp201.paye], ["UIF (employee + employer)", run.emp201.uif], ["SDL", run.emp201.sdl]].map(([l, v]) => <div key={l} className="flex justify-between py-1.5 ledger-rule"><span>{l}</span><span className="figure">{R(v)}</span></div>)}
        <div className="flex justify-between py-2 font-semibold"><span>Pay to SARS by {run.emp201.due}</span><span className="figure">{R(run.emp201.total)}</span></div>
        {run.emp201PaidAt ? <p className="text-success">Recorded as paid.</p> : <><p className="text-ink-soft">Submit the EMP201 on SARS eFiling with these figures, pay it, then record the payment.</p>
          <div className="mt-3 flex flex-wrap gap-3"><select className="field w-auto" value={bank} onChange={(e) => setBank(e.target.value)}>{banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
            <Button variant="secondary" disabled={busy || !bank} onClick={() => act(() => api.post(`/pay-runs/${id}/emp201`, { bankAccountId: bank }), "EMP201 payment recorded")}>Record EMP201 paid</Button></div></>}
      </div></Panel></div>}
  </div>);
}
