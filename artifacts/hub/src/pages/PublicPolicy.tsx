import { useEffect } from "react";
import { Link } from "wouter";
import { COMPANY, EFFECTIVE_DATE, type PolicyDocument } from "@/legal/publicPolicies";

/** Public, signed-out page for /terms and /privacy. No sign-in, no API calls. */
export default function PublicPolicy({ doc }: { doc: PolicyDocument }) {
  useEffect(() => { document.title = `${doc.title} · ${COMPANY}`; }, [doc.title]);
  return (
    <div className="min-h-[100dvh] bg-white text-slate-800">
      <main className="mx-auto max-w-2xl px-5 py-12">
        <p className="text-sm font-medium text-emerald-700">{COMPANY}</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-tight text-slate-900" data-testid="text-policy-title">{doc.title}</h1>
        {EFFECTIVE_DATE && <p className="mt-2 text-sm text-slate-500">Effective {EFFECTIVE_DATE}</p>}
        <div className="mt-8 space-y-6">
          {doc.sections.map(s => (
            <section key={s.heading}>
              <h2 className="text-lg font-semibold text-slate-900">{s.heading}</h2>
              {s.paragraphs.map((p, i) => <p key={i} className="mt-2 leading-relaxed text-slate-700">{p}</p>)}
            </section>
          ))}
        </div>
        <nav className="mt-12 flex gap-5 border-t border-slate-200 pt-5 text-sm text-slate-500">
          <Link href="/terms" className="hover:text-slate-800 underline-offset-2 hover:underline">License agreement</Link>
          <Link href="/privacy" className="hover:text-slate-800 underline-offset-2 hover:underline">Privacy policy</Link>
        </nav>
      </main>
    </div>
  );
}
