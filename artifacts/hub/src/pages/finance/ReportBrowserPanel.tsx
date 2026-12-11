import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { ChipplyReportPilot } from "./ChipplyReportPilot";
import { CheckCircle2, ExternalLink, Globe, Loader2, LogIn, PlugZap, Power, ShieldCheck, XCircle } from "lucide-react";

/**
 * Report-browser connection panel (Browserbase pilot). Development only, admin
 * only, separate from QuickBooks. The server never sends keys or browser links
 * here; this panel only shows sanitized results.
 */
type Smoke = {
  ok: boolean; at: string; durationMs: number; stoppedBeforeBrowser: boolean;
  steps: { name: string; ok: boolean; detail: string }[];
  plan: { confirmedFree: boolean; planName?: string | null; includedMinutes?: number | null; concurrency: number | null; browserMinutesUsed: number | null };
  browserProduct: string | null; sessionRef: string | null; released: boolean; finalStatus: string | null;
};
type SignInStatus = {
  consent: { given: boolean; by: string; on: string }; allowedDomains: string[];
  sessionMinutes: number; takeoverLinkMinutes: number; safeguards: string[];
  active: boolean; startedAt: string | null; expiresAt: string | null; startedByYou: boolean; sessionRef: string | null;
  lastEnded: { at: string; reason: string } | null;
};
type Takeover = { url: string; expiresAt: string };
type Status = {
  keyConfigured: boolean; projectId: string;
  settings: Record<string, string | number>;
  lastSmoke: Smoke | null; nextSmokeAllowedAt: string | null;
  chipplySignIn: SignInStatus;
};

const url = `${import.meta.env.BASE_URL}api/finance/report-browser`;
const KEY = ["/api/finance/report-browser"];
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" });

export function ReportBrowserPanel() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const status = useQuery({ queryKey: KEY, queryFn: () => customFetch<Status>(url), refetchOnMount: "always",
    refetchInterval: (q) => (q.state.data?.chipplySignIn.active ? 30_000 : false) });
  const run = useMutation({
    mutationFn: () => customFetch<Smoke>(`${url}/smoke-test`, { method: "POST" }),
    onSuccess: (r) => toast({ title: r.ok ? "Browser connection works" : "Connection test did not pass", variant: r.ok ? undefined : "destructive" }),
    onError: (e: unknown) => toast({ title: "Not run", description: (e as { data?: { error?: string } })?.data?.error ?? "Request failed", variant: "destructive" }),
    onSettled: () => cache.invalidateQueries({ queryKey: KEY }),
  });
  const s = status.data;
  const coolingDown = !!s?.nextSmokeAllowedAt && new Date(s.nextSmokeAllowedAt).getTime() > Date.now();

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden" data-testid="panel-report-browser">
      <div className="px-4 py-3 border-b border-slate-800 flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <Globe size={15} className="text-[#059669]" /> Report browser connection
            <span className="text-[11px] font-normal text-slate-500">Browserbase · pilot</span>
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            A cloud browser for retrieving Chipply reports later. Separate from QuickBooks. Recording, session logs, captcha solving, stealth and proxies are off.
          </p>
        </div>
        <Button
          variant="outline" size="sm" disabled={!s?.keyConfigured || coolingDown || run.isPending}
          onClick={() => run.mutate()} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white"
          data-testid="button-report-browser-smoke"
        >
          {run.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <PlugZap size={14} className="mr-1.5" />}
          Test blank browser
        </Button>
      </div>

      {status.isLoading ? (
        <div className="flex items-center justify-center py-8 text-slate-400 text-sm"><Loader2 size={16} className="animate-spin mr-2" /> Loading…</div>
      ) : status.isError || !s ? (
        <p className="px-4 py-6 text-sm text-red-300">Could not load the report browser status.</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-0 md:divide-x divide-slate-800">
          <div className="px-4 py-3 space-y-2" data-testid="report-browser-smoke">
            <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">Blank-browser connection test</p>
            <p className="text-xs text-slate-400">
              API key: {s.keyConfigured ? <span className="text-[#34d399]">set in development Secrets</span> : <span className="text-amber-300">not set</span>}
              {" · "}Project: {s.projectId}
            </p>
            {!s.lastSmoke ? (
              <p className="text-sm text-slate-400">Not run yet.</p>
            ) : (
              <>
                <p className={`text-sm font-semibold flex items-center gap-1.5 ${s.lastSmoke.ok ? "text-[#34d399]" : "text-red-300"}`}>
                  {s.lastSmoke.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                  {s.lastSmoke.ok ? "Passed" : s.lastSmoke.stoppedBeforeBrowser ? "Stopped before creating a browser" : "Did not pass"}
                  <span className="text-xs font-normal text-slate-500">{when(s.lastSmoke.at)} · {(s.lastSmoke.durationMs / 1000).toFixed(1)}s</span>
                </p>
                <ul className="space-y-1">
                  {s.lastSmoke.steps.map((st, i) => (
                    <li key={i} className="text-xs flex gap-1.5">
                      {st.ok ? <CheckCircle2 size={12} className="text-[#34d399] mt-0.5 shrink-0" /> : <XCircle size={12} className="text-red-300 mt-0.5 shrink-0" />}
                      <span className="text-slate-300"><span className="font-semibold">{st.name}:</span> {st.detail}</span>
                    </li>
                  ))}
                </ul>
                {s.lastSmoke.sessionRef && <p className="text-[11px] text-slate-500">Session reference …{s.lastSmoke.sessionRef} · no page was opened</p>}
              </>
            )}
            {coolingDown && <p className="text-[11px] text-slate-500">Next test allowed after {when(s.nextSmokeAllowedAt!)}.</p>}
          </div>

          <ChipplySignIn s={s.chipplySignIn} />
        </div>
      )}
      <ChipplyReportPilot />
    </div>
  );
}

const errText = (e: unknown) => (e as { data?: { error?: string } })?.data?.error ?? "Request failed";
const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });

/**
 * Consented Chipply sign-in. The takeover link lives only in this component's
 * memory: it is never written to storage, the URL bar or the query cache.
 */
function ChipplySignIn({ s }: { s: SignInStatus }) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [takeover, setTakeover] = useState<Takeover | null>(null);
  const refresh = () => cache.invalidateQueries({ queryKey: KEY });
  const onError = (e: unknown) => { toast({ title: "Not completed", description: errText(e), variant: "destructive" }); refresh(); };
  const start = useMutation({
    mutationFn: () => customFetch<{ takeover: Takeover }>(`${url}/chipply-signin/start`, { method: "POST" }),
    onSuccess: (r) => { setTakeover(r.takeover); toast({ title: "Chipply sign-in is open", description: "Open it and sign in yourself. The Hub will not type or click anything." }); refresh(); },
    onError,
  });
  const relink = useMutation({
    mutationFn: () => customFetch<{ takeover: Takeover }>(`${url}/chipply-signin/link`, { method: "POST" }),
    onSuccess: (r) => setTakeover(r.takeover), onError,
  });
  const stop = useMutation({
    mutationFn: () => customFetch(`${url}/chipply-signin/disconnect`, { method: "POST" }),
    onSuccess: () => { setTakeover(null); toast({ title: "Disconnected", description: "The browser was closed and its profile deleted." }); refresh(); },
    onError,
  });
  const linkValid = !!takeover && s.active && s.startedByYou && new Date(takeover.expiresAt).getTime() > Date.now();

  return (
    <div className="px-4 py-3 space-y-2 border-t md:border-t-0 border-slate-800" data-testid="report-browser-chipply-signin">
      <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold flex items-center gap-1.5">
        <LogIn size={11} /> Chipply sign-in · {s.allowedDomains.join(", ")}
      </p>
      <p className="text-xs text-slate-400">Consent given by {s.consent.by} on {s.consent.on}. Sign in yourself, including any 2FA; the Hub stops at the sign-in page.</p>

      {s.active ? (
        <div className="rounded-lg border border-[#059669]/30 bg-[#059669]/10 px-3 py-2 space-y-2" data-testid="chipply-signin-active">
          <p className="text-sm font-semibold text-[#34d399]">Open · ends by {clock(s.expiresAt!)}</p>
          {s.startedByYou ? (
            linkValid ? (
              <a href={takeover!.url} target="_blank" rel="noreferrer noopener" referrerPolicy="no-referrer"
                className="inline-flex items-center gap-1.5 text-sm font-semibold text-white bg-[#059669] hover:bg-[#047857] rounded-md px-3 py-1.5"
                data-testid="link-chipply-takeover">
                Open Chipply sign-in <ExternalLink size={13} />
              </a>
            ) : (
              <Button size="sm" variant="outline" disabled={relink.isPending} onClick={() => relink.mutate()}
                className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-chipply-relink">
                {relink.isPending && <Loader2 size={13} className="mr-1.5 animate-spin" />} Get a new takeover link
              </Button>
            )
          ) : <p className="text-xs text-slate-300">Started by another admin; only they can open it.</p>}
          {linkValid && <p className="text-[11px] text-slate-400">Link expires at {clock(takeover!.expiresAt)}. Don't share it — anyone with it can use this browser.</p>}
          <Button size="sm" variant="destructive" disabled={stop.isPending} onClick={() => stop.mutate()} data-testid="button-chipply-disconnect">
            {stop.isPending ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : <Power size={13} className="mr-1.5" />} Disconnect
          </Button>
        </div>
      ) : (
        <Button size="sm" disabled={start.isPending} onClick={() => start.mutate()}
          className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-chipply-signin-start">
          {start.isPending ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : <LogIn size={13} className="mr-1.5" />} Start Chipply sign-in
        </Button>
      )}
      {!s.active && s.lastEnded && <p className="text-[11px] text-slate-500">Last sign-in: {s.lastEnded.reason} ({when(s.lastEnded.at)}).</p>}

      <ul className="space-y-1 pt-1">
        {s.safeguards.map(g => (
          <li key={g} className="text-xs text-slate-300 flex gap-1.5"><ShieldCheck size={12} className="text-[#059669] mt-0.5 shrink-0" />{g}</li>
        ))}
      </ul>
    </div>
  );
}
