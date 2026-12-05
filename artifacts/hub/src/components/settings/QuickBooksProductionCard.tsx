import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";

/**
 * QuickBooks PRODUCTION connection — reviewable development implementation.
 * Disabled everywhere until separately reviewed and approved; the server refuses
 * every action while disabled. Kept fully separate from the sandbox card.
 */
type Gap = { id: string; label: string; state: "unknown"; note: string };
/** Shown when the card loads in the development workspace, where production can never enable. */
const IS_DEV = import.meta.env.DEV === true;
type Status = {
  enabled: boolean;
  disabledReasons: string[];
  environment: "production";
  redirectUri: string | null;
  connected: boolean;
  reauthorizationRequired: boolean;
  realm: string | null;
  connectedAt: string | null;
  renewedAt: string | null;
  refreshExpiresAt: string | null;
  readinessGaps: Gap[];
  writeCapability: false;
  intuitFailures: { at: string; step: string; httpStatus: number; intuitTid: string | null }[];
};
const STEP_LABEL: Record<string, string> = {
  discovery: "Reading Intuit's sign-in settings", token: "Connecting / renewing", revoke: "Revoking access",
  company_info: "Reading company info", accounts: "Reading accounts",
};
type Verify = {
  environment: "production";
  checkedAt: string;
  company: { name: string; legalName: string | null; country: string | null };
  accounts: { id: string; name: string; type: string | null; subType: string | null; classification: string | null; active: boolean | null }[];
  accountCount: number;
};

const STATUS_KEY = ["/api/auth/quickbooks/status"];
const base = `${import.meta.env.BASE_URL}api/auth/quickbooks`;
const callbackMessages: Record<string, string> = {
  connected: "QuickBooks production connected.",
  denied: "Authorization was cancelled in QuickBooks. Nothing was saved.",
  state_invalid: "That authorization request expired or did not come from this browser. Start again.",
  exchange_failed: "QuickBooks could not complete the authorization. Nothing was saved.",
  disabled: "The QuickBooks production connection is disabled.",
};
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" }) : "—";

export function QuickBooksProductionCard() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [verified, setVerified] = useState<Verify | null>(null);
  const status = useQuery({ queryKey: STATUS_KEY, queryFn: () => customFetch<Status>(`${base}/status`), refetchOnMount: "always" });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("quickbooks_production");
    if (!result) return;
    toast({ title: callbackMessages[result] ?? "QuickBooks authorization was not completed.", variant: result === "connected" ? "default" : "destructive" });
    params.delete("quickbooks_production");
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  }, [toast]);

  const refresh = () => cache.invalidateQueries({ queryKey: STATUS_KEY });
  const connect = useMutation({
    mutationFn: () => customFetch<{ authorizeUrl: string }>(`${base}/connect`, { method: "POST" }),
    onSuccess: ({ authorizeUrl }) => {
      // The address comes from Intuit's discovery document; accept only HTTPS on intuit.com.
      const u = new URL(authorizeUrl);
      if (u.protocol !== "https:" || u.port !== "" || !(u.hostname === "intuit.com" || u.hostname.endsWith(".intuit.com"))) {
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
      toast({ title: "QuickBooks production disconnected", description: r.revoked ? "Access was revoked at Intuit." : "Removed from the Hub. Revocation at Intuit was not confirmed." });
    },
    onError: (e: Error) => toast({ title: "Disconnect failed", description: e.message, variant: "destructive" }),
  });

  if (status.isLoading) return <p className="text-slate-400">Loading QuickBooks production status…</p>;
  if (status.isError || !status.data) {
    return <div role="alert" className="text-red-300">Could not load the QuickBooks production status. <button onClick={() => status.refetch()} className="underline">Retry</button></div>;
  }
  const s = status.data;
  const busy = connect.isPending || verify.isPending || disconnect.isPending;
  const btn = "rounded-lg px-4 py-2 font-medium text-white disabled:opacity-50";
  return <section className="max-w-2xl rounded-xl border border-slate-700 bg-slate-800/50 p-6 space-y-5" data-testid="quickbooks-production-card">
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-xl font-semibold text-white">QuickBooks production connection</h2>
        <span className="rounded bg-rose-500/20 px-2 py-0.5 text-xs font-semibold uppercase tracking-wide text-rose-200" data-testid="badge-qb-prod-environment">{s.enabled ? "Production · Read-only" : "Production · Off"}</span>
      </div>
      <p className="mt-2 text-sm text-slate-400">Connects Mint Hub to the company's live QuickBooks Online file. Verification reads only the company's identity and its list of accounts. This connection cannot write anything to QuickBooks.{IS_DEV && " In the development workspace it always stays off; use the published Hub."}</p>
    </div>

    {!s.enabled ? (
      <div className="rounded-lg border border-slate-600 bg-slate-900/60 p-4 text-sm text-slate-300" data-testid="text-qb-prod-disabled">
        <p className="font-medium text-slate-200">Disabled</p>
        <ul className="mt-2 list-disc pl-5 text-slate-400">{s.disabledReasons.map(r => <li key={r}>{r}</li>)}</ul>
      </div>
    ) : (
      <p className="text-sm text-slate-300" data-testid="text-qb-prod-status">
        {s.connected ? (s.reauthorizationRequired ? "Needs reconnection" : "Connected") : "Not connected"}
        {s.realm && <> · Company ID {s.realm}</>}
      </p>
    )}

    {s.connected && <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm text-slate-300">
      <dt className="text-slate-400">Connected</dt><dd>{when(s.connectedAt)}</dd>
      <dt className="text-slate-400">Last renewal</dt><dd>{when(s.renewedAt)}</dd>
      <dt className="text-slate-400">Authorization expires</dt><dd>{when(s.refreshExpiresAt)}</dd>
    </dl>}

    {verified && <div className="rounded-lg border border-emerald-700 bg-emerald-950/40 p-4 text-sm" data-testid="text-qb-prod-verified">
      <p className="text-emerald-200">Company: <span className="font-semibold">{verified.company.name}</span>{verified.company.legalName && <> ({verified.company.legalName})</>}</p>
      <p className="mt-1 text-emerald-300/80">{verified.accountCount} accounts · checked {when(verified.checkedAt)}</p>
      <ul className="mt-2 max-h-48 overflow-auto text-slate-300">{verified.accounts.map(a => <li key={a.id}>{a.name} <span className="text-slate-500">· {a.type ?? "—"}{a.active === false ? " · inactive" : ""}</span></li>)}</ul>
    </div>}

    <div className="flex flex-wrap gap-3">
      <button className={`${btn} bg-emerald-600`} disabled={!s.enabled || busy} onClick={() => connect.mutate()} data-testid="button-qb-prod-connect">
        {connect.isPending ? "Opening Intuit…" : s.connected ? "Reconnect QuickBooks" : "Connect QuickBooks"}
      </button>
      <button className={`${btn} bg-slate-600`} disabled={!s.enabled || !s.connected || s.reauthorizationRequired || busy} onClick={() => verify.mutate()} data-testid="button-qb-prod-verify">
        {verify.isPending ? "Checking…" : "Verify company and accounts"}
      </button>
      <button className={`${btn} bg-red-700`} disabled={!s.connected || busy} onClick={() => disconnect.mutate()} data-testid="button-qb-prod-disconnect">
        {disconnect.isPending ? "Disconnecting…" : "Disconnect"}
      </button>
    </div>

    <div className="rounded-lg border border-amber-700/50 bg-amber-950/20 p-4 text-sm" data-testid="list-qb-prod-gaps">
      <p className="font-medium text-amber-200">Still to confirm</p>
      <ul className="mt-2 space-y-1 text-slate-300">{s.readinessGaps.map(g => <li key={g.id}><span className="text-amber-300">Unknown</span> · {g.label}<span className="text-slate-500"> — {g.note}</span></li>)}</ul>
    </div>
    <div className="rounded-lg border border-slate-700 bg-slate-900/40 p-4 text-sm" data-testid="list-qb-prod-intuit-tids">
      <p className="font-medium text-slate-200">Recent Intuit errors</p>
      <p className="mt-1 text-xs text-slate-400">When an Intuit request fails, its Intuit transaction ID (intuit_tid) is kept here so you can give it to Intuit support. Only the last 10 are kept, and nothing else from the response is saved.</p>
      {(s.intuitFailures ?? []).length === 0
        ? <p className="mt-2 text-slate-500">None recorded.</p>
        : <ul className="mt-2 space-y-1 text-slate-300">{s.intuitFailures.map((e, i) => <li key={`${e.at}-${i}`}>
            {when(e.at)} · {STEP_LABEL[e.step] ?? e.step} · HTTP {e.httpStatus} · <span className="font-mono text-slate-100 select-all" data-testid={`text-intuit-tid-${i}`}>{e.intuitTid ?? "no ID returned"}</span>
          </li>)}</ul>}
    </div>

    <p className="text-sm text-slate-300" data-testid="text-qb-prod-support">
      Need help with the QuickBooks connection? Contact <a className="text-emerald-300 underline" href="mailto:it@mintprintworks.com">it@mintprintworks.com</a>.
      {" "}<a className="text-slate-400 underline" href={`${import.meta.env.BASE_URL}terms`} target="_blank" rel="noreferrer">License agreement</a>
      {" · "}<a className="text-slate-400 underline" href={`${import.meta.env.BASE_URL}privacy`} target="_blank" rel="noreferrer">Privacy policy</a>
    </p>
    <p className="text-xs text-slate-400">Admins only. Intuit redirect URI: <code className="break-all text-slate-300">{s.redirectUri ?? "not configured"}</code></p>
  </section>;
}
