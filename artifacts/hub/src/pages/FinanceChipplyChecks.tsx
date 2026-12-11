import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Link } from "wouter";
import { AppShell } from "@/components/layout/AppShell";
import { useStaff } from "@/components/auth/StaffGate";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, CheckCircle2, ExternalLink, FlaskConical, Inbox, Landmark, Loader2, Lock, Pencil, RefreshCcw, ShieldCheck } from "lucide-react";
import { fmtMoney } from "./ChipplyStores";
import { ReportBrowserPanel } from "./finance/ReportBrowserPanel";
import { ChipplyCheckBatches } from "./finance/ChipplyCheckBatches";
import { ChipplyCheckWeeklyCycle } from "./finance/ChipplyCheckWeeklyCycle";
import { ChipplyChecksSettings } from "./finance/ChipplyChecksSettings";
import {
  DraftEditForm, DraftEditsSummary, FIELD_LABEL, InternalNotesPanel, useDraftEdit,
  type AuditEntry, type DraftOverride, type EditableField, type InternalNote,
} from "./finance/ChipplyDraftEditor";

/**
 * Finance → Chipply Checks (admin only).
 * Development: synthetic fixture → QuickBooks SANDBOX.
 * Published Hub: real Hub Chipply stores → the connected live QuickBooks company,
 * with a per-check ceiling and a second confirmation before every write.
 * Every write is its own explicit approval; checks are Print Later only and nothing is sent.
 * Review/edit/notes and approval/writes are separate server permissions; both
 * are admin-only today, so this page stays admin-gated.
 */
type Address = { line1: string; line2?: string | null; city: string; state: string; postalCode: string };
type Hold = { code: string; message: string };
type Draft = {
  storeId: string; eventId: string | null; storeName: string; organizationName: string; reportFinalizedAt: string | null;
  fundraisingTotal: string; orgFeesDeducted: string; cardFeesNotDeducted: string; amount: string;
  payeeName: string; printOnCheckName: string; mailingAddress: Address; payeeSource: "chipply_notes" | "verified_prior_check" | "staff_override";
  bankAccountName: string; expenseAccountName: string; memo: string; sourceLinks: { label: string; url: string }[];
  editedFields?: EditableField[]; amountAdjustment?: string;
};
type VendorPlan = { kind: "reuse"; vendorId: string; displayName: string } | { kind: "create" } | { kind: "unavailable"; reason: string };
type Review = {
  storeId: string; state: "draft" | "held" | "approved" | "vendor_created" | "check_created" | "stopped_changed" | "uncertain";
  draft: Draft | null; draftHash: string | null; holds: Hold[]; vendorPlan: VendorPlan;
  stagedAt: string; stagedBy: string; approvedAt: string | null; approvedBy: string | null; approvedHash: string | null;
  vendor: { id: string; displayName: string; createdByHub: boolean; intuitTid?: string | null; confirmedBy?: string | null } | null;
  check: { id: string; amount: string; printStatus: string; intuitTid?: string | null; confirmedBy?: string | null } | null;
  sandboxCompany: string | null; events: { at: string; by: string; action: string; detail?: string }[];
  environment?: "sandbox" | "production";
  sourceDraft?: Draft | null; overrides?: Partial<Record<EditableField, DraftOverride>>; editRevision?: number; notes?: InternalNote[]; audit?: AuditEntry[];
};
type Confirmation = {
  id: string; stage: "vendor" | "check"; expiresAt: string;
  summary: { companyName: string; payeeName: string; printOnCheckName: string; amount: string; bankAccountName: string; expenseAccountName: string };
};
type Overview = {
  source: { kind: string; label: string; connected: boolean; accounts: { bankAccountName: string; expenseAccountName: string } };
  environment?: "sandbox" | "production";
  sandbox: { enabled: boolean; connected: boolean; reauthorizationRequired: boolean; disabledReasons: string[]; liveMode: "unavailable" | "available" };
  policy?: { amountCeiling: string | null; batchesEnabled: boolean; requireWriteConfirmation: boolean; accountsPinned: boolean };
  writesEnabled: boolean; writesDisabledReason: string | null;
  candidates: Array<{
    storeId: string; eventId: string | null; storeName: string; organizationName: string; closedAt: string | null;
    label: string | null; amount: string | null; payeeName: string | null; eligible: boolean; sourceHolds: Hold[]; review: Review | null;
    hubStore: { id: string; storeName: string } | null; hubStoreStatus: "linked" | "key_not_found" | "no_stable_key";
  }>;
};
type Intake = {
  channel: "missive"; readOnly: true; note: string;
  items: Array<{
    messageId: string; threadId: string; subject: string; deliveredAt: string;
    storeNameInEmail: string | null; closedAtInEmail: string | null; fundraisingReportedInEmail: string | null;
    missiveUrl: string | null; payoutStatus: "not_finalized_email_only"; hubStoreLink: { status: "no_stable_key"; reason: string };
  }>;
};
type Action = "approve" | "vendor" | "check" | "reconcile";

const base = `${import.meta.env.BASE_URL}api/finance/chipply-checks`;
const KEY = ["/api/finance/chipply-checks"];
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" }) : "—";
const fmtDate = (d: string | null) => d ? new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC" }) : "—";
/** QuickBooks Online deep links (production company only). */
const qboCheckUrl = (id: string) => `https://app.qbo.intuit.com/app/check?txnId=${encodeURIComponent(id)}`;
const qboVendorUrl = (id: string) => `https://app.qbo.intuit.com/app/vendordetail?nameId=${encodeURIComponent(id)}`;
const addressLines = (a: Address) => [a.line1, a.line2, `${a.city}, ${a.state} ${a.postalCode}`].filter(Boolean) as string[];

const STATE_LABEL: Record<Review["state"], { text: string; cls: string }> = {
  draft: { text: "Ready for review", cls: "bg-sky-500/10 text-sky-300 border-sky-500/30" },
  held: { text: "Held", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
  approved: { text: "Approved", cls: "bg-[#059669]/10 text-[#34d399] border-[#059669]/30" },
  vendor_created: { text: "Vendor created", cls: "bg-[#059669]/10 text-[#34d399] border-[#059669]/30" },
  check_created: { text: "Check created — Print Later", cls: "bg-[#059669]/20 text-[#34d399] border-[#059669]/40" },
  stopped_changed: { text: "Stopped — draft changed", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
  uncertain: { text: "Needs reconcile", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
};

function Pill({ children, cls }: { children: React.ReactNode; cls: string }) {
  return <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded border ${cls}`}>{children}</span>;
}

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

function ChecksBody() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [selected, setSelected] = useState<string | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const overview = useQuery({ queryKey: KEY, queryFn: () => customFetch<Overview>(base), refetchOnMount: "always" });
  const intake = useQuery({ queryKey: [...KEY, "intake", "missive"], queryFn: () => customFetch<Intake>(`${base}/intake/missive`), refetchOnMount: "always" });
  const data = overview.data;
  const row = data?.candidates.find(c => c.storeId === selected) ?? null;
  const review = row?.review ?? null;
  const canEdit = !!review?.draft && !["check_created", "uncertain"].includes(review.state) && !review.check;
  const revert = useDraftEdit(review?.storeId ?? "", review?.editRevision ?? 0, KEY);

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
    onSuccess: (r) => { toast({ title: STATE_LABEL[r.state].text }); cache.invalidateQueries({ queryKey: KEY }); },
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
  const qbLabel = isProd ? "QuickBooks" : "sandbox";
  const sandboxReady = !!data && data.sandbox.connected && !data.sandbox.reauthorizationRequired;
  const canWrite = !!data && data.writesEnabled && sandboxReady;

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 space-y-5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-white flex items-center gap-2">
            <Landmark size={20} className="text-[#059669]" />
            Chipply Checks
          </h1>
          <p className="text-sm text-slate-400 mt-0.5">
            {isProd ? "Fundraiser payout checks for closed Chipply stores — draft, review, then the live QuickBooks company. Print Later only."
              : "Fundraiser payout checks for closed Chipply stores — draft, review, then QuickBooks sandbox. Development only."}
          </p>
        </div>
        <Button variant="outline" onClick={() => { overview.refetch(); intake.refetch(); }} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-refresh-checks">
          <RefreshCcw size={14} className="mr-1.5" /> Refresh
        </Button>
      </div>

      {data && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" data-testid="panel-checks-status">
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
      )}

      <ChipplyCheckWeeklyCycle onOpenFinal={(id) => {
        if (!data?.candidates.some(c => c.storeId === id)) return false;
        setSelected(id);
        setTimeout(() => document.querySelector('[data-testid="panel-check-review"]')?.scrollIntoView({ behavior: "smooth" }), 50);
        return true;
      }} />

      <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
        {overview.isLoading ? (
          <div className="flex items-center justify-center py-16 text-slate-400"><Loader2 size={20} className="animate-spin mr-2" /> Loading candidates…</div>
        ) : overview.isError ? (
          <div className="text-center py-16 px-4 text-sm text-red-300">Could not load candidates.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-left text-xs text-slate-400">
                  <th className="px-4 py-2.5 font-semibold">Store</th>
                  <th className="px-4 py-2.5 font-semibold">Closed date</th>
                  <th className="px-4 py-2.5 font-semibold">Label</th>
                  <th className="px-4 py-2.5 font-semibold text-right">Payout</th>
                  <th className="px-4 py-2.5 font-semibold">Payee</th>
                  <th className="px-4 py-2.5 font-semibold">Chipply Stores</th>
                  <th className="px-4 py-2.5 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody>
                {data!.candidates.map(c => {
                  const st = c.review ? STATE_LABEL[c.review.state] : null;
                  return (
                    <tr key={c.storeId} onClick={() => setSelected(c.storeId)} data-testid={`row-check-${c.storeId}`}
                      className={`border-b border-slate-800/60 last:border-0 cursor-pointer hover:bg-slate-800/40 ${selected === c.storeId ? "bg-slate-800/50" : ""}`}>
                      <td className="px-4 py-2.5">
                        <span className="font-semibold text-slate-100">{c.storeName}</span>
                        {c.eventId && <span className="text-xs text-slate-500 ml-2">#{c.eventId}</span>}
                        <div className="text-xs text-slate-500">{c.organizationName}</div>
                      </td>
                      <td className="px-4 py-2.5 text-slate-300 whitespace-nowrap">{fmtDate(c.closedAt)}</td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        {c.eligible ? <Pill cls="bg-[#059669]/10 text-[#34d399] border-[#059669]/30">Check ready</Pill> : <span className="text-xs text-slate-500">Not labeled</span>}
                      </td>
                      <td className="px-4 py-2.5 text-right text-slate-100 font-semibold whitespace-nowrap">{fmtMoney(c.amount)}</td>
                      <td className="px-4 py-2.5 text-slate-300">{c.payeeName ?? "—"}</td>
                      <td className="px-4 py-2.5 whitespace-nowrap text-xs">
                        {c.hubStore ? (
                          <Link href={`/chipply/${c.hubStore.id}`} onClick={(e) => e.stopPropagation()} className="text-[#34d399] hover:underline" data-testid={`link-hub-store-${c.storeId}`}>Open store</Link>
                        ) : c.hubStoreStatus === "key_not_found" ? <span className="text-amber-300">Store ID not found</span>
                          : <span className="text-slate-500" title="No stable store ID from the source; name matching is not used">Not linked</span>}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        {st ? <Pill cls={st.cls}>{st.text}</Pill>
                          : c.sourceHolds.length ? <span className="inline-flex items-center gap-1 text-xs text-amber-300"><AlertTriangle size={12} />{c.sourceHolds.length} hold(s)</span>
                            : <span className="text-xs text-slate-500">Not staged</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {isProd && <ChipplyChecksSettings base={base} invalidateKey={KEY} />}

      {data && data.policy?.batchesEnabled !== false && (
        <ChipplyCheckBatches base={base} invalidateKey={KEY} canWrite={canWrite}
          ready={data.candidates.flatMap(c => c.review && c.review.draft && c.review.approvedHash && !c.review.check
            && (c.review.state === "vendor_created" || (c.review.state === "approved" && c.review.vendorPlan.kind === "reuse"))
            ? [{ storeId: c.storeId, storeName: c.review.draft.storeName, amount: c.review.draft.amount, approvedHash: c.review.approvedHash }] : [])} />
      )}
      <IntakePanel intake={intake.data} loading={intake.isLoading} error={intake.isError} />

      {/* Browserbase report-browser pilot stays development-only. */}
      {import.meta.env.DEV && <ReportBrowserPanel />}

      {row && (
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 sm:p-5 space-y-4" data-testid="panel-check-review">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">Review</p>
              <h2 className="text-lg font-bold text-white">{row.storeName}</h2>
              <p className="text-xs text-slate-500">{review ? `Staged ${when(review.stagedAt)} by ${review.stagedBy}` : "Not staged yet"}</p>
            </div>
            <div className="flex gap-2 flex-wrap">
              <Button variant="outline" disabled={!row.eligible || stage.isPending || (!!review && ["vendor_created", "check_created", "uncertain"].includes(review.state))}
                onClick={() => stage.mutate(row.storeId)} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-stage">
                {stage.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <RefreshCcw size={14} className="mr-1.5" />}
                {review ? "Re-stage draft" : "Stage draft"}
              </Button>
            </div>
          </div>

          {!row.eligible && <p className="text-sm text-slate-400">Only stores manually labeled “Check ready” can be staged.</p>}

          {review && (
            <>
              {(review.holds.length > 0) && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 space-y-1" data-testid="list-holds">
                  <p className="text-xs font-semibold text-amber-300 flex items-center gap-1.5"><AlertTriangle size={13} /> Holds — nothing can be approved or written</p>
                  {review.holds.map((h, i) => <p key={i} className="text-sm text-amber-100/90">• {h.message}</p>)}
                </div>
              )}

              <DraftEditsSummary overrides={review.overrides ?? {}} notes={review.notes ?? []} canEdit={canEdit} busy={revert.isPending}
                onRevert={(f, note) => revert.mutate({ revert: [f], note })} />

              {review.draft && editing === review.storeId && canEdit ? (
                <DraftEditForm key={`${review.storeId}:${review.editRevision ?? 0}`} draft={review.draft} storeId={review.storeId}
                  revision={review.editRevision ?? 0} invalidateKey={KEY} onClose={() => setEditing(null)} />
              ) : canEdit && (
                <div className="flex items-center gap-3 flex-wrap">
                  <Button variant="outline" onClick={() => setEditing(review.storeId)} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-edit-draft">
                    <Pencil size={14} className="mr-1.5" /> Edit draft
                  </Button>
                  <span className="text-xs text-slate-500">Payee, printed name, address, amount and printed memo. Changing these clears any approval; internal notes do not.</span>
                </div>
              )}

              {review.draft ? <DraftDetails d={review.draft} review={review} /> : <p className="text-sm text-slate-400">No draft could be built from the source.</p>}

              <div className="flex flex-col sm:flex-row gap-2 sm:flex-wrap pt-1">
                {review.state === "draft" && (
                  <Button disabled={!canWrite} onClick={() => setPending("approve")} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-approve-draft">
                    <ShieldCheck size={14} className="mr-1.5" /> Approve draft
                  </Button>
                )}
                {review.state === "approved" && review.vendorPlan.kind === "create" && (
                  <Button disabled={!canWrite} onClick={() => setPending("vendor")} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-create-vendor">
                    Create {qbLabel} vendor…
                  </Button>
                )}
                {(review.state === "vendor_created" || (review.state === "approved" && review.vendorPlan.kind === "reuse")) && (
                  <Button disabled={!canWrite} onClick={() => setPending("check")} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-create-check">
                    Create Print Later check…
                  </Button>
                )}
                {review.state === "uncertain" && (
                  <Button disabled={!canWrite} onClick={() => setPending("reconcile")} variant="outline" className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-reconcile">
                    Reconcile by reading {qbLabel}
                  </Button>
                )}
                {review.check && (
                  <p className="text-sm text-[#34d399] flex items-center gap-1.5 flex-wrap"><CheckCircle2 size={15} /> {isProd ? "QuickBooks" : "Sandbox"} check {review.check.id} · {fmtMoney(review.check.amount)} · Print Later (not printed, not sent)
                    {isProd && <a href={qboCheckUrl(review.check.id)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[#34d399] hover:underline" data-testid="link-qbo-check">Open in QuickBooks <ExternalLink size={12} /></a>}
                    {isProd && review.vendor && <a href={qboVendorUrl(review.vendor.id)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[#34d399] hover:underline" data-testid="link-qbo-vendor">Vendor <ExternalLink size={12} /></a>}
                  </p>
                )}
                {!canWrite && ["draft", "approved", "vendor_created", "uncertain"].includes(review.state) && (
                  <p className="text-xs text-slate-500 self-center">{isProd ? "Approval and QuickBooks actions need the connected company, chosen accounts and QuickBooks writes turned on." : "Approval and sandbox actions need a connected sandbox company and sandbox writes turned on."}</p>
                )}
              </div>

              <InternalNotesPanel storeId={review.storeId} notes={review.notes ?? []} audit={review.audit ?? []} invalidateKey={KEY} />

              {review.events.length > 0 && (
                <details className="text-xs text-slate-400">
                  <summary className="cursor-pointer text-slate-300 font-semibold">Activity ({review.events.length})</summary>
                  <ul className="mt-2 space-y-1">
                    {[...review.events].reverse().map((e, i) => <li key={i}>{when(e.at)} · {e.by} · {e.action.replace(/_/g, " ")}{e.detail ? ` — ${e.detail}` : ""}</li>)}
                  </ul>
                </details>
              )}
            </>
          )}
        </div>
      )}

      <AlertDialog open={!!pending} onOpenChange={(o) => !o && !act.isPending && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending === "approve" ? "Approve this draft?" : pending === "vendor" ? `Create this vendor in ${isProd ? "QuickBooks" : "the sandbox"}?`
                : pending === "check" ? `Create a Print Later check in ${isProd ? "QuickBooks" : "the sandbox"}?` : `Reconcile by reading ${isProd ? "QuickBooks" : "the sandbox"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {review?.draft && pending !== "reconcile" && (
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
                  {pending === "approve" ? `${isProd ? "QuickBooks is" : "The sandbox is"} re-checked now. Any later change to this draft stops the workflow.`
                    : pending === "vendor" ? `Creates one vendor named “${review?.draft?.payeeName}” in ${review?.sandboxCompany ?? (isProd ? "the QuickBooks company" : "the sandbox company")} from the ${review?.draft?.payeeSource === "staff_override" ? "edited draft" : "Chipply notes"}, then reads it back.`
                      : pending === "check" ? `Creates one check in ${review?.sandboxCompany ?? (isProd ? "the QuickBooks company" : "the sandbox company")} marked Print Later. Nothing is printed, sent or paid.`
                        : "Looks for the earlier request's result without sending anything new."}
                  {needsConfirm && (pending === "vendor" || pending === "check") && " Next you will see the live company, payee, amount and accounts to confirm before anything is written."}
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
              {pending === "approve" ? "Approve" : pending === "reconcile" ? "Reconcile" : needsConfirm ? "Continue" : "Create in sandbox"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Production second confirmation: values come from the server's fresh read, not this page. */}
      <AlertDialog open={!!confirmation} onOpenChange={(o) => !o && !act.isPending && setConfirmation(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Write this {confirmation?.stage === "vendor" ? "vendor" : "check"} to the live QuickBooks company?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              {confirmation ? (
                <div className="space-y-2 text-sm">
                  <dl className="rounded-md border border-red-500/30 bg-slate-900 px-3 py-2 text-slate-200 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="panel-live-confirmation">
                    <dt className="text-slate-400">Company</dt><dd className="font-semibold">{confirmation.summary.companyName}</dd>
                    <dt className="text-slate-400">Payee</dt><dd>{confirmation.summary.payeeName}</dd>
                    <dt className="text-slate-400">Printed name</dt><dd>{confirmation.summary.printOnCheckName}</dd>
                    <dt className="text-slate-400">Amount</dt><dd className="font-semibold">{fmtMoney(confirmation.summary.amount)}</dd>
                    <dt className="text-slate-400">Bank account</dt><dd>{confirmation.summary.bankAccountName}</dd>
                    <dt className="text-slate-400">Expense account</dt><dd>{confirmation.summary.expenseAccountName}</dd>
                  </dl>
                  <p>{confirmation.stage === "vendor" ? "Creates one vendor, then reads it back." : "Creates one Print Later check, then reads it back. Nothing is printed, sent or paid."} This confirmation expires at {when(confirmation.expiresAt)} and works once.</p>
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

function DraftDetails({ d, review }: { d: Draft; review: Review }) {
  const st = STATE_LABEL[review.state];
  const field = (label: string, value: React.ReactNode) => (
    <div><p className="text-[11px] font-semibold text-slate-500">{label}</p><div className="text-sm text-slate-200 mt-0.5">{value}</div></div>
  );
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0f172a] p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-semibold text-slate-300">Finalized report</p>
          <Pill cls={st.cls}>{st.text}</Pill>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {field("Fundraising total", fmtMoney(d.fundraisingTotal))}
          {field("Verified org fees deducted", `− ${fmtMoney(d.orgFeesDeducted)}`)}
          {field("Card fees (not deducted)", <span className="text-slate-400">{fmtMoney(d.cardFeesNotDeducted)}</span>)}
          {field("Check amount", <span className="text-lg font-bold text-white">{fmtMoney(d.amount)}{d.amountAdjustment && <span className="ml-1.5 text-xs font-semibold text-sky-300">edited</span>}</span>)}
          {field("Finalized", fmtDate(d.reportFinalizedAt))}
          {field("Event", d.eventId ? `#${d.eventId}` : "—")}
        </div>
      </div>
      <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0f172a] p-3">
        <p className="text-xs font-semibold text-slate-300">Payee and accounts</p>
        <div className="grid grid-cols-2 gap-3">
          {field("Payee", d.payeeName)}
          {field("Printed on check", d.printOnCheckName)}
          {field("Mailing address", <>{addressLines(d.mailingAddress).map((l, i) => <div key={i}>{l}</div>)}</>)}
          {field("Payee source", d.payeeSource === "chipply_notes" ? "Chipply notes" : d.payeeSource === "staff_override" ? "Edited by staff" : "Verified prior check")}
          {field("Printed memo", d.memo)}
          {field("Bank account", d.bankAccountName)}
          {field("Expense account", d.expenseAccountName)}
          {field("Vendor", review.vendorPlan.kind === "reuse" ? `Reuse exact match (${review.vendorPlan.displayName})`
            : review.vendorPlan.kind === "create" ? "Missing — create after approval" : review.vendorPlan.reason)}
          {field(review.environment === "production" ? "QuickBooks company" : "Sandbox company", review.sandboxCompany ?? "—")}
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1 pt-1">
          {d.sourceLinks.map(l => (
            <a key={l.url} href={l.url} target="_blank" rel="noreferrer" className="text-xs text-[#34d399] hover:underline inline-flex items-center gap-1">
              {l.label} <ExternalLink size={11} />
            </a>
          ))}
        </div>
      </div>
    </div>
  );
}
