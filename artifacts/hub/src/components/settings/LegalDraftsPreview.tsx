import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { POLICIES } from "@/legal/publicPolicies";

/**
 * Legal pages review — development build only, admins only.
 * Shows the approved public text (same source as /terms and /privacy) plus the admin-only
 * checklist, which comes from a dev-only admin API. Lazy-loaded behind import.meta.env.DEV,
 * so the checklist screen never ships in the published bundle.
 */
type Item = { id: string; topic: string; state: "unknown" | "decision_needed" | "resolved"; detail: string };
type Payload = { company: string; contactEmail: string; published: false; checklist: Item[] };

const STATE_LABEL: Record<Item["state"], [string, string]> = {
  unknown: ["Unknown", "bg-amber-500/20 text-amber-200"],
  decision_needed: ["Decision needed", "bg-sky-500/20 text-sky-200"],
  resolved: ["Resolved", "bg-emerald-500/20 text-emerald-200"],
};

export default function LegalDraftsPreview() {
  const [tab, setTab] = useState<"terms" | "privacy" | "checklist">("terms");
  const q = useQuery({ queryKey: ["/api/legal-drafts"], queryFn: () => customFetch<Payload>(`${import.meta.env.BASE_URL}api/legal-drafts`) });
  const doc = POLICIES.find(x => x.id === tab);
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  const tabBtn = (id: typeof tab, label: string) => <button key={id} onClick={() => setTab(id)} data-testid={`tab-legal-${id}`}
    className={`rounded-md px-3 py-1.5 text-sm ${tab === id ? "bg-slate-600 text-white" : "text-slate-300 hover:bg-slate-700"}`}>{label}</button>;

  return <section className="max-w-3xl space-y-5" data-testid="legal-drafts-preview">
    <div className="rounded-lg border-2 border-amber-500 bg-amber-950/40 p-4 text-amber-100" data-testid="banner-legal-draft">
      <p className="font-bold uppercase tracking-wide">Approved · not published</p>
      <p className="mt-1 text-sm">You approved this text on Dec 5, 2026. The public pages are <a className="underline" href={`${base}/terms`} target="_blank" rel="noreferrer">/terms</a> and <a className="underline" href={`${base}/privacy`} target="_blank" rel="noreferrer">/privacy</a>. They open without sign-in, but only go live for the public once the Hub is published.</p>
    </div>
    <div className="flex gap-2">{[tabBtn("terms", "License agreement"), tabBtn("privacy", "Privacy policy"), tabBtn("checklist", "Admin review checklist")]}</div>

    {doc ? <article className="rounded-xl border border-slate-700 bg-slate-800/50 p-6 space-y-4 text-slate-200">
      <header>
        <p className="text-xs font-semibold uppercase tracking-wide text-amber-300">Public path {doc.path} · effective date not set</p>
        <h2 className="mt-1 text-2xl font-semibold text-white">{doc.title}</h2>
      </header>
      {doc.sections.map(s => <div key={s.heading}>
        <h3 className="font-semibold text-white">{s.heading}</h3>
        {s.paragraphs.map((p, i) => <p key={i} className="mt-1 text-sm leading-relaxed text-slate-300">{p}</p>)}
      </div>)}
    </article> : <div className="rounded-xl border border-slate-700 bg-slate-800/50 p-6" data-testid="list-legal-checklist">
      <p className="text-sm text-slate-400">Admins only. Items marked Unknown or Decision needed are deliberately left off the public pages.</p>
      {q.isLoading && <p className="mt-3 text-slate-400">Loading checklist…</p>}
      {q.isError && <div role="alert" className="mt-3 text-red-300">Could not load the checklist (admins only, development only). <button className="underline" onClick={() => q.refetch()}>Retry</button></div>}
      {q.data && <ul className="mt-3 space-y-3">{q.data.checklist.map(c => <li key={c.id} className="text-sm">
        <span className={`mr-2 rounded px-1.5 py-0.5 text-xs font-semibold ${STATE_LABEL[c.state][1]}`}>{STATE_LABEL[c.state][0]}</span>
        <span className="font-medium text-white">{c.topic}</span>
        <p className="mt-0.5 text-slate-400">{c.detail}</p>
      </li>)}</ul>}
    </div>}
  </section>;
}
