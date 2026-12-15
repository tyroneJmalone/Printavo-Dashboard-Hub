import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Link } from "wouter";
import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import { useStaff } from "@/components/auth/StaffGate";

/**
 * Store page: the current Chipply Checks hold reasons for this store, shown
 * beside the Notes field the check draft reads. Read-only — it explains holds,
 * it never changes hold rules, stages a draft or saves anything. Admin-only,
 * like Chipply Checks.
 */
type Hold = { code: string; message: string };
type Holds = {
  inSource: boolean; storeId: string | null; eligible: boolean;
  reviewState: string | null; reviewHolds: Hold[]; sourceHolds: Hold[]; hasCheck: boolean;
  notesFormat: string[];
};
type Cycle = { cycle: null | { state: string; holdReasons: string[] } };

export function StoreCheckHolds({ storeId, notesVersion }: { storeId: string; notesVersion: string | null }) {
  const { role } = useStaff();
  if (role !== "admin") return null;
  return <Body storeId={storeId} notesVersion={notesVersion} />;
}

function Section({ title, items, testId }: { title: string; items: string[]; testId: string }) {
  if (!items.length) return null;
  return (
    <div data-testid={testId}>
      <p className="text-[11px] font-semibold text-slate-400">{title}</p>
      <ul className="list-disc pl-4 text-amber-100/90 space-y-0.5">{items.map(m => <li key={m}>{m}</li>)}</ul>
    </div>
  );
}

function Body({ storeId, notesVersion }: { storeId: string; notesVersion: string | null }) {
  const base = import.meta.env.BASE_URL;
  // Refetch when the store's notes change so a fix shows up right after saving.
  const holds = useQuery({
    queryKey: ["chipply-store-check-holds", storeId, notesVersion],
    queryFn: () => customFetch<Holds>(`${base}api/finance/chipply-checks/hub-stores/${storeId}/holds`),
  });
  // Same request and key as the check-cycle panel, so it is fetched once.
  const cycle = useQuery({
    queryKey: ["chipply-store-check-cycle", storeId],
    queryFn: () => customFetch<Cycle>(`${base}api/chipply/stores/${storeId}/check-cycle`),
  });

  if (holds.isLoading) return null;
  if (holds.isError || !holds.data) {
    return <p className="text-xs text-red-300 px-1" data-testid="text-check-holds-error">Chipply Checks hold reasons could not be loaded.</p>;
  }
  const d = holds.data;
  const weekly = cycle.data?.cycle?.state === "held" ? cycle.data.cycle.holdReasons : [];
  if (!d.inSource && !weekly.length) return null;

  const seen = new Set<string>();
  const uniq = (list: string[]) => list.filter(m => (seen.has(m) ? false : (seen.add(m), true)));
  const special: string[] = [];
  if (d.reviewState === "uncertain") special.push("A QuickBooks write has no recorded outcome. Reconcile it on Chipply Checks before anything else.");
  if (d.reviewState === "stopped_changed") special.push("The draft changed after approval. Re-stage it and approve again on Chipply Checks.");
  const current = uniq(d.sourceHolds.map(h => h.message));
  const review = uniq(d.reviewHolds.map(h => h.message));
  const fromWeekly = uniq(weekly);
  const total = special.length + current.length + review.length + fromWeekly.length;
  const done = d.hasCheck || d.reviewState === "check_created";

  const checkUrl = d.inSource && d.storeId
    ? `/finance/chipply-checks?store=${encodeURIComponent(d.storeId)}`
    : "/finance/chipply-checks";
  const missingPayee = (h: Hold) => h.code === "missing_notes_no_verified_prior_check";
  const showLookup = !done && d.inSource && d.storeId && d.eligible && d.reviewState === "held"
    && d.sourceHolds.some(missingPayee) && d.reviewHolds.some(missingPayee);

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl px-4 py-3 space-y-2 text-sm" data-testid="panel-store-check-holds">
      <div className="flex items-center gap-2 flex-wrap">
        {special.length ? <XCircle size={15} className="text-red-300" /> : total ? <AlertTriangle size={15} className="text-amber-300" /> : <CheckCircle2 size={15} className="text-[#34d399]" />}
        <h2 className="text-sm font-semibold text-white">Chipply check holds</h2>
        <Link href={checkUrl} className="text-xs text-[#34d399] hover:underline ml-auto" data-testid="link-chipply-checks">Open Chipply Checks</Link>
      </div>
      {showLookup && (
        <div className="flex flex-wrap items-center gap-2">
          <Link href={checkUrl} data-testid="link-store-payee-lookup"
            className="inline-flex rounded-md bg-sky-700 hover:bg-sky-600 px-3 py-2 text-sm font-semibold text-white">
            Find past payees in QuickBooks
          </Link>
          <span className="text-xs text-slate-400">Opens this store’s check in Finance. Start the search there.</span>
        </div>
      )}
      {done ? (
        <p className="text-xs text-slate-400">A check has already been written for this store.</p>
      ) : total === 0 ? (
        <p className="text-xs text-slate-400" data-testid="text-no-check-holds">
          {d.eligible ? "Nothing is holding this store's check right now." : "No holds found, but the store is not ready for a check yet: upload its Account Summary (older SalesReport stores need “Check status: ready” in Notes, and a “Check status: hold” line stops it)."}
        </p>
      ) : (
        <div className="space-y-2 text-xs">
          {special.length > 0 && <ul className="list-disc pl-4 text-red-200 space-y-0.5" data-testid="list-check-holds-stop">{special.map(m => <li key={m}>{m}</li>)}</ul>}
          <Section title="From this store's data now" items={current} testId="list-check-holds-source" />
          <Section title="Recorded when the draft was last staged (re-stage on Chipply Checks after fixing)" items={review} testId="list-check-holds-review" />
          <Section title="From the latest weekly run" items={fromWeekly} testId="list-check-holds-weekly" />
        </div>
      )}
      {!done && (
        <details className="text-xs text-slate-400">
          <summary className="cursor-pointer text-slate-300">Notes lines the check draft reads</summary>
          <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-slate-300">{d.notesFormat.map(l => <li key={l}>{l}</li>)}</ul>
          <p className="mt-1">Each label goes on its own line in Notes. A missing, unreadable or repeated-and-different line holds the check.</p>
        </details>
      )}
    </div>
  );
}
