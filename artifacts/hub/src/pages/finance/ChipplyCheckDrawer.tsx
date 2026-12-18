import { ReportRefresh } from "./ReportRefresh";
import { useState } from "react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { AlertTriangle, CheckCircle2, ExternalLink, Loader2, Pencil, RefreshCcw, ShieldCheck } from "lucide-react";
import { fmtMoney } from "../ChipplyStores";
import { DraftEditForm, DraftEditsSummary, InternalNotesPanel, useDraftEdit } from "./ChipplyDraftEditor";
import {
  addressLines, CHECKS_KEY, fmtDate, Pill, qboCheckUrl, qboVendorUrl, STATE_LABEL, when,
  type Action, type Draft, type Review,
} from "./chipplyCheckTypes";
import { StatusPill, type WeekRow } from "./ChipplyChecksThisWeek";
import { AddressAcceptancePanel, VendorChoicePanel } from "./ChipplyVendorChoice";
import { VendorMismatchPanel } from "./ChipplyVendorMismatch";
import { PayeeLookupPanel } from "./ChipplyPayeeLookup";
import { day } from "./ChipplyCheckWeeklyCycle";

/**
 * Store detail side panel: full draft, edit, internal notes, audit and activity,
 * with the same approve / vendor / check / reconcile buttons as before. The
 * confirmation dialogs stay on the page and are opened through onAction.
 */
export function ChipplyCheckDrawer({ row, onClose, isProd, canWrite, canRead, staging, onStage, onAction }: {
  row: WeekRow | null; onClose: () => void; isProd: boolean; canWrite: boolean; canRead: boolean;
  staging: boolean; onStage: (storeId: string) => void; onAction: (a: Action) => void;
}) {
  return (
    <Sheet open={!!row} onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent side="right" className="w-full sm:max-w-2xl overflow-y-auto bg-slate-950 border-slate-800 text-slate-100 p-4 sm:p-6" data-testid="panel-check-review">
        {/* The confirmation dialogs render outside this panel; the shared SheetContent keeps the drawer open when their buttons are clicked. */}
        {row && <DrawerBody key={row.key} row={row} isProd={isProd} canWrite={canWrite} canRead={canRead} staging={staging} onStage={onStage} onAction={onAction} />}
      </SheetContent>
    </Sheet>
  );
}

function DrawerBody({ row, isProd, canWrite, canRead, staging, onStage, onAction }: {
  row: WeekRow; isProd: boolean; canWrite: boolean; canRead: boolean; staging: boolean; onStage: (storeId: string) => void; onAction: (a: Action) => void;
}) {
  const c = row.candidate;
  const review = c?.review ?? null;
  const [editing, setEditing] = useState(false);
  const canEdit = !!review?.draft && !["check_created", "uncertain"].includes(review.state) && !review.check;
  const revert = useDraftEdit(review?.storeId ?? "", review?.editRevision ?? 0, CHECKS_KEY);
  const qbLabel = isProd ? "QuickBooks" : "sandbox";
  if (review?.external) return <div className="space-y-4 text-sm text-slate-300">
    <SheetHeader><SheetTitle>{row.storeName}</SheetTitle><SheetDescription>Previously paid outside Hub</SheetDescription></SheetHeader>
    <p>Reconciled {when(review.external.at)} by {review.external.by}</p><p>{review.external.reason}</p>
    <Link className="text-emerald-300" href={`/chipply/${review.storeId}`}>View fundraising check on store page</Link>
  </div>;

  return (
    <div className="space-y-4">
      <SheetHeader className="text-left pr-8">
        <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">Store detail</p>
        <SheetTitle className="text-lg font-bold text-white">{row.storeName}</SheetTitle>
        <SheetDescription asChild>
          <div className="text-xs text-slate-400 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <StatusPill r={row} />
              {row.eventId && <span>Sales ID {row.eventId}</span>}
              {row.organizationName && <span>· {row.organizationName}</span>}
            </div>
            <div>{review ? `Staged ${when(review.stagedAt)} by ${review.stagedBy}` : c ? "Not staged yet" : "No check review for this store"}</div>
          </div>
        </SheetDescription>
      </SheetHeader>

      <div className="flex gap-2 flex-wrap">
        {c && (
          <Button variant="outline" disabled={!c.eligible || staging || (!!review && ["vendor_created", "check_created", "uncertain"].includes(review.state))}
            onClick={() => onStage(c.storeId)} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-stage">
            {staging ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <RefreshCcw size={14} className="mr-1.5" />}
            {review ? "Re-stage draft" : "Stage draft"}
          </Button>
        )}
        {row.storePageId && (
          <Link href={`/chipply/${row.storePageId}`} className="inline-flex items-center gap-1 text-sm text-[#34d399] hover:underline self-center" data-testid="link-drawer-store">
            Open store page <ExternalLink size={12} />
          </Link>
        )}
      </div>

      {isProd && c && <ReportRefresh key={c.storeId} candidate={c} staging={staging} />}
      {review && <PayeeLookupPanel sourceHolds={c?.sourceHolds} review={review} qbLabel={qbLabel} canRead={canRead} />}

      {row.entry && (
        <div className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-xs text-slate-400 space-y-0.5" data-testid="panel-drawer-weekly">
          <p>Closed {day(row.entry.closedAt)}{row.entry.reopened ? " · reopened" : ""}{row.entry.closeEmails ? ` · ${row.entry.closeEmails} close email(s)` : ""}</p>
          {row.status === "waiting" && <p>Final on {day(row.finalOn)}{row.entry.restartReason ? ` · Restarted: ${row.entry.restartReason}` : ""}</p>}
          {!!row.entry.reasons?.length && <details className="text-slate-400">
            <summary className="cursor-pointer">Previous weekly evaluation · {row.entry.reasons.length} historical notes</summary>
            <p className="mt-1">These notes reflect the last weekly run. Reports and drafts may have changed since then.</p>
            <ul className="list-disc pl-4">{row.entry.reasons.map(r => <li key={r}>{r}</li>)}</ul>
          </details>}
        </div>
      )}

      {!c && <p className="text-sm text-slate-400">This store is in the weekly cycle but has no check candidate here. Open the store page to review its report and notes.</p>}
      {c && !c.eligible && !review && <p className="text-sm text-slate-400">Only stores manually labeled “Check ready” can be staged.</p>}
      {c && !review && c.sourceHolds.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 space-y-1">
          <p className="text-xs font-semibold text-amber-300 flex items-center gap-1.5"><AlertTriangle size={13} /> Source holds</p>
          {c.sourceHolds.map((h, i) => <p key={i} className="text-sm text-amber-100/90">• {h.message}</p>)}
        </div>
      )}

      {review && (
        <>
          {review.holds.length > 0 && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 space-y-1" data-testid="list-holds">
              <p className="text-xs font-semibold text-amber-300 flex items-center gap-1.5"><AlertTriangle size={13} /> Holds — nothing can be approved or written</p>
              {review.holds.map((h, i) => <p key={i} className="text-sm text-amber-100/90">• {h.message}</p>)}
            </div>
          )}

          {review.draft && <VendorMismatchPanel review={review} draft={review.draft} isProd={isProd} canEdit={canEdit} canChoose={canWrite} />}
          <AddressAcceptancePanel review={review} qbLabel={qbLabel === "sandbox" ? "sandbox" : "QuickBooks"} canChoose={canWrite} />

          <VendorChoicePanel review={review} qbLabel={qbLabel === "sandbox" ? "sandbox" : "QuickBooks"} canChoose={canWrite} />

          <DraftEditsSummary overrides={review.overrides ?? {}} notes={review.notes ?? []} canEdit={canEdit} busy={revert.isPending}
            onRevert={(f, note) => revert.mutate({ revert: [f], note })} />

          {review.draft && editing && canEdit ? (
            <DraftEditForm checkOnly={!!review.payeePick?.checkOnly} key={`${review.storeId}:${review.editRevision ?? 0}`} draft={review.draft} storeId={review.storeId}
              revision={review.editRevision ?? 0} invalidateKey={CHECKS_KEY} onClose={() => setEditing(false)} />
          ) : canEdit && (
            <div className="flex items-center gap-3 flex-wrap">
              <Button variant="outline" onClick={() => setEditing(true)} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-edit-draft">
                <Pencil size={14} className="mr-1.5" /> Edit draft
              </Button>
              <span className="text-xs text-slate-500">Payee, printed name, address, amount and printed memo. Changing these clears any approval; internal notes do not.</span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row gap-2 sm:flex-wrap">
            {review.state === "draft" && (
              <Button disabled={!canWrite} onClick={() => onAction("approve")} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-approve-draft">
                <ShieldCheck size={14} className="mr-1.5" /> Approve draft
              </Button>
            )}
            {review.state === "approved" && review.vendorPlan.kind === "create" && (
              <Button disabled={!canWrite} onClick={() => onAction("vendor")} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-create-vendor">
                Create {qbLabel} vendor…
              </Button>
            )}
            {(review.state === "vendor_created" || (review.state === "approved" && review.vendorPlan.kind === "reuse")) && (
              <Button disabled={!canWrite} onClick={() => onAction("check")} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-create-check">
                Create Print Later check…
              </Button>
            )}
            {review.state === "uncertain" && (
              <Button disabled={!canWrite} onClick={() => onAction("reconcile")} variant="outline" className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-reconcile">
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

          {review.draft ? <DraftDetails d={review.draft} review={review} /> : <p className="text-sm text-slate-400">No draft could be built from the source.</p>}

          <InternalNotesPanel storeId={review.storeId} notes={review.notes ?? []} audit={review.audit ?? []} invalidateKey={CHECKS_KEY} />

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
  );
}

function DraftDetails({ d, review }: { d: Draft; review: Review }) {
  const st = STATE_LABEL[review.state];
  const field = (label: string, value: React.ReactNode) => (
    <div className="min-w-0"><p className="text-[11px] font-semibold text-slate-500">{label}</p><div className="text-sm text-slate-200 mt-0.5 break-words">{value}</div></div>
  );
  return (
    <div className="grid grid-cols-1 gap-4">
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
          {field("Printed on check", review.vendorPlan.kind === "reuse" && review.vendorPlan.printsAs && review.vendorPlan.printsAs !== d.printOnCheckName
            ? <><span className="font-semibold">{review.vendorPlan.printsAs}</span><div className="text-xs text-slate-500">From the existing vendor (draft says “{d.printOnCheckName}”)</div></>
            : d.printOnCheckName)}
          {field(review.payeePick?.checkOnly ? "Mailing address · check only" : "Mailing address", <>{addressLines(d.mailingAddress).map((l, i) => <div key={i}>{l}</div>)}</>)}
          {field("Payee source", d.payeeSource === "chipply_notes" ? "Chipply notes" : d.payeeSource === "staff_override" ? "Edited by staff"
            : d.payeeSource === "qb_check_history" ? "Picked by an admin from QuickBooks check history" : "Verified prior check")}
          {field("Printed memo", d.memo)}
          {field("Bank account", d.bankAccountName)}
          {field("Expense account", d.expenseAccountName)}
          {field("Vendor", review.vendorPlan.kind === "reuse" ? review.vendorPlan.printsAs ? `Existing vendor chosen by an admin (${review.vendorPlan.displayName})` : `Reuse exact match (${review.vendorPlan.displayName})`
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
