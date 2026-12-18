import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CloudDownload, ExternalLink, Loader2, LogIn, Power, XCircle } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useStaff } from "@/components/auth/StaffGate";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

/**
 * Automatic Chipply report downloads (admin only).
 *  - ChipplyAutoFetchPanel: on/off switch and the saved Chipply sign-in (Chipply Checks → Admin & setup).
 *  - StoreAutoFetchRow: "Download from Chipply" on a store page, with the last result.
 * The server never sends keys; the sign-in link is shown only to the admin who opened it.
 */
const BASE = "/finance/chipply-report-fetch";
type Run = {
  id: string; storeId: string; salesId: string; storeName: string; trigger: "button" | "weekly" | "close_email"; by: string;
  startedAt: string; finishedAt: string | null; state: "running" | "imported" | "stopped" | "failed"; message: string;
  steps: Array<{ page: string; note: string }>;
  diagnostics: Array<{ step: string; blocked: string | null; matches: number; controls: string[]; page?: { elements: number; textChars: number; frames: number; sameSiteFrames: number; shadowRoots: number; frameInfo?: Array<{ src: string; width: number; height: number; shown: boolean; readable: boolean }>; words?: string[]; hiddenExport?: number; viewport?: { width: number; height: number }; ready?: string } | null }>;
  crossCheck: Array<{ label: string; dataExport: string; accountSummary: string; ok: boolean }>;
};
type Status = {
  configured: boolean; enabled: boolean; enabledBy: string | null; enabledAt: string | null;
  signIn: { saved: boolean; signedInAt: string | null; signedInBy: string | null; expiresAt: string | null; open: boolean; disconnected?: boolean; openStartedByYou: boolean; openExpiresAt: string | null };
  running: Run | null;
  weekly: { slot: string; at: string; picked: number; imported: number; stopped: number; skippedReason: string | null } | null;
  watch: { checkedAt: string | null; skippedReason: string | null; startedToday: number;
    list: Array<{ storeId: string; storeName: string; salesId: string; closeEmailAt: string; reason: string; tries: number; lastTryAt: string | null; lastResult: string | null }> } | null;
  events: Array<{ at: string; by: string; text: string }>;
  limits: { savedSignInDays: number; signInMinutes: number; downloadMinutes: number; weeklyStoreCap: number; watchDays?: number; watchDailyCap?: number; watchRetryHours?: number };
};
type Takeover = { url: string; expiresAt: string };
const KEY = ["chipply-report-fetch"];
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
const post = <T,>(path: string, body?: unknown) => apiFetch<T>(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body ?? {}) });

export function ChipplyAutoFetchPanel() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [takeover, setTakeover] = useState<Takeover | null>(null);
  const q = useQuery({ queryKey: KEY, queryFn: () => apiFetch<Status>(BASE), refetchInterval: (x) => (x.state.data?.running || x.state.data?.signIn.open ? 5000 : false) });
  const onErr = (e: unknown) => toast({ title: "Not done", description: (e as Error).message, variant: "destructive" });
  const set = (s: Status) => cache.setQueryData(KEY, s);
  const enable = useMutation({ mutationFn: (enabled: boolean) => post<Status>("/enable", { enabled }), onSuccess: (s) => { set(s); setTakeover(null); }, onError: onErr });
  const start = useMutation({ mutationFn: () => post<{ takeover: Takeover; status: Status }>("/signin/start"), onSuccess: (r) => { set(r.status); setTakeover(r.takeover); }, onError: onErr });
  const relink = useMutation({ mutationFn: () => post<{ takeover: Takeover }>("/signin/link"), onSuccess: (r) => setTakeover(r.takeover), onError: onErr });
  const finish = useMutation({ mutationFn: () => post<Status>("/signin/finish"), onSuccess: (s) => { set(s); setTakeover(null); toast({ title: "Chipply sign-in saved" }); }, onError: onErr });
  const disconnect = useMutation({ mutationFn: () => post<Status>("/disconnect"), onSuccess: (s) => { set(s); setTakeover(null); }, onError: onErr });

  const cancel = useMutation({ mutationFn: (expiresAt: string | null) => post<Status>("/signin/cancel", { expiresAt }), onSuccess: (status) => {
    set(status); setTakeover(null); toast({ title: "Sign-in cancelled", description: "Select Sign in to Chipply to open a new window." });
  }, onError: onErr });
  const s = q.data;
  const expired = !!s?.signIn.openExpiresAt && Date.parse(s.signIn.openExpiresAt) <= Date.now();
  const lost = expired || s?.signIn.disconnected;
  useEffect(() => {
    if (!takeover) return;
    const timer = setTimeout(() => setTakeover(null), Math.max(0, Date.parse(takeover.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [takeover]);
  const busy = cancel.isPending || relink.isPending || enable.isPending || start.isPending || finish.isPending || disconnect.isPending;
  const btn = "border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white";
  return (
    <section className="bg-slate-900 border border-slate-800 rounded-xl px-4 py-3 space-y-3 text-sm" data-testid="panel-chipply-autofetch">
      <div className="flex items-center gap-2 flex-wrap">
        <CloudDownload size={15} className="text-[#059669]" />
        <h2 className="text-sm font-semibold text-white">Automatic Chipply report downloads</h2>
        {s && (
          <Button size="sm" variant="outline" className={`ml-auto ${btn}`} disabled={busy || !s.configured || !!s.running}
            onClick={() => enable.mutate(!s.enabled)} data-testid="button-autofetch-toggle">
            <Power size={13} className="mr-1.5" />{s.enabled ? "Turn off" : "Turn on"}
          </Button>
        )}
      </div>
      <p className="text-xs text-slate-400">
        Downloads a store's Data Export ("All Results") and Account Summary PDF from Chipply with your saved Chipply sign-in, checks that they match each other and this store, and imports them like a manual upload (earlier versions are kept). Runs from the store page's button; automatically within about an hour of a store's close email, then about once a day until every order is Complete (up to {s?.limits.watchDays ?? 45} days, at most {s?.limits.watchDailyCap ?? 10} downloads a day, 7 AM–7 PM Eastern); and on Wednesdays at 7 AM Eastern for up to {s?.limits.weeklyStoreCap ?? 10} closed stores still missing a report. Automatic runs happen in the published Hub only.
      </p>
      {q.isLoading && <p className="text-xs text-slate-500">Loading…</p>}
      {q.isError && <p className="text-xs text-red-300">The status could not be loaded.</p>}
      {s && !s.configured && <p className="text-xs text-amber-300">Browserbase is not configured in this environment.</p>}
      {s && (
        <div className="grid sm:grid-cols-2 gap-x-6 gap-y-1 text-xs" data-testid="autofetch-status">
          <div className="flex justify-between gap-3"><span className="text-slate-400">Switch</span><span className={s.enabled ? "text-emerald-300" : "text-slate-300"}>{s.enabled ? `On · ${s.enabledBy ?? ""}` : "Off"}</span></div>
          <div className="flex justify-between gap-3"><span className="text-slate-400">Chipply sign-in</span>
            <span className={s.signIn.saved ? "text-emerald-300" : "text-slate-300"}>{s.signIn.saved ? `Saved until ${when(s.signIn.expiresAt)}` : s.signIn.open && lost ? "Sign-in disconnected" : s.signIn.open ? "Sign-in window open" : "Not signed in"}</span></div>
          <div className="flex justify-between gap-3"><span className="text-slate-400">Running now</span><span className="text-slate-200">{s.running ? `${s.running.storeName} (Sales ID ${s.running.salesId})` : "—"}</span></div>
          <div className="flex justify-between gap-3"><span className="text-slate-400">Last weekly run</span>
            <span className="text-slate-200">{s.weekly ? `${s.weekly.slot}: ${s.weekly.skippedReason ?? `${s.weekly.imported} imported, ${s.weekly.stopped} stopped`}` : "—"}</span></div>
          <div className="flex justify-between gap-3"><span className="text-slate-400">Close-email check</span>
            <span className="text-slate-200">{s.watch?.checkedAt ? `${when(s.watch.checkedAt)} · ${s.watch.skippedReason ?? `${s.watch.startedToday} download(s) today`}` : "—"}</span></div>
        </div>
      )}
      {s?.watch && s.watch.list.length > 0 && (
        <details className="text-xs" data-testid="autofetch-watch-list">
          <summary className="cursor-pointer text-slate-400">Waiting for complete reports ({s.watch.list.length} store{s.watch.list.length === 1 ? "" : "s"})</summary>
          <ul className="mt-1 space-y-1">
            {s.watch.list.map(w => (
              <li key={w.storeId} className="text-slate-300">
                <span className="text-slate-100">{w.storeName}</span> <span className="text-slate-500">(Sales ID {w.salesId}, closed {when(w.closeEmailAt)})</span> · {w.reason}
                {w.lastTryAt && <span className="text-slate-500"> · last try {when(w.lastTryAt)} ({w.tries}): {w.lastResult}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {s?.enabled && (
        <div className="space-y-2 border-t border-slate-800 pt-3">
          {!s.signIn.open && (
            <div className="flex items-center gap-2 flex-wrap">
              <Button size="sm" className="bg-[#059669] hover:bg-[#047857] text-white" disabled={busy || !!s.running} onClick={() => start.mutate()} data-testid="button-autofetch-signin">
                <LogIn size={13} className="mr-1.5" />{s.signIn.saved ? "Sign in again" : "Sign in to Chipply"}
              </Button>
              {s.signIn.saved && (
                <Button size="sm" variant="outline" className={btn} disabled={busy || !!s.running} onClick={() => disconnect.mutate()} data-testid="button-autofetch-disconnect">
                  Delete saved sign-in
                </Button>
              )}
              <span className="text-xs text-slate-500">Opens a private Chipply window for {s.limits.signInMinutes} minutes. You type your password there; the Hub never sees it. The sign-in is kept for {s.limits.savedSignInDays} days or until Chipply ends it.</span>
            </div>
          )}
          {s.signIn.open && (
            <div className="rounded-md border border-slate-700 bg-slate-950 px-3 py-2 space-y-2 text-xs" data-testid="autofetch-signin-open">
              {lost ? <p role="alert" className="text-amber-300">The browser disconnected or expired. Cancel this unfinished sign-in, then sign in again.</p>
                : <p className="text-slate-300">Open the window, sign in and complete any verification. Once the Chipply dashboard appears, close that tab and finish here. If the tab disconnects, close it and get a new window link.</p>}
              <div className="flex items-center gap-2 flex-wrap">
                {!lost && s.signIn.openStartedByYou && <>
                  {takeover && <a href={takeover.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-emerald-300 underline" data-testid="link-autofetch-takeover">
                    <ExternalLink size={12} /> Open Chipply sign-in window
                  </a>}
                  <Button size="sm" variant="outline" className={btn} disabled={busy} onClick={() => relink.mutate()}>Get a new window link</Button>
                  <Button size="sm" className="bg-[#059669] hover:bg-[#047857] text-white" disabled={busy} onClick={() => finish.mutate()} data-testid="button-autofetch-finish">Finish sign-in</Button>
                </>}
                {s.signIn.openStartedByYou || expired ? <Button size="sm" variant="outline" className={btn} disabled={busy} onClick={() => cancel.mutate(s.signIn.openExpiresAt)}>Cancel unfinished sign-in</Button> : <span>Another admin opened this sign-in.</span>}
                <span className="text-slate-500">Window closes at {when(s.signIn.openExpiresAt)}.</span>
              </div>
            </div>
          )}
        </div>
      )}
      {s && s.events.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-slate-400">History</summary>
          <ul className="mt-1 space-y-0.5 text-slate-400">{s.events.map((e, i) => <li key={i}>{when(e.at)} · {e.by} · {e.text}</li>)}</ul>
        </details>
      )}
    </section>
  );
}

/** Store page row (admin only). */
export function StoreAutoFetchRow({ storeId }: { storeId: string }) {
  const { role } = useStaff();
  if (role !== "admin") return null;
  return <StoreRow storeId={storeId} />;
}

function StoreRow({ storeId }: { storeId: string }) {
  const cache = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const key = ["chipply-report-fetch-store", storeId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => apiFetch<{ ready: boolean; enabled: boolean; signedIn: boolean; busy: boolean; runs: Run[] }>(`${BASE}/stores/${encodeURIComponent(storeId)}`),
    refetchInterval: (x) => (x.state.data?.runs[0]?.state === "running" ? 4000 : false),
  });
  const last = q.data?.runs[0] ?? null;
  const running = last?.state === "running";
  // When a run finishes, refresh the report panels and check figures it fed.
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!q.data) return;
    const finished = last && last.state !== "running" ? last.id : "";
    if (seen.current === null) { seen.current = finished; return; } // what was already there when the page opened
    if (!finished || seen.current === finished) return;
    seen.current = finished;
    for (const k of ["chipply-account-summary", "chipply-detailed-data", "chipply-store-check-holds", "chipply-store-check-cycle"]) cache.invalidateQueries({ queryKey: [k, storeId] });
  }, [q.data, last?.id, last?.state, cache, storeId]);
  const start = useMutation({
    mutationFn: () => apiFetch<{ run: Run }>(`${BASE}/stores/${encodeURIComponent(storeId)}/run`, { method: "POST", body: "{}" }),
    onMutate: () => setError(null),
    onError: (e) => setError((e as Error).message),
    onSuccess: () => cache.invalidateQueries({ queryKey: key }),
  });
  const d = q.data;
  const why = !d ? null : !d.enabled ? "Turn on automatic downloads in Chipply Checks → Admin & setup." : !d.signedIn ? "Sign in to Chipply in Chipply Checks → Admin & setup." : d.busy ? "Another store is downloading now." : null;
  return (
    <div className="space-y-1 border-t border-slate-800 pt-3" data-testid="row-chipply-autofetch">
      <div className="flex items-center gap-2 flex-wrap">
        <CloudDownload size={15} className="text-[#059669]" />
        <h3 className="text-sm font-semibold text-white">Download both from Chipply <span className="font-normal text-slate-500">· Data Export + Account Summary</span></h3>
        <Button size="sm" variant="outline" className="ml-auto border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white"
          disabled={!d?.ready || d.busy || running || start.isPending} onClick={() => start.mutate()} data-testid="button-chipply-autofetch">
          {running || start.isPending ? <><Loader2 size={13} className="mr-1.5 animate-spin" />Downloading…</> : <><CloudDownload size={13} className="mr-1.5" />Download from Chipply</>}
        </Button>
      </div>
      {why && <p className="text-xs text-slate-500">{why}</p>}
      {running && <p className="text-xs text-slate-400">Chipply is being read in a private browser. This takes 2–5 minutes; you can leave this page.</p>}
      {error && <p className="text-xs text-red-300" data-testid="text-autofetch-error">{error}</p>}
      {last && !running && (
        <div className="text-xs space-y-1" data-testid="autofetch-last-run">
          <p className={last.state === "imported" ? "text-emerald-300" : "text-amber-300"}>
            {last.state === "imported" ? <CheckCircle2 size={12} className="inline mr-1" /> : <XCircle size={12} className="inline mr-1" />}
            {when(last.finishedAt)} ({last.trigger === "weekly" ? "weekly run" : last.trigger === "close_email" ? "after close email" : last.by}): {last.message}
          </p>
          {last.crossCheck.length > 0 && (
            <p className="text-slate-400">Check: {last.crossCheck.map(c => `${c.label} ${c.dataExport}${c.ok ? " ✓" : ` ≠ ${c.accountSummary}`}`).join(" · ")}</p>
          )}
          {(last.steps.length > 0 || last.diagnostics.length > 0) && (
            <details>
              <summary className="cursor-pointer text-slate-500">Steps</summary>
              <ol className="mt-1 list-decimal pl-5 text-slate-400 space-y-0.5">{last.steps.map((st, i) => <li key={i}>{st.note} <span className="text-slate-600">({st.page})</span></li>)}</ol>
              {last.diagnostics.map((g, i) => (
                <p key={i} className="text-slate-500">Seen at "{g.step}": {g.matches} match(es){g.controls.length ? `; controls: ${g.controls.join(", ")}` : "; no controls visible"}{g.page ? ` · page: ${g.page.elements} elements, ${g.page.textChars} text characters, ${g.page.frames} frame(s) (${g.page.sameSiteFrames} readable), ${g.page.shadowRoots} shadow root(s)` : ""}{g.page?.frameInfo?.length ? ` · frames: ${g.page.frameInfo.map(f => `${f.src || "(no address)"} ${f.width}×${f.height}${f.shown ? "" : " hidden"}${f.readable ? " readable" : " not readable"}`).join("; ")}` : ""}{g.page?.viewport ? ` · window ${g.page.viewport.width}×${g.page.viewport.height}, page ${g.page.ready}, hidden Export controls: ${g.page.hiddenExport ?? 0}` : ""}{g.page?.words?.length ? ` · words on page (* = clickable): ${g.page.words.join(", ")}` : ""}</p>
              ))}
            </details>
          )}
        </div>
      )}
    </div>
  );
}
