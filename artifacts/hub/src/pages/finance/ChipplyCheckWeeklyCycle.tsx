import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, CalendarClock, Eye, Loader2, Mail, Play, RotateCcw } from "lucide-react";
import { fmtMoney } from "../ChipplyStores";

/**
 * Weekly Wednesday cycle: Held for error / Pending 1-week pause / Final
 * (ready for approval). Hub bookkeeping only — nothing here approves a check
 * or talks to QuickBooks.
 */
export type Entry = {
  storeId: string; eventId: string | null; storeName: string; organizationName: string; closedAt: string | null;
  payeeName: string | null; amount: string | null; reopened: boolean; closeEmails: number;
  reasons?: string[]; intakeCycle?: string | null; finalOn?: string | null; restartReason?: string | null;
  notMovedReason?: "has_check" | "write_in_progress"; checkId?: string | null;
};
export type Result = { cycleDate: string; includeFrom: string; held: Entry[]; pending: Entry[]; final: Entry[]; notMoved: Entry[]; notices: string[] };
type Email = { state: string; mode: "preview" | "live"; message: { to: string; subject: string; text: string }; finishedAt: string | null; error?: string };
type Cycle = { cycleDate: string; trigger: string; runBy: string | null; state: "running" | "complete" | "failed"; completedAt: string | null; result: Result | null; email: Email | null };
export type WeeklyOverview = {
  schedule: string; scheduled: boolean; nextRun: string; manualRunAvailable: boolean; emailMode: "preview" | "live"; emailNote: string | null;
  settings: { includeClosedOnOrAfter: string; setBy: string | null; setAt: string | null };
  latest: Cycle | null;
  recent: Array<{ cycleDate: string; state: string; trigger: string; emailState: string | null; counts: { held: number; pending: number; final: number } | null }>;
};

const base = `${import.meta.env.BASE_URL}api/finance/chipply-checks-weekly`;
export const WEEKLY_KEY = ["finance", "chipply-checks-weekly"] as const;
const KEY = WEEKLY_KEY;
/** Shared with the page's status line and This week table (same cache entry). */
export const useWeeklyOverview = () => useQuery({ queryKey: KEY, queryFn: () => customFetch<WeeklyOverview>(base), refetchOnMount: "always" });
export const day = (d: string | null | undefined) => d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }) : "—";
const EMAIL_STATE: Record<string, string> = {
  previewed: "Preview stored (not sent)", claimed: "Sending…", sent: "Sent to info@", unconfirmed: "Unconfirmed — check the inbox before resending", failed: "Refused by the email provider (not sent)",
};

/**
 * Admin & setup controls for the weekly cycle: start date, preview/run-now, the
 * summary-email preview and recent runs. The latest run's stores are shown in
 * the page's This week table; a preview's stores are listed here.
 */
export function ChipplyCheckWeeklyCycle({ onOpenFinal }: { onOpenFinal: (storeId: string) => boolean }) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [preview, setPreview] = useState<{ result: Result; email: { subject: string; text: string } } | null>(null);
  const [showEmail, setShowEmail] = useState(false);
  const [from, setFrom] = useState<string | null>(null);
  const q = useWeeklyOverview();
  const err = (e: unknown) => toast({ title: "Not completed", description: (e as { data?: { error?: string } })?.data?.error ?? "Request failed", variant: "destructive" });
  const doPreview = useMutation({ mutationFn: () => customFetch<{ result: Result; email: { subject: string; text: string } }>(`${base}/preview`, { method: "POST" }), onSuccess: setPreview, onError: err });
  const run = useMutation({
    mutationFn: () => customFetch<{ cycle: Cycle }>(`${base}/run`, { method: "POST" }),
    onSuccess: () => { setPreview(null); toast({ title: "Weekly cycle ran" }); cache.invalidateQueries({ queryKey: KEY }); },
    onError: (e) => { err(e); cache.invalidateQueries({ queryKey: KEY }); },
  });
  const save = useMutation({
    mutationFn: (d: string) => customFetch(`${base}/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ includeClosedOnOrAfter: d }) }),
    onSuccess: () => { setFrom(null); toast({ title: "Start date saved" }); cache.invalidateQueries({ queryKey: KEY }); },
    onError: err,
  });
  const o = q.data;
  const latest: Result | null = o?.latest?.state === "complete" ? o.latest.result : null;
  const shown: Result | null = preview?.result ?? null;
  const failed = o?.latest?.state === "failed" ? o.latest : null;

  return (
    <div id="weekly" className="bg-slate-900 border border-slate-800 rounded-xl p-4 sm:p-5 space-y-4" data-testid="panel-weekly-cycle">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold text-white flex items-center gap-2"><CalendarClock size={15} className="text-[#059669]" /> Weekly cycle</h2>
          {o && <p className="text-xs text-slate-400 mt-1">
            {o.scheduled ? <>Runs automatically {o.schedule}. Next run: <span className="text-slate-200">{day(o.nextRun)}</span>.</>
              : <>The automatic run ({o.schedule}) happens only in the published Hub. Here you can preview or run it by hand.</>}
            {" "}Email: {o.emailMode === "live" ? "sent to info@mintprintworks.com" : (o.emailNote ?? "preview only")}
          </p>}
        </div>
        <div className="flex gap-2 flex-wrap">
          <Button size="sm" variant="outline" disabled={doPreview.isPending} onClick={() => doPreview.mutate()}
            className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-weekly-preview">
            {doPreview.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <Eye size={14} className="mr-1.5" />} Preview today
          </Button>
          {(o?.manualRunAvailable || failed) && (
            <Button size="sm" disabled={run.isPending} onClick={() => run.mutate()} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-weekly-run">
              {run.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : failed ? <RotateCcw size={14} className="mr-1.5" /> : <Play size={14} className="mr-1.5" />}
              {failed ? "Retry today's failed run" : "Run now"}
            </Button>
          )}
        </div>
      </div>

      {o && (
        <div className="flex items-center gap-2 flex-wrap text-xs text-slate-400">
          <span>Stores closed on or after</span>
          {from === null ? (
            <><span className="text-slate-200">{day(o.settings.includeClosedOnOrAfter)}</span>
              <button className="text-[#34d399] hover:underline" onClick={() => setFrom(o.settings.includeClosedOnOrAfter)} data-testid="button-weekly-edit-start">Change</button></>
          ) : (
            <><input type="date" value={from} onChange={e => setFrom(e.target.value)} className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-100" data-testid="input-weekly-start" />
              <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => save.mutate(from)} className="h-7 border-slate-700 text-slate-300">Save</Button>
              <button className="text-slate-400 hover:text-white" onClick={() => setFrom(null)}>Cancel</button></>
          )}
          <span>are included. Older stores are left out.</span>
        </div>
      )}

      {q.isLoading ? <div className="flex items-center text-sm text-slate-400"><Loader2 size={14} className="animate-spin mr-2" /> Loading…</div>
        : q.isError ? <p className="text-sm text-red-300">Could not load the weekly cycle.</p>
        : !shown ? <p className="text-sm text-slate-400">{failed ? "Today's run failed before it finished; no store was moved and no email was sent."
          : latest ? <>Last run: <span className="text-slate-200">{day(latest.cycleDate)}</span> ({o!.latest!.trigger === "schedule" ? "automatic" : `by ${o!.latest!.runBy ?? "staff"}`}) — {latest.final.length} final, {latest.pending.length} pending, {latest.held.length} held. Its stores are listed under This week.</>
          : "No cycle has run yet."}</p>
        : (
          <div className="space-y-4">
            <p className="text-xs text-slate-400">
              <span className="text-amber-300 font-semibold">Preview for today — nothing was saved or sent.</span>
              <button className="ml-2 text-slate-400 hover:text-white underline" onClick={() => setPreview(null)} data-testid="button-weekly-clear-preview">Clear preview</button>
              {" "}Amounts are draft amounts; nothing here is approved, created or paid.
            </p>
            {shown.notices.map(n => <p key={n} className="text-xs text-amber-300 flex items-center gap-1.5"><AlertTriangle size={12} /> {n}</p>)}
            <Section title="Final — ready for approval" tone="green" items={shown.final} render={e => (
              <button className="text-[#34d399] hover:underline text-xs" onClick={() => { if (!onOpenFinal(e.storeId)) window.location.assign(`${import.meta.env.BASE_URL}chipply/${e.storeId}`); }}
                data-testid={`button-weekly-open-${e.storeId}`}>Open for approval</button>)} />
            <Section title="Pending 1-week pause" tone="slate" items={shown.pending} render={e => (
              <span className="text-xs text-slate-400">Final on {day(e.finalOn)}{e.restartReason ? ` · Restarted: ${e.restartReason}` : ""}</span>)} />
            <Section title="Held for error" tone="amber" items={shown.held} render={e => (
              <ul className="text-xs text-amber-200/90 list-disc pl-4">{(e.reasons ?? []).map(r => <li key={r}>{r}</li>)}</ul>)} />
            {shown.notMoved.length > 0 && <Section title="Reported, not moved" tone="slate" items={shown.notMoved} render={e => (
              <span className="text-xs text-slate-400">{e.notMovedReason === "has_check" ? `Already has QuickBooks check ${e.checkId}` : "A QuickBooks write is in progress"}</span>)} />}
          </div>
        )}

      {(preview?.email || o?.latest?.email) && (
        <div className="border-t border-slate-800 pt-3">
          <button className="text-xs text-slate-300 flex items-center gap-1.5 hover:text-white" onClick={() => setShowEmail(v => !v)} data-testid="button-weekly-email">
            <Mail size={12} /> {preview ? "Email that would be sent" : `Summary email — ${EMAIL_STATE[o!.latest!.email!.state] ?? o!.latest!.email!.state}`} ({showEmail ? "hide" : "show"})
          </button>
          {showEmail && (() => {
            const m = preview?.email ?? o!.latest!.email!.message;
            return <pre className="mt-2 whitespace-pre-wrap text-xs text-slate-300 bg-slate-950 border border-slate-800 rounded p-3"><b>To: info@mintprintworks.com</b>{"\n"}<b>Subject: {m.subject}</b>{"\n\n"}{m.text}</pre>;
          })()}
        </div>
      )}

      {o && o.recent.length > 1 && (
        <div className="text-xs text-slate-500 border-t border-slate-800 pt-3">
          Recent runs: {o.recent.map(r => `${day(r.cycleDate)} — ${r.state === "complete" && r.counts ? `${r.counts.final} final, ${r.counts.pending} pending, ${r.counts.held} held` : r.state}`).join(" · ")}
        </div>
      )}
    </div>
  );
}

function Section({ title, tone, items, render }: { title: string; tone: "green" | "slate" | "amber"; items: Entry[]; render: (e: Entry) => React.ReactNode }) {
  const color = tone === "green" ? "text-[#34d399]" : tone === "amber" ? "text-amber-300" : "text-slate-200";
  return (
    <div>
      <p className={`text-xs font-semibold uppercase tracking-wide ${color}`}>{title} ({items.length})</p>
      {items.length === 0 ? <p className="text-xs text-slate-500 mt-1">None</p> : (
        <div className="overflow-x-auto mt-1.5">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-[11px] text-slate-500 border-b border-slate-800">
              <th className="py-1.5 pr-3 font-semibold">Store</th><th className="py-1.5 pr-3 font-semibold">Organization</th>
              <th className="py-1.5 pr-3 font-semibold">Date closed</th><th className="py-1.5 pr-3 font-semibold">Payee</th>
              <th className="py-1.5 pr-3 font-semibold text-right">Draft amount</th><th className="py-1.5 font-semibold" />
            </tr></thead>
            <tbody>{items.map(e => (
              <tr key={e.storeId} className="border-b border-slate-800/60 last:border-0 align-top" data-testid={`row-weekly-${e.storeId}`}>
                <td className="py-1.5 pr-3">
                  <Link href={`/chipply/${e.storeId}`} className="text-slate-100 font-medium hover:underline">{e.storeName}</Link>
                  {e.eventId && <span className="text-xs text-slate-500 ml-1.5">#{e.eventId}</span>}
                  {e.reopened && <span className="ml-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-300">Reopened</span>}
                </td>
                <td className="py-1.5 pr-3 text-slate-300">{e.organizationName || "—"}</td>
                <td className="py-1.5 pr-3 text-slate-300 whitespace-nowrap">{day(e.closedAt)}</td>
                <td className="py-1.5 pr-3 text-slate-300">{e.payeeName ?? <span className="text-amber-300">Missing</span>}</td>
                <td className="py-1.5 pr-3 text-right text-slate-100 whitespace-nowrap">{e.amount ? fmtMoney(e.amount) : "—"}</td>
                <td className="py-1.5">{render(e)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}
