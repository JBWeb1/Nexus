"use client";
// "Suggested for you": the next useful steps, from the company's own books. Shown on the dashboard and the Apps page.
import { useEffect, useState } from "react"; import { Link } from "@/ui/lib/router"; import { Lightbulb, X } from "lucide-react";
import { api } from "../api/client"; import Panel from "./Panel";

type S = { key: string; priority: number; title: string; detail: string; action: { label: string; to: string } };
export default function Suggestions({ title = "Suggested next steps", limit = 4 }: { title?: string; limit?: number }) {
  const [list, setList] = useState<S[] | null>(null); const [all, setAll] = useState(false);
  useEffect(() => { api.get("/suggestions").then((d) => setList(d.suggestions)).catch(() => setList([])); }, []);
  if (!list || list.length === 0) return null;
  const hide = async (k: string) => { setList(list.filter((s) => s.key !== k)); api.post(`/suggestions/${encodeURIComponent(k)}/dismiss`, { days: 14 }).catch(() => {}); };
  const shown = all ? list : list.slice(0, limit);
  return (<Panel title={<span className="flex items-center gap-2"><Lightbulb className="size-4 text-warning" />{title}</span>}
    action={list.length > limit ? <button className="text-xs text-primary hover:underline" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${list.length}`}</button> : undefined}>
    <ul className="grid gap-3 md:grid-cols-2" data-testid="suggestions">{shown.map((s) => <li key={s.key} className={`relative rounded-lg border p-4 pr-9 ${s.priority === 1 ? "border-primary/40 bg-primary/5" : "border-border"}`}>
      <div className="font-medium text-sm">{s.title}</div><p className="mt-1 text-xs text-ink-soft">{s.detail}</p>
      <Link to={s.action.to} className="mt-2 inline-block text-xs font-medium text-primary hover:underline">{s.action.label} →</Link>
      <button onClick={() => hide(s.key)} title="Hide for two weeks" aria-label={`Hide: ${s.title}`} className="absolute right-2 top-2 rounded p-1 text-ink-soft hover:bg-muted"><X className="size-3.5" /></button></li>)}</ul>
  </Panel>);
}
