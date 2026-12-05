import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";

/**
 * DRAFT legal documents preview — development build only, admins only.
 * The text lives on the API (admin-only, dev-only route); this component holds none of it.
 * It is lazy-loaded behind import.meta.env.DEV, so the published bundle never includes it.
 */
type Section = { heading: string; paragraphs: string[] };
type Doc = { id: "eula" | "privacy"; title: string; status: string; plannedPath: string; effectiveDate: null; sections: Section[] };
type Item = { id: string; topic: string; state: "unknown" | "decision_needed"; detail: string };
type Payload = { status: string; company: string; contactEmail: string; published: false; documents: Doc[]; checklist: Item[] };

export default function LegalDraftsPreview() {
  const [tab, setTab] = useState<"eula" | "privacy" | "checklist">("eula");
  const q = useQuery({ queryKey: ["/api/legal-drafts"], queryFn: () => customFetch<Payload>(`${import.meta.env.BASE_URL}api/legal-drafts`) });
  if (q.isLoading) return <p className="text-slate-400">Loading drafts…</p>;
  if (q.isError || !q.data) return <div role="alert" className="text-red-300">Could not load the drafts (admins only, development only). <button className="underline" onClick={() => q.refetch()}>Retry</button></div>;
  const d = q.data;
  const doc = d.documents.find(x => x.id === tab);
  const tabBtn = (id: typeof tab, label: string) => <button key={id} onClick={() => setTab(id)} data-testid={`tab-legal-${id}`}
    className={`rounded-md px-3 py-1.5 text-sm ${tab === id ? "bg-slate-600 text-white" : "text-slate-300 hover:bg-slate-700"}`}>{label}</button>;

  return <section className="max-w-3xl space-y-5" data-testid="legal-drafts-preview">
    <div className="rounded-lg border-2 border-amber-500 bg-amber-950/40 p-4 text-amber-100" data-testid="banner-legal-draft">
      <p className="font-bold uppercase tracking-wide">{d.status}</p>
      <p className="mt-1 text-sm">Private admin preview in the development workspace. Not published, not linked from any public page, and not yet at {d.documents.map(x => x.plannedPath).join(" or ")}. Do not copy this text into Intuit forms until the checklist is resolved.</p>
    </div>
    <div className="flex gap-2">{[tabBtn("eula", "EULA (draft)"), tabBtn("privacy", "Privacy policy (draft)"), tabBtn("checklist", "Admin review checklist")]}</div>

    {doc ? <article className="rounded-xl border border-slate-700 bg-slate-800/50 p-6 space-y-4 text-slate-200">
      <header>
        <p className="text-xs font-semibold uppercase tracking-wide text-amber-300">Draft · planned path {doc.plannedPath} · effective date not set</p>
        <h2 className="mt-1 text-2xl font-semibold text-white">{doc.title}</h2>
        <p className="text-sm text-slate-400">{d.company}</p>
      </header>
      {doc.sections.map(s => <div key={s.heading}>
        <h3 className="font-semibold text-white">{s.heading}</h3>
        {s.paragraphs.map((p, i) => <p key={i} className="mt-1 text-sm leading-relaxed text-slate-300">{p}</p>)}
      </div>)}
    </article> : <div className="rounded-xl border border-slate-700 bg-slate-800/50 p-6" data-testid="list-legal-checklist">
      <p className="text-sm text-slate-400">Admin-only. These items are unverified or undecided and are deliberately not stated in the drafts.</p>
      <ul className="mt-3 space-y-3">{d.checklist.map(c => <li key={c.id} className="text-sm">
        <span className={`mr-2 rounded px-1.5 py-0.5 text-xs font-semibold ${c.state === "unknown" ? "bg-amber-500/20 text-amber-200" : "bg-sky-500/20 text-sky-200"}`}>{c.state === "unknown" ? "Unknown" : "Decision needed"}</span>
        <span className="font-medium text-white">{c.topic}</span>
        <p className="mt-0.5 text-slate-400">{c.detail}</p>
      </li>)}</ul>
    </div>}
  </section>;
}
