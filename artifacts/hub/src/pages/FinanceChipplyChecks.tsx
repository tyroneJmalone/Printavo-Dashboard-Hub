import {FundraisingRegister} from "./finance/FundraisingRegister";
import { PayeeReviewList } from "./finance/PayeeReviewList";
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Link, useSearch, useLocation } from "wouter";
import { AppShell } from "@/components/layout/AppShell";
import { useStaff } from "@/components/auth/StaffGate";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, ChevronRight, ExternalLink, FlaskConical, Inbox, Landmark, Loader2, Lock, RefreshCcw, Settings2 } from "lucide-react";
import { fmtMoney } from "./ChipplyStores";
import { ReportBrowserPanel } from "./finance/ReportBrowserPanel";
import { ChipplyAutoFetchPanel } from "@/components/chipply/ChipplyAutoFetch";
import { ChipplyCheckBatches, type Batch } from "./finance/ChipplyCheckBatches";
import { ChipplyCheckWeeklyCycle, useWeeklyOverview } from "./finance/ChipplyCheckWeeklyCycle";
import { ChipplyChecksSettings } from "./finance/ChipplyChecksSettings";
import { FIELD_LABEL } from "./finance/ChipplyDraftEditor";
import { ChipplyCheckDrawer } from "./finance/ChipplyCheckDrawer";
import { buildWeekRows, ChecksStatusLine, makeRow, NeedsAttention, RecentlyQueued, ThisWeekCard } from "./finance/ChipplyChecksThisWeek";
import {
  addressLines, CHECKS_BASE as base, CHECKS_KEY as KEY, fmtDate, Pill, STATE_LABEL, when,
  type Action, type Candidate, type Confirmation, type Intake, type Overview, type Review,
} from "./finance/chipplyCheckTypes";

/**
 * Finance → Chipply Checks (admin only).
 * Development: synthetic fixture → QuickBooks SANDBOX.
 * Published Hub: real Hub Chipply stores → the connected live QuickBooks company,
 * with a per-check ceiling and a second confirmation before every write.
 * Every write is its own explicit approval; checks are Print Later only and nothing is sent.
 * Default view: status line, This week, Needs attention, Recently queued; store
 * details open in a side drawer; setup and diagnostics live under Admin & setup.
 * Review/edit/notes and approval/writes are separate server permissions; both
 * are admin-only today, so this page stays admin-gated.
 */
export default function FinanceChipplyChecks() {
  const { role } = useStaff();
  const allowed = role === "admin";
  return (
    <AppShell>
      {allowed ? <ChecksBody /> : (
        <div className="flex min-h-full items-center justify-center px-4">
          <div className="w-full max-w-md rounded-xl border border-slate-800 bg-[#0f172a] p-8 text-center">
            <Lock className="mx-auto text-slate-500" size={32} />
            <h1 className="mt-4 text-lg font-semibold text-slate-100">Chipply Checks is not available</h1>
            <p className="mt-2 text-sm text-slate-400">This Finance module is limited to admins.</p>
          </div>
        </div>
      )}
    </AppShell>
  );
}

const ADMIN_OPEN_KEY = "hub.chipplyChecks.adminSetupOpen";
const readAdminOpen = () => { try { return localStorage.getItem(ADMIN_OPEN_KEY) === "1"; } catch { return false; } };

function ChecksBody() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const linkedStore = new URLSearchParams(useSearch()).get("store");
  const [, navigate] = useLocation();
  const [localSelection, selectLocal] = useState<string | null>(null);
  const selected = linkedStore || localSelection;
  const setSelected = (id: string | null) => {
    if (linkedStore) navigate("/finance/chipply-checks", { replace: true });
    selectLocal(id);
  };
  const [pending, setPending] = useState<Action | null>(null);
  // The dialog keeps its last action's wording while it animates closed.
  const lastPending = useRef<Action | null>(null);
  if (pending) lastPending.current = pending;
  const shownAction = pending ?? lastPending.current;
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const lastConfirmation = useRef<Confirmation | null>(null);
  if (confirmation) lastConfirmation.current = confirmation;
  const shownConfirmation = confirmation ?? lastConfirmation.current;
  const [registerOpen,setRegisterOpen]=useState(false);
  const [adminOpen, setAdminOpen] = useState(readAdminOpen);
  const overview = useQuery({ queryKey: KEY, queryFn: () => customFetch<Overview>(base), refetchOnMount: "always" });
  const weekly = useWeeklyOverview();
  const intake = useQuery({ queryKey: [...KEY, "intake", "missive"], queryFn: () => customFetch<Intake>(`${base}/intake/missive`), refetchOnMount: "always", enabled: adminOpen });
  const data = overview.data;
  const batchesOn = !!data && data.policy?.batchesEnabled !== false;
  const batches = useQuery({ queryKey: [...KEY, "batches"], queryFn: () => customFetch<{ batches: Batch[] }>(`${base}/batches`), refetchOnMount: "always", enabled: batchesOn });
  const latest = weekly.data?.latest?.state === "complete" ? weekly.data.latest.result : null;
  const rows = data ? buildWeekRows(data.candidates, latest) : [];
  // The drawer resolves against ALL source candidates, not just the rows This week shows.
  const selectedCandidate = data?.candidates.find(c => c.storeId === selected) ?? null;
  const row = rows.find(r => r.key === selected) ?? (selectedCandidate ? makeRow(selectedCandidate, null, null) : null);
  const review: Review | null = row?.candidate?.review ?? null;

  const setAdmin = (open: boolean) => { setAdminOpen(open); try { localStorage.setItem(ADMIN_OPEN_KEY, open ? "1" : "0"); } catch { /* storage unavailable */ } };
  const openSetup = () => { setRegisterOpen(false); setAdmin(true); setTimeout(() => document.getElementById("admin-setup")?.scrollIntoView({ behavior: "smooth" }), 50); };

  const onError = (e: unknown) => {
    const body = (e as { data?: { error?: string } })?.data;
    toast({ title: "Not completed", description: body?.error ?? (e instanceof Error ? e.message : "Request failed"), variant: "destructive" });
    cache.invalidateQueries({ queryKey: KEY });
  };
  const stage = useMutation({
    mutationFn: (storeId: string) => customFetch<Review>(`${base}/${storeId}/stage`, { method: "POST" }),
    onSuccess: (r) => { toast({ title: r.holds.length ? `Staged with ${r.holds.length} hold(s)` : "Draft staged for review" }); cache.invalidateQueries({ queryKey: KEY }); },
    onError,
  });
  const act = useMutation({
    mutationFn: ({ action, storeId, hash, confirmationId }: { action: Action; storeId: string; hash: string | null; confirmationId?: string }) =>
      customFetch<Review>(`${base}/${storeId}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "reconcile" ? {} : { draftHash: hash, ...(confirmationId ? { confirmationId } : {}) }) }),
    onSuccess: (r, v) => {
      const last = r.events?.[r.events.length - 1];
      if (v.action === "reconcile" && r.state === "uncertain") {
        toast({ title: "Reconcile could not confirm the check", description: `${last?.detail ?? "No matching check was found."} Nothing was written. Do not create the check again.`, variant: "destructive" });
      } else if (v.action === "reconcile") {
        toast({ title: "Reconciled", description: last?.detail ?? STATE_LABEL[r.state].text });
      } else toast({ title: STATE_LABEL[r.state].text });
      cache.invalidateQueries({ queryKey: KEY });
    },
    onError,
    onSettled: () => { setPending(null); setConfirmation(null); },
  });
  // Production: the first dialog asks the server for the exact live values; the second writes.
  const confirm = useMutation({
    mutationFn: ({ stage, storeId, hash }: { stage: "vendor" | "check"; storeId: string; hash: string | null }) =>
      customFetch<{ confirmation: Confirmation }>(`${base}/${storeId}/confirm`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stage, draftHash: hash }) }),
    onSuccess: (r) => { setPending(null); setConfirmation(r.confirmation); },
    onError: (e) => { setPending(null); onError(e); },
  });

  const isProd = data?.environment === "production";
  const needsConfirm = !!data?.policy?.requireWriteConfirmation;
  const sandboxReady = !!data && data.sandbox.connected && !data.sandbox.reauthorizationRequired;
  const canWrite = !!data && data.writesEnabled && sandboxReady;
  const approveBlockedReason = !data ? "Loading…"
    : !sandboxReady ? `Connect ${isProd ? "the QuickBooks company" : "a QuickBooks sandbox company"} first.`
      : !data.writesEnabled ? (data.writesDisabledReason ?? `${isProd ? "QuickBooks" : "Sandbox"} writes are off.`)
        : !batchesOn ? `Batch approval is turned off${isProd ? " (CHIPPLY_CHECKS_PRODUCTION_BATCHES is not true)" : ""}. Approve stores one at a time from their details.`
          : null;

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 space-y-5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-white flex items-center gap-2">
            <Landmark size={20} className="text-[#059669]" />
            Chipply Checks
            {data && !isProd && <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-300"><FlaskConical size={11} /> Sandbox · synthetic stores</span>}
          </h1>
          {data ? <div className="mt-1"><ChecksStatusLine data={data} weekly={weekly.data} weeklyError={weekly.isError} rows={rows} onOpenSetup={openSetup} /></div>
            : <p className="text-sm text-slate-400 mt-1">Fundraiser payout checks for closed Chipply stores. Print Later only.</p>}
        </div>
        <Button variant="outline" onClick={() => { overview.refetch(); weekly.refetch(); if (batchesOn) batches.refetch(); if (adminOpen) intake.refetch(); }}
          className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-refresh-checks">
          <RefreshCcw size={14} className="mr-1.5" /> Refresh
        </Button>
      </div>

      <nav className="flex gap-5 border-b border-slate-800 text-sm font-medium">{["This Week","Check Register"].map((title,i)=><button key={title} aria-pressed={registerOpen===!!i} className={registerOpen===!!i?"border-b-2 border-emerald-400 text-emerald-300 pb-2":"text-slate-400 hover:text-white pb-2"} onClick={()=>setRegisterOpen(!!i)}>{title}</button>)}</nav>
      {registerOpen?<FundraisingRegister candidates={data?.candidates??[]}/>:<>
      {linkedStore && data && !overview.isFetching && !row && (
        <p role="status" className="text-sm text-amber-200">This store is not in the current check list. No other store was selected.</p>
      )}
      <ThisWeekCard rows={rows} isProd={isProd} loading={overview.isLoading || weekly.isLoading} error={overview.isError} weeklyError={weekly.isError}
        latest={latest} onOpen={(r) => setSelected(r.key)} approveBlockedReason={approveBlockedReason} />

      {data && <PayeeReviewList candidates={data.candidates} canRead={sandboxReady} isProd={isProd} />}
      <NeedsAttention rows={rows} onOpen={(r) => setSelected(r.key)} />
      <RecentlyQueued candidates={data?.candidates ?? []} batches={batches.data?.batches ?? []} isProd={isProd} onOpen={(id) => setSelected(id)} />

      </>}
      <details id="admin-setup" open={adminOpen} onToggle={(e) => { const o = (e.currentTarget as HTMLDetailsElement).open; if (o !== adminOpen) setAdmin(o); }}
        className="bg-slate-900/40 border border-slate-800 rounded-xl group" data-testid="panel-admin-setup">
        <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-white flex items-center gap-2 list-none">
          <ChevronRight size={15} className="text-slate-500 transition-transform group-open:rotate-90" />
          <Settings2 size={15} className="text-[#059669]" /> Admin & setup
          <span className="text-xs font-normal text-slate-500">connections, weekly run, accounts, batches, close emails</span>
        </summary>
        {adminOpen && (
          <div className="px-3 sm:px-4 pb-4 space-y-4">
            {data && <ConnectionCards data={data} isProd={isProd} sandboxReady={sandboxReady} canWrite={canWrite} />}
            <ChipplyCheckWeeklyCycle onOpenFinal={(id) => {
              const r = rows.find(x => x.candidate?.storeId === id || x.candidate?.hubStore?.id === id || x.entry?.storeId === id);
              if (!r) return false;
              setSelected(r.key);
              return true;
            }} />
            {isProd && <ChipplyChecksSettings base={base} invalidateKey={KEY} />}
            {data && batchesOn && (
              <ChipplyCheckBatches base={base} invalidateKey={KEY} />
            )}
            {data && <AllCandidates candidates={data.candidates} onOpen={(id) => setSelected(id)} />}
            <IntakePanel intake={intake.data} loading={intake.isLoading} error={intake.isError} />
            <ChipplyAutoFetchPanel />
            {/* Browserbase report-browser pilot stays development-only. */}
            {import.meta.env.DEV && <ReportBrowserPanel />}
          </div>
        )}
      </details>

      <ChipplyCheckDrawer row={row} onClose={() => setSelected(null)} isProd={isProd} canWrite={canWrite} canRead={sandboxReady}
        staging={stage.isPending} onStage={(id) => stage.mutate(id)} onAction={setPending} />

      <AlertDialog open={!!pending} onOpenChange={(o) => !o && !act.isPending && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {shownAction === "approve" ? "Approve this draft?" : shownAction === "vendor" ? `Create this vendor in ${isProd ? "QuickBooks" : "the sandbox"}?`
                : shownAction === "check" ? `Create a Print Later check in ${isProd ? "QuickBooks" : "the sandbox"}?` : `Reconcile by reading ${isProd ? "QuickBooks" : "the sandbox"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {review?.draft && shownAction !== "reconcile" && (
                  <div className="rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-slate-200" data-testid="panel-final-values">
                    <div className="font-semibold">{fmtMoney(review.draft.amount)} to {review.draft.printOnCheckName}</div>
                    {review.draft.payeeName !== review.draft.printOnCheckName && <div className="text-slate-400">Payee: {review.draft.payeeName}</div>}
                    {addressLines(review.draft.mailingAddress).map((l, i) => <div key={i}>{l}</div>)}
                    <div className="text-slate-400 mt-1">Printed memo: {review.draft.memo}</div>
                    {!!review.draft.editedFields?.length && (
                      <div className="mt-2 text-xs text-sky-300">
                        Edited from the source: {review.draft.editedFields.map(f => FIELD_LABEL[f]).join(", ")}
                        {review.draft.amountAdjustment && ` · amount adjusted ${review.draft.amountAdjustment.startsWith("-") ? "−" : "+"}${fmtMoney(review.draft.amountAdjustment.replace("-", ""))} from ${fmtMoney(review.sourceDraft?.amount ?? null)}`}
                      </div>
                    )}
                  </div>
                )}
                <p>
                  {shownAction === "approve" ? `${isProd ? "QuickBooks is" : "The sandbox is"} re-checked now. Any later change to this draft stops the workflow.`
                    : shownAction === "vendor" ? `Creates one vendor named “${review?.draft?.payeeName}” in ${review?.sandboxCompany ?? (isProd ? "the QuickBooks company" : "the sandbox company")} from the ${review?.draft?.payeeSource === "staff_override" ? "edited draft" : "Chipply notes"}, then reads it back.`
                      : shownAction === "check" ? `Creates one check in ${review?.sandboxCompany ?? (isProd ? "the QuickBooks company" : "the sandbox company")} marked Print Later. Nothing is printed, sent or paid.`
                        : "Looks for the earlier request's result without sending anything new."}
                  {needsConfirm && (shownAction === "vendor" || shownAction === "check") && " Next you will see the live company, payee, amount and accounts to confirm before anything is written."}
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={act.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={act.isPending || confirm.isPending}
              onClick={(e) => {
                e.preventDefault();
                if (!pending || !review) return;
                if (needsConfirm && (pending === "vendor" || pending === "check")) confirm.mutate({ stage: pending, storeId: review.storeId, hash: review.approvedHash });
                else act.mutate({ action: pending, storeId: review.storeId, hash: pending === "approve" ? review.draftHash : review.approvedHash });
              }}
              className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-confirm-check-action">
              {(act.isPending || confirm.isPending) && <Loader2 size={14} className="mr-1.5 animate-spin" />}
              {shownAction === "approve" ? "Approve" : shownAction === "reconcile" ? "Reconcile" : needsConfirm ? "Continue" : "Create in sandbox"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Production second confirmation: values come from the server's fresh read, not this page. */}
      <AlertDialog open={!!confirmation} onOpenChange={(o) => !o && !act.isPending && setConfirmation(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Write this {shownConfirmation?.stage === "vendor" ? "vendor" : "check"} to the live QuickBooks company?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              {shownConfirmation ? (
                <div className="space-y-2 text-sm">
                  <dl className="rounded-md border border-red-500/30 bg-slate-900 px-3 py-2 text-slate-200 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="panel-live-confirmation">
                    <dt className="text-slate-400">Company</dt><dd className="font-semibold">{shownConfirmation.summary.companyName}</dd>
                    <dt className="text-slate-400">Payee</dt><dd>{shownConfirmation.summary.payeeName}</dd>
                    <dt className="text-slate-400">Printed name</dt><dd>{shownConfirmation.summary.printOnCheckName}</dd>
                    {shownConfirmation.summary.linkedVendor && <><dt className="text-slate-400">Existing vendor</dt><dd data-testid="text-confirm-linked-vendor">{shownConfirmation.summary.linkedVendor.displayName} (prints “{shownConfirmation.summary.linkedVendor.printsAs}”)</dd></>}
                    <dt className="text-slate-400">Amount</dt><dd className="font-semibold">{fmtMoney(shownConfirmation.summary.amount)}</dd>
                    <dt className="text-slate-400">Bank account</dt><dd>{shownConfirmation.summary.bankAccountName}</dd>
                    <dt className="text-slate-400">Expense account</dt><dd>{shownConfirmation.summary.expenseAccountName}</dd>
                  </dl>
                  <p>{shownConfirmation.stage === "vendor" ? "Creates one vendor, then reads it back." : "Creates one Print Later check, then reads it back. Nothing is printed, sent or paid."} This confirmation expires at {when(shownConfirmation.expiresAt)} and works once.</p>
                </div>
              ) : <div />}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={act.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={act.isPending}
              onClick={(e) => { e.preventDefault(); if (confirmation && review) act.mutate({ action: confirmation.stage, storeId: review.storeId, hash: review.approvedHash, confirmationId: confirmation.id }); }}
              className="bg-red-600 hover:bg-red-700 text-white" data-testid="button-write-live">
              {act.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />}
              Write to QuickBooks
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}


function IntakePanel({ intake, loading, error }: { intake: Intake | undefined; loading: boolean; error: boolean }) {
  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden" data-testid="panel-missive-intake">
      <div className="px-4 py-3 border-b border-slate-800">
        <h2 className="text-sm font-semibold text-white flex items-center gap-2"><Inbox size={15} className="text-[#059669]" /> Close emails from Missive <span className="text-[11px] font-normal text-slate-500">read-only intake</span></h2>
        <p className="text-xs text-slate-400 mt-0.5">Found through the existing Missive connection. A close-email amount is not a finalized payout and cannot be staged; a verified report and notes are still required.</p>
      </div>
      {loading ? (
        <div className="flex items-center justify-center py-8 text-slate-400 text-sm"><Loader2 size={16} className="animate-spin mr-2" /> Looking for close emails…</div>
      ) : error || !intake ? (
        <p className="px-4 py-6 text-sm text-red-300">Could not read close emails.</p>
      ) : intake.items.length === 0 ? (
        <p className="px-4 py-6 text-sm text-slate-400">No Chipply close emails found in the mailboxes you can read.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-800 text-left text-xs text-slate-400">
                <th className="px-4 py-2.5 font-semibold">Store (from email)</th>
                <th className="px-4 py-2.5 font-semibold">Received</th>
                <th className="px-4 py-2.5 font-semibold text-right">Fundraising in email</th>
                <th className="px-4 py-2.5 font-semibold">Payout</th>
                <th className="px-4 py-2.5 font-semibold">Chipply Stores</th>
                <th className="px-4 py-2.5 font-semibold">Source</th>
              </tr>
            </thead>
            <tbody>
              {intake.items.map(i => (
                <tr key={i.messageId} className="border-b border-slate-800/60 last:border-0" data-testid={`row-intake-${i.messageId}`}>
                  <td className="px-4 py-2.5 text-slate-100">{i.storeNameInEmail ?? <span className="text-slate-500">{i.subject}</span>}</td>
                  <td className="px-4 py-2.5 text-slate-300 whitespace-nowrap">{when(i.deliveredAt)}</td>
                  <td className="px-4 py-2.5 text-right text-slate-300 whitespace-nowrap">{fmtMoney(i.fundraisingReportedInEmail)}</td>
                  <td className="px-4 py-2.5 whitespace-nowrap"><Pill cls="bg-amber-500/10 text-amber-300 border-amber-500/30">Not finalized</Pill></td>
                  <td className="px-4 py-2.5 text-xs text-slate-500" title={i.hubStoreLink.reason}>Not linked · phase two</td>
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    {i.missiveUrl ? <a href={i.missiveUrl} target="_blank" rel="noreferrer" className="text-xs text-[#34d399] hover:underline inline-flex items-center gap-1">Open in Missive <ExternalLink size={11} /></a> : <span className="text-xs text-slate-500">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}


function ConnectionCards({ data, isProd, sandboxReady, canWrite }: { data: Overview; isProd: boolean; sandboxReady: boolean; canWrite: boolean }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" data-testid="panel-checks-connections">
      <div className={`bg-slate-900 border rounded-xl px-4 py-3 ${isProd ? "border-slate-800" : "border-amber-500/30"}`}>
        <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">Candidate source</p>
        {isProd
          ? <p className="text-sm font-semibold text-slate-100 mt-0.5">Sales → Chipply Stores</p>
          : <p className="text-sm font-semibold text-amber-300 mt-0.5 flex items-center gap-1.5"><FlaskConical size={14} /> Synthetic fixture — not connected</p>}
        <p className="text-xs text-slate-400 mt-1">{data.source.label} Missive close emails below are read-only intake{isProd ? "." : "; no direct Chipply connection exists."}</p>
      </div>
      <div className="bg-slate-900 border border-slate-800 rounded-xl px-4 py-3">
        <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">QuickBooks</p>
        <p className={`text-sm font-semibold mt-0.5 ${sandboxReady ? "text-[#34d399]" : "text-slate-300"}`}>
          {isProd ? "Live company" : "Sandbox"} · {data.sandbox.reauthorizationRequired ? "reconnect required" : data.sandbox.connected ? "connected" : data.sandbox.enabled ? "not connected" : "disabled"}
        </p>
        <p className="text-xs text-slate-400 mt-1">
          {isProd
            ? <><Link href="/settings?group=connections&section=quickbooks" className="text-[#34d399] hover:underline">QuickBooks settings</Link>{data.policy?.amountCeiling ? ` · Per-check limit $${data.policy.amountCeiling}` : ""}</>
            : <>Live mode: unavailable. <Link href="/settings?group=connections&section=quickbooks-sandbox" className="text-[#34d399] hover:underline">Sandbox settings</Link></>}
        </p>
      </div>
      <div className="bg-slate-900 border border-slate-800 rounded-xl px-4 py-3">
        <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">{isProd ? "QuickBooks writes" : "Sandbox writes"}</p>
        <p className={`text-sm font-semibold mt-0.5 ${canWrite ? "text-[#34d399]" : "text-slate-300"}`}>{canWrite ? "Available with approval" : "Off"}</p>
        <p className="text-xs text-slate-400 mt-1">
          {data.writesDisabledReason ?? (sandboxReady
            ? (isProd ? "Each vendor or check needs its own approval and a second confirmation. Print Later only." : "Each vendor or check needs its own approval. Print Later only.")
            : `Connect ${isProd ? "the QuickBooks company" : "a sandbox company"} first.`)}
        </p>
      </div>
    </div>
  );
}

/** Diagnostic: every candidate the source returned, including unlabeled stores. */
function AllCandidates({ candidates, onOpen }: { candidates: Candidate[]; onOpen: (storeId: string) => void }) {
  return (
    <details className="bg-slate-900 border border-slate-800 rounded-xl" data-testid="panel-all-candidates">
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-white">All source candidates <span className="text-xs font-normal text-slate-500">{candidates.length} · diagnostic</span></summary>
      <ul className="divide-y divide-slate-800 px-4 pb-3">
        {candidates.map(c => {
          const st = c.review ? STATE_LABEL[c.review.state] : null;
          return (
            <li key={c.storeId} className="py-2 flex items-start justify-between gap-3 text-sm" data-testid={`row-candidate-${c.storeId}`}>
              <div className="min-w-0">
                <button type="button" className="font-semibold text-slate-100 hover:underline text-left" onClick={() => onOpen(c.storeId)}>{c.storeName}</button>
                <div className="text-xs text-slate-500 break-words">
                  {c.eventId ? `#${c.eventId} · ` : ""}{c.organizationName} · closed {fmtDate(c.closedAt)} · {c.eligible ? "Check ready" : "Not labeled"} · {fmtMoney(c.amount)}
                  {" · "}{c.hubStore ? <Link href={`/chipply/${c.hubStore.id}`} className="text-[#34d399] hover:underline" data-testid={`link-hub-store-${c.storeId}`}>Open store</Link>
                    : c.hubStoreStatus === "key_not_found" ? <span className="text-amber-300">Store ID not found</span> : <span title="No stable store ID from the source; name matching is not used">Not linked</span>}
                </div>
              </div>
              <div className="shrink-0">
                {st ? <Pill cls={st.cls}>{st.text}</Pill>
                  : c.sourceHolds.length ? <span className="inline-flex items-center gap-1 text-xs text-amber-300"><AlertTriangle size={12} />{c.sourceHolds.length} hold(s)</span>
                    : <span className="text-xs text-slate-500">Not staged</span>}
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
