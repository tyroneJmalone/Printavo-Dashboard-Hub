import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, CheckCircle2, ExternalLink, Eye, FileSearch, KeyRound, Loader2, LogIn, Power, ShieldCheck, Trash2, XCircle } from "lucide-react";

/**
 * Saved-session Chipply report test (development only, admin only, off by
 * default). Synthetic or Live (chosen when turning it on). The takeover link
 * lives only in this component's memory: never in storage, the URL bar or the
 * query cache. Live reads start with a read-only inspection the admin approves.
 */
type Stop = { code: string; message: string };
type Draft = {
  ref: string; storeId: string; salesId: string; storeName: string;
  source: { kind: string; host: string; mode: string; fetchedAt: string; fetchSessionRef: string; path: string | null; pathApprovedBy: string | null };
  report: { title: string; status: string; finalizedAt: string | null; fundraisingTotal: string; orgFees?: string; checkAmount?: string };
  payeeNotes: { text: string | null; untrusted: true; instructionLike: boolean };
  closeEmailAmountUsed: false; staffReviewRequired: true; paymentStaged: false;
};
type Outcome = { ok: true; at: string; draft: Draft } | { ok: false; at: string; salesId: string; stop: Stop; fetchSessionRef: string | null };
type Inspection = {
  reachedReport: boolean; steps: Array<{ page: string; note: string }>; pageTitle: string | null; headings: string[]; topLines: string[];
  salesIdLines: string[]; fundraisingLines: string[]; notesLines: string[]; reportLines?: string[]; nameOnlyLinksIgnored: number; offSiteLinksIgnored: number;
  search?: {
    label: string; typedSalesId: string | null; otherResultsIgnored: number;
    diagnostics?: {
      headingsFound: number; containerIsolated: boolean; foreignHeadingsInContainer: number; controlTextSeen: boolean;
      visibleEligible: number; labelMatched: number; categories: Record<string, { visible: number; hidden: number }>;
      labelSources: string[]; emptyConfirmed: boolean; focused: boolean;
    };
    resultRow?: ResultRow;
    landedRow?: ResultRow | null;
    selection?: { attempted: boolean; clicked: boolean; reason: string; destination: string | null; destinationVerified: boolean };
    storeOpen?: { labels: number; rowsWithId: number; otherIdsInRow: number; nameMatches: number; blocked: string | null; clicked: boolean; attempted: boolean; destination: string | null; destinationVerified: boolean; reason: string };
    storeMenu?: { links: Array<{ text: string; path: string | null; carriesThisId: boolean; carriesOtherId: boolean }>; textOnly: string[] };
    menuOpen?: { salesIdLabels: number; matches: number; blocked: string | null; clicked: boolean; attempted: boolean; destination: string | null; destinationVerified: boolean; reason: string };
  } | null;
  parsed: { salesIds: string[]; storeName: string | null; status: string | null; finalizedAt: string | null; fundraisingTotal: string | null; figures?: { orgFees: string | null; ccFees: string | null; lessFees: string | null; consistent: boolean | null }; notesFound: boolean } | null;
  salesReportSurvey?: { salesLinks: number; salesLinkPaths: string[]; exportMentions: number } | null;
  stop: Stop | null;
};
type ResultRow = {
  rowsWithId: number; hiddenRowsWithId: number; otherIdsInRow: number; otherRowsInList: number;
  rowKind: string | null; container: string | null; linkedToSearchControl: boolean; insideSearchCard: boolean; insideForeignCard: boolean;
  actionableCount: number; controlKinds: string[]; verdict: { candidate: boolean; reason: string };
};
type PilotStatus = {
  mode: "synthetic" | "live"; liveAvailable: boolean; liveBlockedReason: string | null;
  history: Outcome[];
  inspection: { at: string; by: string; salesId: string; fetchSessionRef: string | null; result: Inspection } | null;
  approval: { by: string; at: string; salesId: string; accountMarker: string | null; inspectionAt: string; usedSearch?: boolean } | null;
  inspectionRequired: boolean;
  searchStep?: { label: string; controlLabel?: string; allowed: boolean; at: string | null; description: string } | null;
  selectStep?: { allowed: boolean; at: string | null; requiresSearchStep: boolean; openReport?: boolean; openStore?: boolean; openMenu?: boolean; description: string } | null;
  pendingDeletes: Array<{ ref: string; since: string; lastTry: string }>;
  expiryNote: string;
  enabled: boolean; enabledBy: string | null; enabledAt: string | null;
  consent: { by: string; at: string; storeId: string; salesId: string; storeName: string; yours: boolean } | null;
  profile: { ref: string; createdAt: string; createdBy: string; signedInAt: string | null; expiresAt: string; signInSessions: number } | null;
  signIn: { sessionRef: string; startedAt: string; expiresAt: string; startedByYou: boolean } | null;
  lastResult: Outcome | null;
  events: Array<{ at: string; by: string; action: string }>;
  allowedDomains: string[];
  limits: { signInMinutes: number; fetchMinutes: number; takeoverLinkMinutes: number; unusedProfileMinutes: number; savedProfileHours: number };
  scenarios: Array<{ value: string; label: string }>;
  safeguards: string[];
  stores: Array<{ storeId: string; salesId: string; storeName: string }>;
};
type Takeover = { url: string | null; expiresAt: string; synthetic: boolean };

const url = `${import.meta.env.BASE_URL}api/finance/report-browser/chipply-report`;
const KEY = ["/api/finance/report-browser/chipply-report"];
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const errText = (e: unknown) => (e as { data?: { error?: string } })?.data?.error ?? "Request failed";
const post = <T,>(path: string, body?: unknown) => customFetch<T>(`${url}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });

function useCountdown(iso: string | null | undefined) {
  const [, tick] = useState(0);
  useEffect(() => { if (!iso) return; const t = setInterval(() => tick(x => x + 1), 1000); return () => clearInterval(t); }, [iso]);
  if (!iso) return null;
  const s = Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/40 px-3 py-2.5 space-y-2">
      <p className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
        {done ? <CheckCircle2 size={13} className="text-[#34d399]" /> : <span className="w-[13px] h-[13px] rounded-full border border-slate-600 text-[9px] leading-[11px] text-center text-slate-400">{n}</span>}
        {title}
      </p>
      {children}
    </div>
  );
}

export function ChipplyReportPilot() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const q = useQuery({ queryKey: KEY, queryFn: () => customFetch<PilotStatus>(url), refetchOnMount: "always",
    refetchInterval: (x) => (x.state.data?.signIn || x.state.data?.profile ? 30_000 : false) });
  const [takeover, setTakeover] = useState<Takeover | null>(null);
  const [storeId, setStoreId] = useState("");
  const [consentSalesId, setConsentSalesId] = useState("");
  const [ack, setAck] = useState(false);
  const [fetchSalesId, setFetchSalesId] = useState("");
  const [scenario, setScenario] = useState("finalized");
  const [mode, setMode] = useState<"synthetic" | "live">("synthetic");
  const [marker, setMarker] = useState("");
  const [approveAck, setApproveAck] = useState(false);
  const [searchAck, setSearchAck] = useState(false);
  const [selectAck, setSelectAck] = useState(false);
  const [selectOpen, setSelectOpen] = useState(false);
  const [selectStore, setSelectStore] = useState(false);
  const [selectMenu, setSelectMenu] = useState(false);
  const refresh = () => cache.invalidateQueries({ queryKey: KEY });
  const onError = (e: unknown) => { toast({ title: "Not completed", description: errText(e), variant: "destructive" }); refresh(); };
  const m = <T,>(fn: () => Promise<T>, after?: (r: T) => void) => ({ mutationFn: fn, onSuccess: (r: T) => { after?.(r); refresh(); }, onError });

  const enable = useMutation(m(() => post("/enable", { enabled: !q.data?.enabled, mode })));
  const consent = useMutation(m(() => post("/consent", { storeId, salesId: consentSalesId, acknowledged: ack }), () => { setAck(false); }));
  const profile = useMutation(m(() => post("/profile")));
  const start = useMutation(m(() => post<{ takeover: Takeover }>("/signin/start"), (r) => setTakeover(r.takeover)));
  const relink = useMutation(m(() => post<{ takeover: Takeover }>("/signin/link"), (r) => setTakeover(r.takeover)));
  const finish = useMutation(m(() => post("/signin/finish"), () => setTakeover(null)));
  const fetchIt = useMutation(m(() => post<Outcome>("/fetch", { salesId: fetchSalesId, scenario })));
  const inspect = useMutation(m(() => post("/fetch", { salesId: fetchSalesId, mode: "inspect" })));
  const allowSearch = useMutation(m(() => post("/search/allow", { acknowledged: searchAck }), () => setSearchAck(false)));
  const allowSelect = useMutation(m(() => post("/select/allow", { acknowledged: selectAck, openReport: selectOpen, openStore: selectOpen && selectStore, openMenu: selectOpen && selectStore && selectMenu }), () => { setSelectAck(false); setSelectOpen(false); setSelectStore(false); setSelectMenu(false); }));
  const approve = useMutation(m(() => post("/inspection/approve", { accountMarker: marker, confirmed: approveAck }), () => setApproveAck(false)));
  const disconnect = useMutation(m(() => post("/disconnect"), () => { setTakeover(null); toast({ title: "Disconnected", description: "Any open session was closed and the saved profile deleted." }); }));

  const s = q.data;
  const signInLeft = useCountdown(s?.signIn?.expiresAt);
  const linkLeft = useCountdown(takeover?.expiresAt);
  const profileLeft = useCountdown(s?.profile?.expiresAt);
  const busy = [enable, consent, profile, start, relink, finish, fetchIt, inspect, approve, allowSearch, allowSelect, disconnect].some(x => x.isPending);

  if (q.isLoading) return <div className="px-4 py-6 text-sm text-slate-400 flex items-center"><Loader2 size={14} className="animate-spin mr-2" /> Loading saved-session test…</div>;
  if (q.isError || !s) return <p className="px-4 py-6 text-sm text-red-300">Could not load the saved-session test.</p>;

  const mine = !!s.consent?.yours;
  const sel = s.stores.find(x => x.storeId === storeId);
  const linkValid = !!takeover && !!s.signIn?.startedByYou && new Date(takeover.expiresAt).getTime() > Date.now();
  const input = "bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-sm text-white";

  return (
    <div className="border-t border-slate-800 px-4 py-3 space-y-3" data-testid="panel-chipply-report-pilot">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <p className="text-sm font-semibold text-white flex items-center gap-2">
            <FileSearch size={14} className="text-[#059669]" /> Saved-session report test
            <span className={`text-[10px] uppercase tracking-wide font-semibold rounded px-1.5 py-0.5 ${s.enabled && s.mode === "live" ? "bg-red-500/15 text-red-300" : "bg-amber-500/15 text-amber-300"}`}>{s.enabled && s.mode === "live" ? "Live · dev" : "Synthetic"}</span>
            <span className={`text-[10px] uppercase tracking-wide font-semibold rounded px-1.5 py-0.5 ${s.enabled ? "bg-[#059669]/20 text-[#34d399]" : "bg-slate-800 text-slate-400"}`}>{s.enabled ? "On" : "Off"}</span>
          </p>
          <p className="text-xs text-slate-400 mt-0.5 max-w-2xl">
            Two separate short sessions: you sign in to Chipply once and close; later a new headless session reads one confirmed Sales ID's finalized Fundraising Report and payee notes.
            {s.liveBlockedReason ? ` ${s.liveBlockedReason}.` : ""}
          </p>
          {s.pendingDeletes.length > 0 && (
            <p className="text-xs text-red-300 mt-1 flex items-center gap-1" data-testid="text-pilot-pending-delete">
              <AlertTriangle size={12} /> {s.pendingDeletes.length} saved profile deletion{s.pendingDeletes.length > 1 ? "s" : ""} not yet confirmed by Browserbase (…{s.pendingDeletes.map(p => p.ref).join(", …")}). The Hub retries each time this page loads.
            </p>
          )}
        </div>
        <div className="flex gap-2">
          {(s.profile || s.consent || s.signIn) && (
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => disconnect.mutate()} data-testid="button-pilot-disconnect">
              <Trash2 size={13} className="mr-1.5" /> Disconnect &amp; delete profile
            </Button>
          )}
          {!s.enabled && (
            <select value={mode} onChange={e => setMode(e.target.value as "synthetic" | "live")} className="bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-xs text-white" data-testid="select-pilot-mode">
              <option value="synthetic">Synthetic (no network)</option>
              <option value="live" disabled={!s.liveAvailable}>Live Chipply (development)</option>
            </select>
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => enable.mutate()}
            className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-pilot-enable">
            <Power size={13} className="mr-1.5" /> {s.enabled ? "Turn off" : "Turn on"}
          </Button>
        </div>
      </div>

      {s.enabled && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <Step n={1} title="Consent for one store" done={!!s.consent}>
            {s.consent ? (
              <p className="text-xs text-slate-300">
                {s.consent.storeName} · Sales ID <span className="font-mono">{s.consent.salesId}</span> · by {s.consent.yours ? "you" : s.consent.by} {when(s.consent.at)}
                {!s.consent.yours && <span className="block text-amber-300 mt-1">Only the admin who gave consent can continue.</span>}
              </p>
            ) : (
              <div className="space-y-2">
                <select value={storeId} onChange={e => setStoreId(e.target.value)} className={`${input} w-full`} data-testid="select-pilot-store">
                  <option value="">Select one store…</option>
                  {s.stores.map(o => <option key={o.storeId} value={o.storeId}>{o.storeName}</option>)}
                </select>
                <input value={consentSalesId} onChange={e => setConsentSalesId(e.target.value)} placeholder="Type the Sales ID to confirm"
                  inputMode="numeric" className={`${input} w-full font-mono`} data-testid="input-pilot-consent-sales-id" />
                {sel && <p className="text-[11px] text-slate-500">Staff-confirmed Sales ID for this store: <span className="font-mono">{sel.salesId}</span></p>}
                <label className="flex gap-2 text-xs text-slate-300">
                  <input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} className="mt-0.5" data-testid="checkbox-pilot-consent" />
                  I am authorized to sign in to Mint's Chipply account myself, and I consent to the Hub saving that browser state in a dedicated profile used only to read this one store's Fundraising Report.
                </label>
                <Button size="sm" disabled={busy || !storeId || !consentSalesId || !ack} onClick={() => consent.mutate()}
                  className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-pilot-consent">Record consent</Button>
              </div>
            )}
          </Step>

          <Step n={2} title="Dedicated saved profile" done={!!s.profile}>
            {s.profile ? (
              <p className="text-xs text-slate-300">
                Profile …{s.profile.ref} · {s.profile.signedInAt ? `signed in ${when(s.profile.signedInAt)}` : "not signed in yet"}
                <span className="block text-slate-400">Deleted automatically in {profileLeft} ({when(s.profile.expiresAt)}) or on Disconnect.</span>
              </p>
            ) : (
              <>
                <p className="text-xs text-slate-400">Creates a new profile for this test only. No existing profile is reused or migrated. Unused profiles are deleted after {s.limits.unusedProfileMinutes} minutes.</p>
                <Button size="sm" disabled={busy || !mine} onClick={() => profile.mutate()} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-pilot-profile">
                  <KeyRound size={13} className="mr-1.5" /> Create profile
                </Button>
              </>
            )}
          </Step>

          <Step n={3} title={`Session 1 · Sign in (${s.limits.signInMinutes} min max)`} done={!!s.profile?.signedInAt && !s.signIn}>
            {s.signIn ? (
              <div className="space-y-2" data-testid="pilot-signin-open">
                <p className="text-xs text-[#34d399] font-semibold">Open · closes in {signInLeft}</p>
                {s.signIn.startedByYou ? (
                  linkValid ? (
                    takeover!.url ? (
                      <a href={takeover!.url} target="_blank" rel="noreferrer noopener" referrerPolicy="no-referrer"
                        className="inline-flex items-center gap-1.5 text-sm font-semibold text-white bg-[#059669] hover:bg-[#047857] rounded-md px-3 py-1.5" data-testid="link-pilot-takeover">
                        Open Chipply sign-in <ExternalLink size={13} />
                      </a>
                    ) : <p className="text-xs text-amber-300" data-testid="text-pilot-synthetic-takeover">Synthetic run — no real browser. In a live run, your private sign-in link would appear here for {s.limits.takeoverLinkMinutes} minutes.</p>
                  ) : (
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => relink.mutate()} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white">Get a new link</Button>
                  )
                ) : <p className="text-xs text-slate-300">Started by another admin.</p>}
                {linkValid && <p className="text-[11px] text-slate-400">Link expires in {linkLeft}. Sign in yourself; stop at any MFA or CAPTCHA you can't complete normally.</p>}
                {s.signIn.startedByYou && (
                  <Button size="sm" disabled={busy} onClick={() => finish.mutate()} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-pilot-finish">
                    I've signed in — close and save
                  </Button>
                )}
              </div>
            ) : (
              <>
                <p className="text-xs text-slate-400">Opens manage.chipply.com for you to sign in directly. The Hub never sees your password and does not type or click.</p>
                <Button size="sm" disabled={busy || !mine || !s.profile} onClick={() => start.mutate()} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-pilot-signin">
                  <LogIn size={13} className="mr-1.5" /> {s.profile?.signedInAt ? "Sign in again" : "Start sign-in"}
                </Button>
              </>
            )}
          </Step>

          <Step n={4} title={`Session 2 · Headless read (${s.limits.fetchMinutes} min max)`} done={!!s.lastResult?.ok}>
            <p className="text-xs text-slate-400">A new session with no live view reads only the Fundraising Report and payee notes for the consented Sales ID.
              {s.mode === "live" && " It starts at Chipply's front page and follows only links the site shows for this exact Sales ID (store → Reports → Fundraising). If that page has no such link, it uses the one search step you allow below. It never clicks buttons, submits forms or changes settings."}</p>
            {s.mode === "live" && s.searchStep && (
              <div className="rounded-md border border-slate-700 bg-slate-950/50 px-3 py-2 space-y-1.5" data-testid="pilot-search-step">
                <p className="text-xs font-semibold text-white">One store-search step · “{s.searchStep.label}”</p>
                <p className="text-[11px] text-slate-400">{s.searchStep.description}</p>
                {s.searchStep.allowed ? (
                  <p className="text-[11px] text-[#34d399] flex items-center gap-1" data-testid="text-pilot-search-allowed"><CheckCircle2 size={12} /> Allowed {when(s.searchStep.at!)} for Sales ID <span className="font-mono">{s.consent?.salesId}</span> only</p>
                ) : mine ? (
                  <>
                    <label className="flex gap-2 text-xs text-slate-300">
                      <input type="checkbox" checked={searchAck} onChange={e => setSearchAck(e.target.checked)} className="mt-0.5" data-testid="checkbox-pilot-search-step" />
                      Allow the inspection and approved read to type only <span className="font-mono">{s.consent?.salesId}</span> into Chipply's “{s.searchStep.label}” field and open only a single result carrying that exact Sales ID.
                    </label>
                    <Button size="sm" disabled={busy || !searchAck} onClick={() => allowSearch.mutate()} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-pilot-allow-search">Allow this search step</Button>
                    <p className="text-[11px] text-amber-300">Required before the next inspection.</p>
                  </>
                ) : <p className="text-[11px] text-amber-300">Only the consenting admin can allow it.</p>}
              </div>
            )}
            {s.mode === "live" && s.selectStep && (
              <div className="rounded-md border border-slate-700 bg-slate-950/50 px-3 py-2 space-y-1.5" data-testid="pilot-select-step">
                <p className="text-xs font-semibold text-white">One result-selection step · next inspection only</p>
                <p className="text-[11px] text-slate-400">{s.selectStep.description}</p>
                {s.selectStep.allowed ? (
                  <p className="text-[11px] text-[#34d399] flex items-center gap-1" data-testid="text-pilot-select-allowed"><CheckCircle2 size={12} /> Allowed {when(s.selectStep.at!)} for Sales ID <span className="font-mono">{s.consent?.salesId}</span>{s.selectStep.openReport ? `, then opens its Fundraising page${s.selectStep.openStore ? ` (clicking the store's name on the Online Stores list${s.selectStep.openMenu ? " and the store page's Fundraising menu item" : ""} if needed)` : ""}` : ", then stops for review"}; used up by the next inspection</p>
                ) : s.selectStep.requiresSearchStep ? (
                  <p className="text-[11px] text-slate-500">Allow the store-search step first.</p>
                ) : mine ? (
                  <>
                    <label className="flex gap-2 text-xs text-slate-300">
                      <input type="checkbox" checked={selectAck} onChange={e => setSelectAck(e.target.checked)} className="mt-0.5" data-testid="checkbox-pilot-select-step" />
                      Allow the next inspection to select the single verified search option for <span className="font-mono">{s.consent?.salesId}</span> once and check the page it opens.
                    </label>
                    <label className="flex gap-2 text-xs text-slate-300">
                      <input type="checkbox" checked={selectOpen} onChange={e => setSelectOpen(e.target.checked)} className="mt-0.5" data-testid="checkbox-pilot-select-open-report" />
                      Also open the report: from that page, follow only links carrying this exact Sales ID to its Fundraising page and read it (no more clicks, nothing downloaded or staged). Leave unticked to stop for review first.
                    </label>
                    <label className={`flex gap-2 text-xs ${selectOpen ? "text-slate-300" : "text-slate-500"}`}>
                      <input type="checkbox" disabled={!selectOpen} checked={selectOpen && selectStore} onChange={e => setSelectStore(e.target.checked)} className="mt-0.5" data-testid="checkbox-pilot-select-open-store" />
                      Also open the store: if the selection lands on Chipply's Online Stores list showing only this store, click the store's name in its one row once (never Preview, Production or Copy). The page it opens must be labeled with Sales ID <span className="font-mono">{s.consent?.salesId}</span>.
                    </label>
                    <label className={`flex gap-2 text-xs ${selectOpen && selectStore ? "text-slate-300" : "text-slate-500"}`}>
                      <input type="checkbox" disabled={!selectOpen || !selectStore} checked={selectOpen && selectStore && selectMenu} onChange={e => setSelectMenu(e.target.checked)} className="mt-0.5" data-testid="checkbox-pilot-select-open-menu" />
                      Also click the Fundraising menu: on that store page, click its one menu item named exactly "Fundraising" once. Only Chipply's Fundraising page for Sales ID <span className="font-mono">{s.consent?.salesId}</span> is accepted and read; nothing else is clicked.
                    </label>
                    <Button size="sm" disabled={busy || !selectAck} onClick={() => allowSelect.mutate()} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-pilot-allow-select">Allow this selection once</Button>
                  </>
                ) : <p className="text-[11px] text-amber-300">Only the consenting admin can allow it.</p>}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <input value={fetchSalesId} onChange={e => setFetchSalesId(e.target.value)} placeholder="Type Sales ID again" inputMode="numeric"
                className={`${input} w-40 font-mono`} data-testid="input-pilot-fetch-sales-id" />
              {s.mode === "synthetic" && (
                <select value={scenario} onChange={e => setScenario(e.target.value)} className={`${input} flex-1 min-w-[12rem]`} data-testid="select-pilot-scenario">
                  {s.scenarios.map(o => <option key={o.value} value={o.value}>Synthetic: {o.label}</option>)}
                </select>
              )}
              {s.mode === "live" && (
                <Button size="sm" variant="outline" disabled={busy || !mine || !s.profile?.signedInAt || !!s.signIn || !fetchSalesId || !s.searchStep?.allowed} onClick={() => inspect.mutate()}
                  className="border-slate-700 text-slate-200 hover:bg-slate-800 hover:text-white" data-testid="button-pilot-inspect">
                  {inspect.isPending ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : <Eye size={13} className="mr-1.5" />} Run read-only inspection
                </Button>
              )}
              <Button size="sm" disabled={busy || !mine || !s.profile?.signedInAt || !!s.signIn || !fetchSalesId || s.inspectionRequired} onClick={() => fetchIt.mutate()}
                className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-pilot-fetch">
                {fetchIt.isPending ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : <FileSearch size={13} className="mr-1.5" />} Read report
              </Button>
            </div>
            {s.mode === "live" && s.inspectionRequired && <p className="text-[11px] text-amber-300">Read report unlocks after you review and approve an inspection for this Sales ID.</p>}
            {s.mode === "live" && s.inspection && (
              <InspectionView ins={s.inspection} approval={s.approval} mine={mine} busy={busy}
                marker={marker} setMarker={setMarker} ack={approveAck} setAck={setApproveAck} onApprove={() => approve.mutate()} />
            )}
            {s.lastResult && <Result o={s.lastResult} />}
            {s.history.length > 1 && (
              <ul className="space-y-0.5" data-testid="list-pilot-history">
                {s.history.slice(1).map((h, i) => <li key={i} className="text-[11px] text-slate-500">{when(h.at)} · {h.ok ? `draft ${h.draft.ref}` : `stopped: ${h.stop.code.replace(/_/g, " ")}`}</li>)}
              </ul>
            )}
          </Step>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <ul className="space-y-1">
          {s.safeguards.map(g => <li key={g} className="text-xs text-slate-300 flex gap-1.5"><ShieldCheck size={12} className="text-[#059669] mt-0.5 shrink-0" />{g}</li>)}
        </ul>
        <div className="space-y-2">
          <p className="text-[11px] text-slate-400" data-testid="text-pilot-expiry-note">{s.expiryNote}</p>
          {s.events.length > 0 && (
            <ul className="space-y-0.5" data-testid="list-pilot-events">
              {s.events.slice(0, 8).map((e, i) => <li key={i} className="text-[11px] text-slate-500">{when(e.at)} · {e.by} · {e.action}</li>)}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

function Result({ o }: { o: Outcome }) {
  if (!o.ok) {
    return (
      <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2" data-testid="pilot-result-stopped">
        <p className="text-sm font-semibold text-red-300 flex items-center gap-1.5"><XCircle size={14} /> Stopped · {o.stop.code.replace(/_/g, " ")}</p>
        <p className="text-xs text-slate-300">{o.stop.message}</p>
        <p className="text-[11px] text-slate-500 mt-1">Sales ID {o.salesId}{o.fetchSessionRef ? ` · session …${o.fetchSessionRef}` : ""} · {when(o.at)}</p>
      </div>
    );
  }
  const d = o.draft;
  return (
    <div className="rounded-md border border-[#059669]/30 bg-[#059669]/10 px-3 py-2 space-y-1" data-testid="pilot-result-draft">
      <p className="text-sm font-semibold text-[#34d399] flex items-center gap-1.5"><CheckCircle2 size={14} /> Draft reference {d.ref}</p>
      <p className="text-xs text-slate-300">{d.storeName} · Sales ID <span className="font-mono">{d.salesId}</span> · {d.report.title}, {d.report.status === "finalized" ? "Complete" : d.report.status}</p>
      {d.report.checkAmount
        ? <p className="text-xs text-slate-300" data-testid="text-pilot-check-amount">Check amount: <span className="font-semibold text-white">${d.report.checkAmount}</span> <span className="text-slate-500">= fundraising ${d.report.fundraisingTotal} − organization fees ${d.report.orgFees} (Chipply and card fees are never deducted; close-email amount not used)</span></p>
        : <p className="text-xs text-slate-300">Fundraising total on report: <span className="font-semibold text-white">${d.report.fundraisingTotal}</span> <span className="text-slate-500">(read before the organization-fee rule; read again for a check amount)</span></p>}
      <div className="text-xs">
        <p className="text-slate-400">Payee notes (untrusted text — shown, never followed):</p>
        <p className="text-slate-200 bg-slate-950/60 rounded px-2 py-1 mt-0.5 whitespace-pre-wrap break-words">{d.payeeNotes.text ?? "None"}</p>
        {d.payeeNotes.instructionLike && <p className="text-amber-300 flex items-center gap-1 mt-1"><AlertTriangle size={12} /> Notes contain instruction-like text. Staff must verify the payee independently.</p>}
      </div>
      {d.source.path && <p className="text-[11px] text-slate-500">Page: <span className="font-mono">{d.source.path}</span>{d.source.pathApprovedBy ? ` · path approved by ${d.source.pathApprovedBy}` : ""}</p>}
      <p className="text-[11px] text-slate-500">Source: {d.source.host} ({d.source.mode}) · session …{d.source.fetchSessionRef} · {when(d.source.fetchedAt)} · staff review required · no payment, vendor or check staged</p>
    </div>
  );
}

function Lines({ label, lines }: { label: string; lines: string[] }) {
  if (!lines.length) return null;
  return (
    <div>
      <p className="text-[11px] text-slate-500">{label}</p>
      <ul className="text-xs text-slate-200 bg-slate-950/60 rounded px-2 py-1 space-y-0.5 max-h-40 overflow-auto">{lines.map((l, i) => <li key={i} className="break-words">{l}</li>)}</ul>
    </div>
  );
}

type Diag = NonNullable<NonNullable<PilotStatus["inspection"]>["result"]["search"]>["diagnostics"];
function SearchDiagnosticsView({ d }: { d: NonNullable<Diag> }) {
  const yes = (b: boolean) => (b ? "yes" : "no");
  const cats = Object.entries(d.categories).map(([k, v]) => `${k.replace(/-/g, " ")} ${v.visible} visible${v.hidden ? ` / ${v.hidden} hidden` : ""}`);
  return (
    <div className="rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-[11px] text-slate-300 space-y-0.5" data-testid="pilot-search-diagnostics">
      <p className="font-semibold text-amber-300">Store search not typed (structure only)</p>
      <p>Heading found: {d.headingsFound} · card isolated from neighbours: {yes(d.containerIsolated)}{d.foreignHeadingsInContainer ? ` (${d.foreignHeadingsInContainer} other card heading(s) inside)` : ""} · field text visible: {yes(d.controlTextSeen)}</p>
      <p>Visible typeable fields: {d.visibleEligible} · matching the field label: {d.labelMatched}{d.labelSources.length ? ` (via ${d.labelSources.join(", ")})` : ""} · empty confirmed: {yes(d.emptyConfirmed)} · focused: {yes(d.focused)}</p>
      <p>Controls in the card: {cats.length ? cats.join(" · ") : "none"}</p>
    </div>
  );
}

function ResultRowView({ d }: { d: ResultRow }) {
  const yes = (b: boolean) => (b ? "yes" : "no");
  const words = (x: string | null) => (x ? x.replace(/-/g, " ") : "unknown");
  return (
    <div className="rounded border border-sky-500/30 bg-sky-500/5 px-2 py-1.5 text-[11px] text-slate-300 space-y-0.5" data-testid="pilot-result-row">
      <p className="font-semibold text-sky-300">Search result row · checked without clicking (structure only)</p>
      <p>Visible rows with this exact Sales ID: {d.rowsWithId}{d.hiddenRowsWithId ? ` (+${d.hiddenRowsWithId} hidden)` : ""} · other numbers in that row: {d.otherIdsInRow} · other results in the list: {d.otherRowsInList}</p>
      <p>Row type: {words(d.rowKind)} · list type: {words(d.container)} · tied to the store search: {yes(d.linkedToSearchControl || d.insideSearchCard)} · inside Find An Order / Edit Your Account: {yes(d.insideForeignCard)}</p>
      <p>Actionable controls on the row: {d.actionableCount}{d.controlKinds.length ? ` (${d.controlKinds.map(words).join(", ")})` : ""}</p>
      <p className={d.verdict.candidate ? "text-[#34d399]" : "text-amber-300"} data-testid="text-pilot-result-verdict">
        {d.verdict.candidate ? "Uniquely actionable" : "Not uniquely actionable"} — {d.verdict.reason} Nothing was clicked; opening this row would be a new step that needs separate approval.
      </p>
    </div>
  );
}

function InspectionView(p: {
  ins: NonNullable<PilotStatus["inspection"]>; approval: PilotStatus["approval"]; mine: boolean; busy: boolean;
  marker: string; setMarker: (v: string) => void; ack: boolean; setAck: (v: boolean) => void; onApprove: () => void;
}) {
  const r = p.ins.result;
  const approvable = r.reachedReport && !r.stop && r.parsed?.salesIds.length === 1 && r.parsed.salesIds[0] === p.ins.salesId;
  return (
    <div className="rounded-md border border-slate-700 bg-slate-900/60 px-3 py-2 space-y-2" data-testid="pilot-inspection">
      <p className="text-sm font-semibold text-white flex items-center gap-1.5"><Eye size={14} /> Read-only inspection · {when(p.ins.at)}{p.ins.fetchSessionRef ? ` · session …${p.ins.fetchSessionRef}` : ""}</p>
      <ol className="text-[11px] text-slate-400 list-decimal pl-4 space-y-0.5">
        {r.steps.map((s, i) => <li key={i}><span className="font-mono text-slate-300">{s.page}</span> — {s.note}</li>)}
      </ol>
      {r.search?.typedSalesId && <p className="text-[11px] text-slate-400" data-testid="text-pilot-search-used">Used the search step: typed <span className="font-mono">{r.search.typedSalesId}</span> under “{r.search.label}”; {r.search.otherResultsIgnored} result(s) for other Sales IDs ignored. Approving lets later reads repeat this same step.</p>}
      {r.search && !r.search.typedSalesId && r.search.diagnostics && <SearchDiagnosticsView d={r.search.diagnostics} />}
      {r.search?.resultRow && <ResultRowView d={r.search.resultRow} />}
      {r.search?.landedRow && (
        <div data-testid="pilot-landed-row">
          <p className="text-[11px] text-slate-400">On the page the selection opened, no link carried this Sales ID. This store's row there (checked without clicking):</p>
          <ResultRowView d={{ ...r.search.landedRow, verdict: { candidate: false, reason: "Opening this row would need a separately approved step." } }} />
        </div>
      )}
      {r.search?.storeOpen && (
        <p className={`text-[11px] ${r.search.storeOpen.destinationVerified ? "text-[#34d399]" : "text-amber-300"}`} data-testid="text-pilot-store-open">
          Store-open step: {r.search.storeOpen.clicked
            ? (r.search.storeOpen.destinationVerified ? `clicked the store's name once; the store page (${r.search.storeOpen.destination}) is labeled with this Sales ID.` : `clicked the store's name once; page not accepted — ${r.search.storeOpen.reason}`)
            : `not clicked (${(r.search.storeOpen.blocked ?? r.search.storeOpen.reason).replace(/-/g, " ")}; labels ${r.search.storeOpen.labels}, rows ${r.search.storeOpen.rowsWithId}, name matches ${r.search.storeOpen.nameMatches}).`}
        </p>
      )}
      {r.search?.menuOpen && (
        <p className={`text-[11px] ${r.search.menuOpen.destinationVerified ? "text-[#34d399]" : "text-amber-300"}`} data-testid="text-pilot-menu-open">
          Fundraising-menu step: {r.search.menuOpen.clicked
            ? (r.search.menuOpen.destinationVerified ? `clicked "Fundraising" once; the Fundraising page (${r.search.menuOpen.destination}) opened.` : `clicked "Fundraising" once; page not accepted — ${r.search.menuOpen.reason}`)
            : `not clicked (${(r.search.menuOpen.blocked ?? r.search.menuOpen.reason).replace(/-/g, " ")}; Sales ID labels ${r.search.menuOpen.salesIdLabels}, "Fundraising" items ${r.search.menuOpen.matches}).`}
        </p>
      )}
      {r.search?.storeMenu && (
        <div className="text-[11px] text-slate-400" data-testid="pilot-store-menu">
          <p>Store page Reports menu (read only, nothing clicked):</p>
          <ul className="list-disc pl-4">
            {r.search.storeMenu.links.map((l, i) => <li key={i}>{l.text} — link {l.path ? <span className="font-mono">{l.path}</span> : "off site"}{l.carriesThisId ? " · carries this Sales ID" : l.carriesOtherId ? " · carries ANOTHER Sales ID" : " · no Sales ID in address"}</li>)}
            {r.search.storeMenu.textOnly.map((t, i) => <li key={`t${i}`}>{t} — shown as text, not a link</li>)}
            {!r.search.storeMenu.links.length && !r.search.storeMenu.textOnly.length && <li>No report menu entries found.</li>}
          </ul>
        </div>
      )}
      {r.search?.selection && (
        <p className={`text-[11px] ${r.search.selection.destinationVerified ? "text-[#34d399]" : "text-amber-300"}`} data-testid="text-pilot-selection">
          Selection step: {!r.search.selection.attempted ? `not attempted (${r.search.selection.reason})`
            : !r.search.selection.clicked ? `re-check failed right before selecting; nothing clicked (${r.search.selection.reason})`
            : r.search.selection.destinationVerified ? (r.reachedReport
              ? `selected once; the page it opened (${r.search.selection.destination}) shows this Sales ID, and site links led on to its Fundraising page. Approving lets later reads repeat this search and selection.`
              : `selected once; the page it opened (${r.search.selection.destination}) shows this Sales ID. Review it before the report is opened.`)
            : `selected once; destination not accepted${r.search.selection.destination ? ` (${r.search.selection.destination})` : ""} — ${r.search.selection.reason}`}
        </p>
      )}
      {r.salesReportSurvey && (
        <p className="text-[11px] text-slate-400" data-testid="text-pilot-sales-survey">
          Sales Report look-ahead (nothing clicked or downloaded): {r.salesReportSurvey.salesLinks} Sales link(s) carrying this Sales ID
          {r.salesReportSurvey.salesLinkPaths.length ? ` (${r.salesReportSurvey.salesLinkPaths.join(", ")})` : ""}; {r.salesReportSurvey.exportMentions} Export/Download/CSV mention(s) on the pages read.
        </p>
      )}
      <p className="text-[11px] text-slate-500">Ignored: {r.nameOnlyLinksIgnored} link(s) matching only the store name, {r.offSiteLinksIgnored} link(s) outside manage.chipply.com.</p>
      {r.stop && <p className="text-xs text-red-300 flex items-center gap-1"><XCircle size={12} /> Stopped · {r.stop.code.replace(/_/g, " ")} — {r.stop.message}</p>}
      {r.parsed && (
        <p className="text-xs text-slate-300">
          Read from page: Sales ID {r.parsed.salesIds.join(", ") || "none"} · store {r.parsed.storeName ?? "not found"} · status {r.parsed.status ?? "unknown"}{r.parsed.finalizedAt ? ` ${r.parsed.finalizedAt}` : ""} · fundraising {r.parsed.fundraisingTotal ? `$${r.parsed.fundraisingTotal}` : "not read"} · PROFIT CHECK notes {r.parsed.notesFound ? "found" : "not found"}
          {r.parsed.figures && (r.parsed.figures.ccFees || r.parsed.figures.lessFees) && <span data-testid="text-pilot-fees"> · organization fees {r.parsed.figures.orgFees ? `$${r.parsed.figures.orgFees}` : "not read"} · card fees {r.parsed.figures.ccFees ? `$${r.parsed.figures.ccFees}` : "not read"} · less fees {r.parsed.figures.lessFees ? `$${r.parsed.figures.lessFees}` : "not read"}{r.parsed.figures.consistent === false ? " · figures do not add up, total not trusted" : r.parsed.figures.consistent ? " · figures add up" : ""}</span>}
        </p>
      )}
      <Lines label="Headings" lines={r.headings} />
      <Lines label="Top of page" lines={r.topLines} />
      <Lines label="Sales ID lines" lines={r.salesIdLines} />
      <Lines label="Fundraising / status lines" lines={r.fundraisingLines} />
      {r.reportLines && r.reportLines.length > 0 && <Lines label="Fundraising page layout (labels and amounts, in order)" lines={r.reportLines} />}
      <Lines label="Notes lines" lines={r.notesLines} />
      {p.approval ? (
        <p className="text-xs text-[#34d399] flex items-center gap-1"><CheckCircle2 size={12} /> Approved by {p.approval.by} {when(p.approval.at)}{p.approval.accountMarker ? ` · dealer/account text required on every read: “${p.approval.accountMarker}”` : ""}{p.approval.usedSearch ? " · via the same one search step" : ""}</p>
      ) : approvable && p.mine ? (
        <div className="space-y-1.5">
          <label className="flex gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={p.ack} onChange={e => p.setAck(e.target.checked)} className="mt-0.5" data-testid="checkbox-pilot-approve" />
            This is Mint's Chipply account (my own saved sign-in) and the Fundraising page for exactly Sales ID {p.ins.salesId}. Later reads must match the same Sales ID, store name and Complete status.
          </label>
          <Button size="sm" disabled={p.busy || !p.ack} onClick={p.onApprove} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-pilot-approve">
            Approve inspection
          </Button>
        </div>
      ) : !approvable ? <p className="text-[11px] text-amber-300" data-testid="text-pilot-not-approvable">This inspection cannot be approved. Nothing was staged. Reason: {!r.reachedReport ? "the Fundraising page was not reached" : r.stop ? "the inspection stopped" : !r.parsed || r.parsed.salesIds.length === 0 ? "the page did not show this store's number (Chipply may not have finished loading it)" : r.parsed.salesIds.length > 1 ? "the page showed more than one store number" : "the page showed a different store number"}.</p> : null}
    </div>
  );
}
