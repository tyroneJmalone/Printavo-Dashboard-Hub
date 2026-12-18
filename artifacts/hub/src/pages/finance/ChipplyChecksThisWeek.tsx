import { useListSort } from "@/components/chipply/useListSort";
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { AlertTriangle, CheckCircle2, ChevronRight, ExternalLink, History, Loader2, XCircle } from "lucide-react";
import { fmtMoney } from "../ChipplyStores";
import { checkWrittenAt, easternDay, qboCheckUrl, Pill, type Candidate, type Overview } from "./chipplyCheckTypes";
import { day, type Entry, type Result, type WeeklyOverview } from "./ChipplyCheckWeeklyCycle";
import type { Batch } from "./ChipplyCheckBatches";
import { ApproveAndQueue, BatchResults, isEdited, notSelectableReason, reviewedHash, WRITE_IN_PROGRESS } from "./ChipplyCheckApproveQueue";

/**
 * Day-to-day view of Chipply Checks: one status line, the This week table,
 * Needs attention and Recently queued. Layout only — every action still runs
 * through the store drawer and the existing confirmations.
 */
export type WeekStatus = "ready" | "waiting" | "attention" | "approved" | "queued" | "reconcile";
export type WeekRow = {
  key: string; candidate: Candidate | null; entry: Entry | null;
  storeName: string; organizationName: string; eventId: string | null; payee: string | null; amount: string | null;
  status: WeekStatus; finalOn: string | null; reasons: string[];
  checkId: string | null; checkAt: string | null; storePageId: string | null;
};

const STATUS_STYLE: Record<WeekStatus, string> = {
  ready: "bg-sky-500/10 text-sky-300 border-sky-500/30",
  waiting: "bg-slate-500/10 text-slate-300 border-slate-500/30",
  attention: "bg-amber-500/10 text-amber-300 border-amber-500/30",
  approved: "bg-[#059669]/10 text-[#34d399] border-[#059669]/30",
  queued: "bg-[#059669]/20 text-[#34d399] border-[#059669]/40",
  reconcile: "bg-red-500/10 text-red-300 border-red-500/30",
};
const ORDER: WeekStatus[] = ["ready", "approved", "reconcile", "attention", "waiting", "queued"];
export const statusText = (r: WeekRow) =>
  r.status === "ready" ? "Ready for approval" : r.status === "waiting" ? `Waiting (final on ${day(r.finalOn)})`
    : r.status === "attention" ? "Needs attention" : r.status === "approved" ? "Approved"
      : r.status === "queued" ? "Queued to print" : "Needs reconciliation";
export const StatusPill = ({ r }: { r: WeekRow }) => <Pill cls={STATUS_STYLE[r.status]}>{statusText(r)}</Pill>;

/** Under the status: why a row has no one-click checkbox, or that its approval binds the edited draft. */
function SelectNote({ r }: { r: WeekRow }) {
  const why = notSelectableReason(r);
  if (why) return <div className="text-xs text-slate-400 mt-1 break-words" data-testid={`text-not-selectable-${r.key}`}>Not in one-click: {why}</div>;
  if (reviewedHash(r) && isEdited(r)) return <div className="text-xs text-sky-300/90 mt-1" data-testid={`text-edited-${r.key}`}>Edited — approves the edited draft</div>;
  return null;
}

type Bucket = "final" | "pending" | "held" | "notMoved";
/** One row for a store, from its review (if any) and its place in the latest weekly run (if any). */
export function makeRow(c: Candidate | null, entry: Entry | null, bucket: Bucket | null): WeekRow {
  const r = c?.review ?? null;
  const reasons: string[] = [];
  let status: WeekStatus;
  if (r?.state === "uncertain") {
    status = "reconcile";
    reasons.push("A QuickBooks write has no recorded outcome. Reconcile by reading QuickBooks before anything else.");
  } else if (r?.check || r?.state === "check_created" || (bucket === "notMoved" && entry?.notMovedReason === "has_check")) {
    status = "queued";
  } else if (r && (r.state === "approved" || r.state === "vendor_created")) {
    status = "approved";
  } else if ((r && (r.state === "held" || r.state === "stopped_changed")) || (!r && c?.sourceHolds.length) || bucket === "held" || bucket === "notMoved") {
    status = "attention";
    if (r?.state === "stopped_changed") reasons.push("The draft changed after approval. Re-stage it and approve again.");
    if (r) reasons.push(...r.holds.map(h => h.message));
    else if (c) reasons.push(...c.sourceHolds.map(h => h.message));
    if (bucket === "notMoved") reasons.push(WRITE_IN_PROGRESS);
    if (!c) reasons.push(...(entry?.reasons ?? []));
    else if (!reasons.length && bucket === "held") reasons.push("Held at the last weekly evaluation. Review the current draft and weekly status.");
  } else if (!r && c && !c.eligible && !entry) {
    // Only reachable from the diagnostic candidate list; such stores never appear in This week.
    status = "attention";
    reasons.push("Not labeled “Check ready” on the store, so no draft can be staged.");
  } else if (bucket === "pending") {
    status = "waiting";
  } else {
    status = "ready";
  }
  const draft = r?.draft ?? null;
  return {
    key: c?.storeId ?? `weekly:${entry!.storeId}`, candidate: c, entry,
    storeName: draft?.storeName ?? c?.storeName ?? entry?.storeName ?? "—",
    organizationName: c?.organizationName ?? entry?.organizationName ?? "",
    eventId: c?.eventId ?? entry?.eventId ?? null,
    payee: draft?.payeeName ?? c?.payeeName ?? entry?.payeeName ?? null,
    amount: r?.check?.amount ?? draft?.amount ?? c?.amount ?? entry?.amount ?? null,
    status, finalOn: entry?.finalOn ?? null, reasons: [...new Set(reasons)],
    checkId: r?.check?.id ?? entry?.checkId ?? null, checkAt: checkWrittenAt(r),
    storePageId: c?.hubStore?.id ?? entry?.storeId ?? null,
  };
}

/** Merge the latest weekly run (final/pending/held/not moved) with each store's review state. */
export function buildWeekRows(candidates: Candidate[], latest: Result | null): WeekRow[] {
  const used = new Set<string>();
  const match = (id: string) => candidates.find(c => c.storeId === id || c.hubStore?.id === id) ?? null;
  const rows: WeekRow[] = [];
  const add = (c: Candidate | null, entry: Entry | null, bucket: Bucket | null) => { rows.push(makeRow(c, entry, bucket)); };
  if (latest) {
    for (const [bucket, list] of [["final", latest.final], ["pending", latest.pending], ["held", latest.held], ["notMoved", latest.notMoved]] as const) {
      for (const e of list) {
        const c = match(e.storeId);
        if(c?.review?.external)continue;
        if (c) { if (used.has(c.storeId)) continue; used.add(c.storeId); }
        add(c, e, bucket);
      }
    }
  }
  // Stores outside the latest run that are labeled "Check ready" or already in review and not yet written.
  // Checks written since the latest run (or the last 7 days) stay visible here as "Queued to print".
  const since = latest ? new Date(`${latest.cycleDate.slice(0, 10)}T00:00:00Z`).getTime() : Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const c of candidates) {
    if (c.review?.external || used.has(c.storeId)) continue;
    const written = checkWrittenAt(c.review);
    const active = c.review ? (!c.review.check && c.review.state !== "check_created") || (!!written && new Date(written).getTime() >= since) : c.eligible;
    if (active) add(c, null, null);
  }
  return rows.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.storeName.localeCompare(b.storeName));
}

/** One-sentence status line; anything wrong becomes one amber/red banner. */
export function ChecksStatusLine({ data, weekly, weeklyError, rows, onOpenSetup }: {
  data: Overview; weekly: WeeklyOverview | undefined; weeklyError: boolean; rows: WeekRow[]; onOpenSetup: () => void;
}) {
  const isProd = data.environment === "production";
  const ready = rows.filter(r => r.status === "ready");
  const total = ready.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const reconcile = rows.filter(r => r.status === "reconcile").length;
  const settingsHref = `/settings?group=connections&section=${isProd ? "quickbooks" : "quickbooks-sandbox"}`;
  const problems: { text: string; fix: React.ReactNode; red?: boolean }[] = [];
  const qbName = isProd ? "QuickBooks" : "The QuickBooks sandbox";
  const toSettings = <Link href={settingsHref} className="underline hover:text-white">QuickBooks settings</Link>;
  const toSetup = <button type="button" onClick={onOpenSetup} className="underline hover:text-white">Admin & setup</button>;
  if (data.sandbox.reauthorizationRequired) problems.push({ text: `${qbName} needs to be reconnected.`, fix: toSettings, red: true });
  else if (!data.sandbox.enabled) problems.push({ text: `${qbName} is turned off${data.sandbox.disabledReasons[0] ? `: ${data.sandbox.disabledReasons[0]}` : ""}.`, fix: toSettings });
  else if (!data.sandbox.connected) problems.push({ text: `${qbName} is not connected.`, fix: toSettings });
  if (isProd && data.policy && !data.policy.accountsPinned) problems.push({ text: "The bank and expense accounts for checks have not been chosen.", fix: toSetup });
  if (!data.writesEnabled) problems.push({ text: `${isProd ? "QuickBooks" : "Sandbox"} writes are off${data.writesDisabledReason ? ` (${data.writesDisabledReason})` : ""}.`, fix: isProd ? toSetup : <span>the development environment settings</span> });
  if (weeklyError) problems.push({ text: "The weekly run results could not be loaded, so held and waiting stores from the latest run are missing below.", fix: <span>Refresh, or check Admin & setup</span>, red: true });
  if (weekly?.latest?.state === "failed") problems.push({ text: "The latest weekly run failed before it finished.", fix: toSetup, red: true });
  if (reconcile) problems.push({ text: `${reconcile} check${reconcile === 1 ? "" : "s"} need${reconcile === 1 ? "s" : ""} reconciliation before anything else is written.`, fix: <span>Needs attention below</span>, red: true });
  const red = problems.some(p => p.red);

  return (
    <div className="space-y-2" data-testid="panel-checks-status">
      <p className="text-sm text-slate-300 flex items-center gap-x-2 gap-y-1 flex-wrap" data-testid="text-checks-status-line">
        <span>
          {weeklyError ? <span className="text-red-300">Weekly run unavailable</span> : !weekly ? <>Loading weekly run…</> : weekly.scheduled ? <>Next run <span className="text-white font-semibold">{day(weekly.nextRun)}</span></>
            : <>Weekly run: published Hub only</>}
          {" · "}<span className="text-white font-semibold">{ready.length} ready</span> for approval, <span className="text-white font-semibold">{fmtMoney(total)}</span>
        </span>
        {problems.length === 0
          ? <span className="inline-flex items-center gap-1 text-[#34d399] font-semibold" data-testid="text-systems-ok"><CheckCircle2 size={14} /> All systems OK</span>
          : <span className={`inline-flex items-center gap-1 font-semibold ${red ? "text-red-300" : "text-amber-300"}`}><AlertTriangle size={14} /> {problems.length} issue{problems.length === 1 ? "" : "s"}</span>}
      </p>
      {problems.length > 0 && (
        <div className={`rounded-lg border px-3 py-2.5 text-sm space-y-1 ${red ? "border-red-500/40 bg-red-500/10 text-red-100" : "border-amber-500/40 bg-amber-500/10 text-amber-100"}`} data-testid="banner-checks-problem">
          {problems.map((p, i) => (
            <p key={i} className="flex items-start gap-1.5">
              {p.red ? <XCircle size={14} className="mt-0.5 shrink-0 text-red-300" /> : <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-300" />}
              <span>{p.text} <span className="opacity-80">Fix in {p.fix}.</span></span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

function CheckDateCell({ r, isProd }: { r: WeekRow; isProd: boolean }) {
  if (!r.checkId) return <span className="text-slate-500">—</span>;
  return (
    <span className="inline-flex items-center gap-1.5 flex-wrap">
      <span className="text-slate-300">{r.checkAt ? easternDay(r.checkAt) : "Written"}</span>
      {isProd && <a href={qboCheckUrl(r.checkId)} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}
        className="inline-flex items-center gap-0.5 text-[#34d399] hover:underline text-xs" data-testid={`link-qbo-row-${r.key}`}>Open <ExternalLink size={11} /></a>}
    </span>
  );
}

/** The main view: current cycle's stores with plain status labels and a running total of selected ready rows. */
export function ThisWeekCard({ rows, isProd, loading, error, weeklyError, latest, onOpen, approveBlockedReason }: {
  rows: WeekRow[]; isProd: boolean; loading: boolean; error: boolean; weeklyError: boolean; latest: Result | null; onOpen: (r: WeekRow) => void;
  /** Why one-click approval is unavailable (writes off, not connected, batches off); null when it can run. */
  approveBlockedReason: string | null;
}) {
  const closedDate = (r: WeekRow) => (r.candidate?.closedAt ?? r.entry?.closedAt)?.slice(0, 10);
  const list = useListSort(rows, [
    { label: "Store", value: r => r.storeName },
    { label: "Store Closed Date", value: closedDate },
    { label: "Payee", value: r => r.payee },
    { label: "Amount", value: r => r.amount == null ? null : Number(r.amount), right: true },
    { label: "Status", value: statusText },
    { label: "Check date", value: r => r.checkAt ? Date.parse(r.checkAt) : null },
    { label: "QuickBooks check #", value: r => r.checkId },
  ]);
  // Every selectable row starts ticked; the admin unticks exceptions.
  const [unpicked, setUnpicked] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<Batch | null>(null);
  const readyKeys = new Set(rows.filter(r => reviewedHash(r)).map(r => r.key));
  const isPicked = (k: string) => readyKeys.has(k) && !unpicked.has(k);
  const chosen = rows.filter(r => isPicked(r.key));
  const chosenTotal = chosen.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const toggle = (k: string, on: boolean) => setUnpicked(p => { const n = new Set(p); if (on) n.delete(k); else n.add(k); return n; });
  const allOn = readyKeys.size > 0 && [...readyKeys].every(isPicked);
  const box = (r: WeekRow) => readyKeys.has(r.key) ? (
    <input type="checkbox" aria-label={`Select ${r.storeName}`} checked={isPicked(r.key)} onClick={e => e.stopPropagation()}
      onChange={e => toggle(r.key, e.target.checked)} className="h-4 w-4 accent-[#059669]" data-testid={`checkbox-week-${r.key}`} />
  ) : null;

  return (
    <section className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden" data-testid="panel-this-week">
      <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-base font-semibold text-white">This week</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            {weeklyError ? <span className="text-red-300">The weekly run could not be loaded; showing only stores labeled “Check ready” or in review.</span>
              : latest ? <>From the {day(latest.cycleDate)} run, plus stores labeled “Check ready” or in review.</> : "Stores labeled “Check ready” or in review. No weekly run yet."}
            {" "}Click a store for the full draft and actions.
          </p>
        </div>
        {readyKeys.size > 0 && (
          <div className="flex items-center gap-3 flex-wrap justify-end">
            <p className="text-sm text-slate-300" data-testid="text-selected-total">
              <span className="text-white font-semibold">{chosen.length}</span> selected · <span className="text-white font-semibold">{fmtMoney(chosenTotal)}</span>
            </p>
            <ApproveAndQueue chosen={chosen} total={chosenTotal} isProd={isProd} blockedReason={approveBlockedReason}
              onDone={(b) => { setResult(b); setUnpicked(new Set()); }} />
          </div>
        )}
      </div>
      {result && <BatchResults batch={result} onClose={() => setResult(null)} onUpdated={setResult} />}
      {latest?.notices.map(n => <p key={n} className="px-4 pt-2 text-xs text-amber-300 flex items-center gap-1.5"><AlertTriangle size={12} /> {n}</p>)}
      {loading ? (
        <div className="flex items-center justify-center py-12 text-slate-400 text-sm"><Loader2 size={18} className="animate-spin mr-2" /> Loading this week…</div>
      ) : error ? (
        <p className="text-center py-12 px-4 text-sm text-red-300">Could not load this week's checks.</p>
      ) : rows.length === 0 ? (
        <p className="text-center py-10 px-4 text-sm text-slate-400">{weeklyError ? "No labeled or in-review stores. Weekly run results are unavailable, so this list may be incomplete." : "Nothing to pay this week."}</p>
      ) : (
        <>
          {/* Desktop / tablet table */}
          <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-800 text-left text-xs text-slate-400">
                <th className="pl-4 pr-1 py-2.5 w-8">
                  {readyKeys.size > 0 && <input type="checkbox" aria-label="Select all ready" checked={allOn} className="h-4 w-4 accent-[#059669]"
                    onChange={e => setUnpicked(e.target.checked ? new Set() : new Set(readyKeys))} data-testid="checkbox-week-all" />}
                </th>
                {list.headers}
              </tr>
            </thead>
            <tbody>
              {list.sorted.map(r => (
                <tr key={r.key} onClick={() => onOpen(r)} data-testid={`row-check-${r.key}`}
                  className="border-b border-slate-800/60 last:border-0 cursor-pointer hover:bg-slate-800/40 align-top">
                  <td className="pl-4 pr-1 py-2.5">{box(r)}</td>
                  <td className="px-3 py-2.5">
                    <span className="font-semibold text-slate-100">{r.storeName}</span>
                    <div className="text-xs text-slate-500">{r.eventId ? `Sales ID ${r.eventId}` : "No Sales ID"}{r.entry?.reopened ? " · Reopened" : ""}</div>
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap text-slate-300">{day(closedDate(r))}</td>
                  <td className="px-3 py-2.5 text-slate-300">{r.payee ?? <span className="text-amber-300">Missing</span>}</td>
                  <td className="px-3 py-2.5 text-right text-slate-100 font-semibold whitespace-nowrap">{fmtMoney(r.amount)}</td>
                  <td className="px-3 py-2.5 max-w-[18rem]"><StatusPill r={r} /><SelectNote r={r} /></td>
                  <td className="px-3 py-2.5 whitespace-nowrap"><CheckDateCell r={r} isProd={isProd} /></td>
                  <td className="px-3 pr-4 py-2.5 text-slate-300">{r.checkId ?? <span className="text-slate-500">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {list.mobile}
          {/* Phone: stacked rows, no horizontal scrolling */}
          <ul className="md:hidden divide-y divide-slate-800">
            {list.sorted.map(r => (
              <li key={r.key} className="px-4 py-3 flex gap-3 cursor-pointer active:bg-slate-800/40" onClick={() => onOpen(r)} data-testid={`card-check-${r.key}`}>
                <div className="pt-0.5 w-4 shrink-0">{box(r)}</div>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-semibold text-slate-100 break-words">{r.storeName}</span>
                    <span className="text-slate-100 font-semibold whitespace-nowrap">{fmtMoney(r.amount)}</span>
                  </div>
                  <div className="text-xs text-slate-300">Store Closed Date: {day(closedDate(r))}</div>
                  <div className="text-xs text-slate-400 break-words">{r.eventId ? `Sales ID ${r.eventId}` : "No Sales ID"} · {r.payee ?? <span className="text-amber-300">payee missing</span>}</div>
                  <div className="flex items-center gap-2 flex-wrap text-xs">
                    <StatusPill r={r} />
                    {r.checkId && <span className="text-slate-400">Check #{r.checkId} ·</span>}
                    {r.checkId && <CheckDateCell r={r} isProd={isProd} />}
                  </div>
                  <SelectNote r={r} />
                </div>
                <ChevronRight size={16} className="text-slate-600 shrink-0 self-center" />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** Collapsed by default: one plain reason per held store and where to fix it. */
export function NeedsAttention({ rows, onOpen }: { rows: WeekRow[]; onOpen: (r: WeekRow) => void }) {
  const list = rows.filter(r => r.status === "attention" || r.status === "reconcile");
  return (
    <details className="bg-slate-900 border border-slate-800 rounded-xl group" data-testid="panel-needs-attention">
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-white flex items-center gap-2 list-none">
        <ChevronRight size={15} className="text-slate-500 transition-transform group-open:rotate-90" />
        <AlertTriangle size={15} className={list.length ? "text-amber-300" : "text-slate-500"} /> Needs attention
        <span className={`text-xs font-semibold rounded-full px-2 py-0.5 ${list.length ? "bg-amber-500/15 text-amber-300" : "bg-slate-800 text-slate-400"}`} data-testid="text-needs-attention-count">{list.length}</span>
      </summary>
      <div className="px-4 pb-4">
        {list.length === 0 ? <p className="text-sm text-slate-400">Nothing is held right now.</p> : (
          <ul className="divide-y divide-slate-800">
            {list.map(r => (
              <li key={r.key} className="py-2.5 flex flex-col sm:flex-row sm:items-start gap-1.5 sm:gap-4" data-testid={`attention-${r.key}`}>
                <div className="min-w-0 flex-1">
                  <button type="button" className="font-semibold text-slate-100 hover:underline text-left" onClick={() => onOpen(r)}>{r.storeName}</button>
                  {r.eventId && <span className="text-xs text-slate-500 ml-1.5">Sales ID {r.eventId}</span>}
                  <p className={`text-sm ${r.status === "reconcile" ? "text-red-200" : "text-amber-100/90"}`}>
                    {r.reasons[0] ?? "Held — open the store for details."}
                    {r.reasons.length > 1 && <span className="text-xs text-slate-400"> (+{r.reasons.length - 1} more in details)</span>}
                  </p>
                </div>
                <div className="flex gap-3 text-xs flex-wrap justify-start sm:justify-end">
                  {r.status === "attention" && r.candidate?.review?.holds.some(h => h.code === "missing_notes_no_verified_prior_check") && (
                    <button type="button" onClick={() => onOpen(r)} className="text-sky-300 font-semibold hover:underline">Open payee lookup</button>
                  )}
                  {r.storePageId && r.status !== "reconcile"
                    ? <Link href={`/chipply/${r.storePageId}`} className="text-[#34d399] hover:underline whitespace-nowrap" data-testid={`link-fix-${r.key}`}>Fix on store page</Link>
                    : null}
                  <button type="button" onClick={() => onOpen(r)} className="text-slate-300 hover:text-white hover:underline whitespace-nowrap">Open details</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

type Queued = { key: string; storeName: string; payee: string | null; amount: string | null; checkId: string; at: string | null };
const FOUR_WEEKS_MS = 28 * 24 * 60 * 60 * 1000;

/** Last 4 weeks of checks written to QuickBooks — how staff confirm "did it go out". */
export function RecentlyQueued({ candidates, batches, isProd, onOpen }: { candidates: Candidate[]; batches: Batch[]; isProd: boolean; onOpen: (storeId: string) => void }) {
  const list = useMemo(() => {
    const cutoff = Date.now() - FOUR_WEEKS_MS;
    const out = new Map<string, Queued>();
    for (const c of candidates) {
      const r = c.review;
      if (!r?.check || r.external) continue;
      out.set(r.check.id, { key: c.storeId, storeName: r.draft?.storeName ?? c.storeName, payee: r.draft?.payeeName ?? c.payeeName, amount: r.check.amount, checkId: r.check.id, at: checkWrittenAt(r) });
    }
    for (const b of batches) for (const i of b.items) {
      if (i.status !== "queued" || !i.checkId || out.has(i.checkId)) continue;
      out.set(i.checkId, { key: i.storeId, storeName: i.storeName, payee: null, amount: i.verifiedAmount ?? i.amount, checkId: i.checkId, at: b.completedAt ?? b.submittedAt });
    }
    return [...out.values()].filter(q => !q.at || new Date(q.at).getTime() >= cutoff)
      .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  }, [candidates, batches]);

  return (
    <details className="bg-slate-900 border border-slate-800 rounded-xl group" data-testid="panel-recently-queued">
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-white flex items-center gap-2 list-none">
        <ChevronRight size={15} className="text-slate-500 transition-transform group-open:rotate-90" />
        <History size={15} className="text-[#059669]" /> Recently queued <span className="text-xs font-normal text-slate-500">last 4 weeks · {list.length}</span>
      </summary>
      <div className="px-4 pb-4">
        {list.length === 0 ? <p className="text-sm text-slate-400">No checks were written to {isProd ? "QuickBooks" : "the sandbox"} in the last 4 weeks.</p> : (
          <ul className="divide-y divide-slate-800">
            {list.map(q => (
              <li key={q.checkId} className="py-2 grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 text-sm" data-testid={`queued-${q.checkId}`}>
                {candidates.some(c => c.storeId === q.key)
                  ? <button type="button" onClick={() => onOpen(q.key)} className="font-semibold text-slate-100 min-w-0 break-words text-left hover:underline">{q.storeName}</button>
                  : <span className="font-semibold text-slate-100 min-w-0 break-words">{q.storeName}</span>}
                <span className="text-slate-100 font-semibold text-right whitespace-nowrap">{fmtMoney(q.amount)}</span>
                <span className="text-xs text-slate-400 min-w-0 break-words">{q.payee ?? "Payee not recorded on batch"} · Check #{q.checkId} · queued {q.at ? easternDay(q.at) : "date unknown"}</span>
                <span className="text-xs text-right">
                  {isProd ? <a href={qboCheckUrl(q.checkId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[#34d399] hover:underline">QuickBooks <ExternalLink size={11} /></a>
                    : <span className="text-slate-500">Sandbox</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}
