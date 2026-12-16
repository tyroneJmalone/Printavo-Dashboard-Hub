import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { Loader2, UserPlus } from "lucide-react";
import { fmtMoney } from "../ChipplyStores";
import { addressLines, CHECKS_BASE as base, CHECKS_KEY as KEY, when, type Address } from "./chipplyCheckTypes";
import { ReconcileUnconfirmed, type Batch } from "./ChipplyCheckBatches";
import type { WeekRow } from "./ChipplyChecksThisWeek";

/**
 * One-click weekly approval on the This week card. Step 1 asks the server for a
 * fresh read of the drafts and QuickBooks; the dialog shows exactly what will be
 * written (and every NEW vendor). Step 2 uses that single-use confirmation once:
 * per store, approve → new vendor if shown → Print Later check, each read back.
 */
export type BatchConfirmation = {
  id: string; environment: "sandbox" | "production"; issuedAt: string; expiresAt: string;
  companyName: string; bankAccountName: string; expenseAccountName: string; totalAmount: string; newVendorCount: number;
  items: Array<{ storeId: string; storeName: string; eventId: string | null; payeeName: string; printOnCheckName: string; amount: string; mailingAddress: Address;
    vendor: { kind: "reuse"; vendorId: string; displayName: string } | { kind: "create"; displayName: string } }>;
  excluded: Array<{ storeId: string; storeName: string; reason: string }>;
};

/** The draft hash the admin is looking at for a selectable row, or null when the row cannot be approved in a batch. */
export function reviewedHash(r: WeekRow): string | null {
  const c = r.candidate;
  if (!c || (r.status !== "ready" && r.status !== "approved")) return null;
  const rv = c.review;
  if (rv && (rv.state === "approved" || rv.state === "vendor_created")) return rv.check ? null : rv.approvedHash;
  if (rv) return rv.state === "draft" && !rv.holds.length ? rv.draftHash : null;
  return c.eligible && !c.sourceHolds.length ? c.draftHash ?? null : null;
}

export const WRITE_IN_PROGRESS = "A QuickBooks write is in progress for this store.";

/** True when staff edits are layered on this row's draft (the one-click hash then binds the edited version). */
export const isEdited = (r: WeekRow) => !!r.candidate?.review?.draft?.editedFields?.length;

/**
 * Short reason a row has no one-click checkbox, or null when it is selectable
 * (or already written, where the status says it all). Mirrors reviewedHash.
 */
export function notSelectableReason(r: WeekRow): string | null {
  if (reviewedHash(r) || r.status === "queued") return null;
  const c = r.candidate, rv = c?.review ?? null;
  const edited = isEdited(r);
  const hold = (m: string | undefined) => m ? (m.length > 90 ? `${m.slice(0, 87)}…` : m) : null;
  if (r.status === "reconcile" || rv?.state === "uncertain") return "Unresolved QuickBooks write — reconcile first.";
  if (r.reasons.includes(WRITE_IN_PROGRESS)) return "QuickBooks write in progress — wait for its result.";
  if (r.status === "waiting") return "Report not final yet.";
  if (!c) return "No Hub draft for this store — open it for details.";
  if (rv?.state === "stopped_changed") return `${edited ? "Edited after approval" : "Changed after approval"} — re-stage and approve in the store.`;
  if (rv?.state === "held") return `${edited ? "Edited draft held" : "Held"}: ${hold(rv.holds[0]?.message) ?? "open the store for details."}`;
  if (!rv && c.sourceHolds.length) return `Held: ${hold(c.sourceHolds[0].message)}`;
  if (!c.eligible && !rv) return "Not labeled “Check ready”.";
  if (r.status === "attention") {
    const first = hold(rv?.holds[0]?.message ?? r.reasons[0]);
    return `${edited ? "Edited draft held" : "Held in the weekly run"}${first ? `: ${first}` : " — open the store for details."}`;
  }
  if (rv && (rv.state === "approved" || rv.state === "vendor_created") && !rv.approvedHash) return "Approval record is incomplete — open the store.";
  if (!rv && !c.draftHash) return "No draft could be built — open the store.";
  return "Open the store to review.";
}

const newRequestId = () => (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, "");
const errText = (e: unknown) => (e as { data?: { error?: string } })?.data?.error ?? (e instanceof Error ? e.message : "Request failed");

export const RESULT_STYLE: Record<Batch["items"][number]["status"], { text: string; cls: string }> = {
  queued: { text: "Queued", cls: "bg-[#059669]/10 text-[#34d399] border-[#059669]/30" },
  held: { text: "Held — nothing written", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
  failed: { text: "Failed — rejected", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
  unconfirmed: { text: "Needs reconciliation", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
};

export function ApproveAndQueue({ chosen, total, isProd, blockedReason, onDone }: {
  chosen: WeekRow[]; total: number; isProd: boolean; blockedReason: string | null; onDone: (b: Batch) => void;
}) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [conf, setConf] = useState<BatchConfirmation | null>(null);
  const [requestId, setRequestId] = useState(newRequestId);
  const prepare = useMutation({
    mutationFn: () => customFetch<BatchConfirmation>(`${base}/batches/approval`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: chosen.map(r => ({ storeId: r.candidate!.storeId, draftHash: reviewedHash(r) })) }) }),
    onSuccess: (c) => { setRequestId(newRequestId()); setConf(c); },
    onError: (e) => { toast({ title: "Could not prepare the approval", description: errText(e), variant: "destructive" }); cache.invalidateQueries({ queryKey: KEY }); },
  });
  const execute = useMutation({
    mutationFn: () => customFetch<Batch>(`${base}/batches/approval/confirm`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, confirmationId: conf!.id }) }),
    onSuccess: (b) => {
      const n = b.items.filter(i => i.status === "queued").length;
      const attention = b.items.length - n;
      toast({ title: `${n} check${n === 1 ? "" : "s"} queued in ${isProd ? "QuickBooks" : "the sandbox"}`, description: attention ? `${attention} not queued — see the results below.` : "Print Later only. Nothing was printed, mailed or paid." });
      onDone(b);
    },
    onError: (e) => toast({ title: "Batch not run", description: errText(e), variant: "destructive" }),
    onSettled: () => { setConf(null); cache.invalidateQueries({ queryKey: KEY }); },
  });

  const n = chosen.length;
  return (
    <>
      <div className="flex flex-col items-end gap-1">
        <Button size="sm" disabled={!n || !!blockedReason || prepare.isPending} onClick={() => prepare.mutate()}
          className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-approve-queue">
          {prepare.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />}
          Approve & queue {n} check{n === 1 ? "" : "s"} ({fmtMoney(total.toFixed(2))})
        </Button>
        {blockedReason && <p className="text-xs text-slate-500 max-w-xs text-right" data-testid="text-approve-blocked">{blockedReason}</p>}
      </div>

      <AlertDialog open={!!conf} onOpenChange={(o) => !o && !execute.isPending && setConf(null)}>
        <AlertDialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {conf?.items.length ? `Approve and queue ${conf.items.length} check${conf.items.length === 1 ? "" : "s"} (${fmtMoney(conf.totalAmount)}) in ${isProd ? "the live QuickBooks company" : "the QuickBooks sandbox"}?` : "Nothing can be queued"}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              {conf ? (
                <div className="space-y-3 text-sm">
                  {conf.items.length > 0 && (
                    <dl className={`rounded-md border ${isProd ? "border-red-500/30" : "border-slate-700"} bg-slate-900 px-3 py-2 text-slate-200 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1`} data-testid="panel-batch-confirmation">
                      <dt className="text-slate-400">Company</dt><dd className="font-semibold">{conf.companyName}</dd>
                      <dt className="text-slate-400">Bank account</dt><dd>{conf.bankAccountName}</dd>
                      <dt className="text-slate-400">Expense account</dt><dd>{conf.expenseAccountName}</dd>
                    </dl>
                  )}
                  {conf.newVendorCount > 0 && (
                    <p className="rounded-md border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-sky-200 flex items-start gap-1.5" data-testid="text-new-vendors">
                      <UserPlus size={14} className="mt-0.5 shrink-0" /> {conf.newVendorCount} new vendor{conf.newVendorCount === 1 ? "" : "s"} will be created in QuickBooks as part of this approval (marked below).
                    </p>
                  )}
                  <ul className="divide-y divide-slate-800 rounded-md border border-slate-800">
                    {conf.items.map(i => (
                      <li key={i.storeId} className="px-3 py-2 text-slate-200" data-testid={`confirm-item-${i.storeId}`}>
                        <div className="flex items-start justify-between gap-3">
                          <span className="font-semibold">{i.payeeName}</span>
                          <span className="font-semibold whitespace-nowrap">{fmtMoney(i.amount)}</span>
                        </div>
                        <div className="text-xs text-slate-400">{i.storeName}{i.eventId ? ` · Sales ID ${i.eventId}` : ""}</div>
                        {i.printOnCheckName !== i.payeeName && <div className="text-xs">Printed name: {i.printOnCheckName}</div>}
                        <div className="text-xs text-slate-300">{addressLines(i.mailingAddress).join(", ")}</div>
                        <div className="text-xs mt-0.5">
                          {i.vendor.kind === "create"
                            ? <span className="inline-flex items-center gap-1 text-sky-300 font-semibold" data-testid={`badge-new-vendor-${i.storeId}`}><UserPlus size={11} /> New vendor “{i.vendor.displayName}” will be created</span>
                            : <span className="text-slate-500">Existing vendor “{i.vendor.displayName}” (#{i.vendor.vendorId})</span>}
                        </div>
                      </li>
                    ))}
                  </ul>
                  {conf.excluded.length > 0 && (
                    <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2" data-testid="panel-batch-excluded">
                      <p className="text-amber-300 font-semibold text-xs">Skipped — nothing will be written for these</p>
                      <ul className="mt-1 space-y-1">
                        {conf.excluded.map(x => <li key={x.storeId} className="text-xs text-amber-100/90"><span className="font-semibold">{x.storeName}</span>: {x.reason}</li>)}
                      </ul>
                    </div>
                  )}
                  {conf.items.length > 0 && (
                    <p className="text-slate-400">
                      Each draft is checked again against what you see here. Any change holds that store without writing it. Checks are Print Later only; nothing is printed, mailed or paid.
                      This confirmation expires at {when(conf.expiresAt)} and works once.
                    </p>
                  )}
                </div>
              ) : <div />}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={execute.isPending}>{conf?.items.length ? "Cancel" : "Close"}</AlertDialogCancel>
            {!!conf?.items.length && (
              <AlertDialogAction disabled={execute.isPending} onClick={(e) => { e.preventDefault(); execute.mutate(); }}
                className={`${isProd ? "bg-red-600 hover:bg-red-700" : "bg-[#059669] hover:bg-[#047857]"} text-white`} data-testid="button-confirm-approve-queue">
                {execute.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />}
                Approve & write {conf.items.length} check{conf.items.length === 1 ? "" : "s"}
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Inline per-store outcome of the latest one-click batch. */
export function BatchResults({ batch, onClose, onUpdated }: { batch: Batch; onClose: () => void; onUpdated?: (b: Batch) => void }) {
  return (
    <div className="px-4 py-3 border-b border-slate-800 bg-slate-950/40" data-testid="panel-batch-results">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-white">Batch {batch.id} results</p>
        <button type="button" onClick={onClose} className="text-xs text-slate-400 hover:text-white">Dismiss</button>
      </div>
      <ul className="mt-2 space-y-1.5">
        {batch.items.map(i => (
          <li key={i.storeId} className="text-sm flex items-start gap-2 flex-wrap" data-testid={`result-${i.storeId}`}>
            <span className={`text-[11px] border rounded px-1.5 py-0.5 ${RESULT_STYLE[i.status].cls}`}>{RESULT_STYLE[i.status].text}</span>
            <span className="text-slate-200">{i.storeName}</span>
            <span className="text-slate-400">{fmtMoney(i.status === "queued" ? i.verifiedAmount : i.amount)}</span>
            {i.checkId && <span className="text-xs text-slate-500">Check #{i.checkId}</span>}
            {i.vendorCreated && <span className="text-xs text-sky-300">New vendor {i.vendorId ?? ""}</span>}
            <span className="text-xs text-slate-500 w-full">{i.detail}</span>
          </li>
        ))}
      </ul>
      <ReconcileUnconfirmed batch={batch} onUpdated={onUpdated} />
    </div>
  );
}
