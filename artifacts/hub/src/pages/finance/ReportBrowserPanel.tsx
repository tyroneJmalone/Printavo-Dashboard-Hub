import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { CheckCircle2, Globe, Loader2, Lock, PlugZap, ShieldCheck, XCircle } from "lucide-react";

/**
 * Report-browser connection panel (Browserbase pilot). Development only, admin
 * only, separate from QuickBooks. The server never sends keys or browser links
 * here; this panel only shows sanitized results.
 */
type Smoke = {
  ok: boolean; at: string; durationMs: number; stoppedBeforeBrowser: boolean;
  steps: { name: string; ok: boolean; detail: string }[];
  plan: { confirmedFree: boolean; concurrency: number | null; browserMinutesUsed: number | null };
  browserProduct: string | null; sessionRef: string | null; released: boolean; finalStatus: string | null;
};
type Status = {
  keyConfigured: boolean; projectId: string;
  settings: Record<string, string | number>;
  lastSmoke: Smoke | null; nextSmokeAllowedAt: string | null;
  chipplySignIn: {
    state: "prepared_not_started"; startable: false; allowedDomains: string[]; domainsConfirmed: boolean;
    sessionMinutes: number; takeoverLinkMinutes: number; safeguards: string[]; needs: string[];
  };
};

const url = `${import.meta.env.BASE_URL}api/finance/report-browser`;
const KEY = ["/api/finance/report-browser"];
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" });

export function ReportBrowserPanel() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const status = useQuery({ queryKey: KEY, queryFn: () => customFetch<Status>(url), refetchOnMount: "always" });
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
            <span className="text-[11px] font-normal text-slate-500">Browserbase free plan · pilot</span>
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

          <div className="px-4 py-3 space-y-2 border-t md:border-t-0 border-slate-800" data-testid="report-browser-chipply-plan">
            <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold flex items-center gap-1.5">
              <Lock size={11} /> Chipply sign-in · prepared, not started
            </p>
            <ul className="space-y-1">
              {s.chipplySignIn.safeguards.map(g => (
                <li key={g} className="text-xs text-slate-300 flex gap-1.5"><ShieldCheck size={12} className="text-[#059669] mt-0.5 shrink-0" />{g}</li>
              ))}
            </ul>
            <p className="text-xs text-slate-400 pt-1">Still needed before it can start:</p>
            <ul className="list-disc pl-5 space-y-0.5">
              {s.chipplySignIn.needs.map(n => <li key={n} className="text-xs text-amber-300">{n}</li>)}
            </ul>
            <Button size="sm" disabled className="mt-1" data-testid="button-chipply-signin-disabled">Start Chipply sign-in (not enabled)</Button>
          </div>
        </div>
      )}
    </div>
  );
}
