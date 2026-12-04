import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";

/** Development-only QuickBooks SANDBOX connection (fundraiser-check groundwork). */
type Status = {
  enabled: boolean;
  disabledReasons: string[];
  environment: "sandbox";
  hubEnvironment: "development";
  redirectUri: string | null;
  connected: boolean;
  reauthorizationRequired: boolean;
  realm: string | null;
  connectedAt: string | null;
  renewedAt: string | null;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
};
type Verify = { companyName: string; environment: "sandbox"; hubEnvironment: "development"; checkedAt: string };

const STATUS_KEY = ["/api/auth/quickbooks-sandbox/status"];
const base = `${import.meta.env.BASE_URL}api/auth/quickbooks-sandbox`;
const callbackMessages: Record<string, string> = {
  connected: "QuickBooks sandbox connected.",
  denied: "Authorization was cancelled in QuickBooks. Nothing was saved.",
  state_invalid: "That authorization request expired or did not come from this browser. Start again.",
  exchange_failed: "QuickBooks could not complete the authorization. Nothing was saved.",
  disabled: "The QuickBooks sandbox connection is disabled.",
};
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" }) : "—";

export function QuickBooksSandboxCard() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [verified, setVerified] = useState<Verify | null>(null);
  const status = useQuery({ queryKey: STATUS_KEY, queryFn: () => customFetch<Status>(`${base}/status`), refetchOnMount: "always" });

  // Report the callback outcome once, then drop it from the address bar.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("quickbooks");
    if (!result) return;
    toast({ title: callbackMessages[result] ?? "QuickBooks authorization was not completed.",
      variant: result === "connected" ? "default" : "destructive" });
    params.delete("quickbooks");
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  }, [toast]);

  const refresh = () => cache.invalidateQueries({ queryKey: STATUS_KEY });
  const connect = useMutation({
    mutationFn: () => customFetch<{ authorizeUrl: string }>(`${base}/connect`, { method: "POST" }),
    onSuccess: ({ authorizeUrl }) => {
      // Only ever leave for Intuit's authorization host.
      if (new URL(authorizeUrl).origin !== "https://appcenter.intuit.com") {
        toast({ title: "Could not start authorization", description: "Unexpected authorization address", variant: "destructive" });
        return;
      }
      window.location.assign(authorizeUrl);
    },
    onError: (e: Error) => toast({ title: "Could not start authorization", description: e.message, variant: "destructive" }),
  });
  const verify = useMutation({
    mutationFn: () => customFetch<Verify>(`${base}/verify`, { method: "POST" }),
    onSuccess: (data) => { setVerified(data); refresh(); },
    onError: (e: Error) => { setVerified(null); refresh(); toast({ title: "Verification failed", description: e.message, variant: "destructive" }); },
  });
  const disconnect = useMutation({
    mutationFn: () => customFetch<{ removed: boolean; revoked: boolean }>(`${base}/disconnect`, { method: "POST" }),
    onSuccess: (r) => {
      setVerified(null); refresh();
      toast({ title: "QuickBooks sandbox disconnected",
        description: r.revoked ? "Access was revoked at Intuit." : "Removed from the Hub. Revocation at Intuit was not confirmed; remove the app from the sandbox company if needed." });
    },
    onError: (e: Error) => toast({ title: "Disconnect failed", description: e.message, variant: "destructive" }),
  });

  if (status.isLoading) return <p className="text-slate-400">Loading QuickBooks sandbox status…</p>;
  if (status.isError || !status.data) {
    return <div role="alert" className="text-red-300">Could not load the QuickBooks sandbox status. <button onClick={() => status.refetch()} className="underline">Retry</button></div>;
  }
  const s = status.data;
  const busy = connect.isPending || verify.isPending || disconnect.isPending;
  const btn = "rounded-lg px-4 py-2 font-medium text-white disabled:opacity-50";
  return <section className="max-w-2xl rounded-xl border border-slate-700 bg-slate-800/50 p-6 space-y-5" data-testid="quickbooks-sandbox-card">
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-xl font-semibold text-white">QuickBooks connection</h2>
        <span className="rounded bg-amber-500/20 px-2 py-0.5 text-xs font-semibold uppercase tracking-wide text-amber-200" data-testid="badge-qb-environment">Sandbox · Development only</span>
      </div>
      <p className="mt-2 text-sm text-slate-400">Groundwork for fundraiser checks. Connects only to an Intuit sandbox company. The Hub reads the company name to confirm the connection and writes nothing to QuickBooks.</p>
    </div>

    {!s.enabled ? (
      <div className="rounded-lg border border-slate-600 bg-slate-900/60 p-4 text-sm text-slate-300" data-testid="text-qb-disabled">
        <p className="font-medium text-slate-200">Disabled</p>
        <ul className="mt-2 list-disc pl-5 text-slate-400">{s.disabledReasons.map(r => <li key={r}>{r}</li>)}</ul>
      </div>
    ) : (
      <p className="text-sm text-slate-300" data-testid="text-qb-status">
        {s.connected ? (s.reauthorizationRequired ? "Needs reconnection" : "Connected") : "Not connected"}
        {s.realm && <> · Company ID {s.realm}</>}
      </p>
    )}

    {s.connected && <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm text-slate-300">
      <dt className="text-slate-400">Connected</dt><dd>{when(s.connectedAt)}</dd>
      <dt className="text-slate-400">Last renewal</dt><dd>{when(s.renewedAt)}</dd>
      <dt className="text-slate-400">Access token expires</dt><dd>{when(s.accessExpiresAt)}</dd>
      <dt className="text-slate-400">Authorization expires</dt><dd>{when(s.refreshExpiresAt)}</dd>
    </dl>}
    {s.reauthorizationRequired && <p className="text-sm text-amber-300">QuickBooks no longer accepts the saved authorization. Reconnect to continue.</p>}

    {verified && <div className="rounded-lg border border-emerald-700 bg-emerald-950/40 p-4 text-sm" data-testid="text-qb-verified">
      <p className="text-emerald-200">Sandbox company: <span className="font-semibold">{verified.companyName}</span></p>
      <p className="mt-1 text-emerald-300/80">QuickBooks environment: sandbox · Hub environment: development · checked {when(verified.checkedAt)}</p>
    </div>}

    <div className="flex flex-wrap gap-3">
      <button className={`${btn} bg-emerald-600`} disabled={!s.enabled || busy} onClick={() => connect.mutate()} data-testid="button-qb-connect">
        {connect.isPending ? "Opening Intuit…" : s.connected ? "Reconnect sandbox" : "Connect sandbox"}
      </button>
      <button className={`${btn} bg-slate-600`} disabled={!s.enabled || !s.connected || s.reauthorizationRequired || busy} onClick={() => verify.mutate()} data-testid="button-qb-verify">
        {verify.isPending ? "Checking…" : "Verify company name"}
      </button>
      <button className={`${btn} bg-red-700`} disabled={!s.connected || busy} onClick={() => disconnect.mutate()} data-testid="button-qb-disconnect">
        {disconnect.isPending ? "Disconnecting…" : "Disconnect"}
      </button>
    </div>
    <p className="text-xs text-slate-400">Only admins can use this section, and it isn't shown in the published Hub. Tokens are stored encrypted, are never displayed, and renew only when this page needs them. Intuit redirect URI for this preview: <code className="break-all text-slate-300">{s.redirectUri ?? "not configured"}</code></p>
  </section>;
}
