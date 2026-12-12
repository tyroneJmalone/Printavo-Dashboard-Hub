import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { Layers, Loader2, Mail } from "lucide-react";
import { fmtMoney } from "../ChipplyStores";

/**
 * Batch submission of already-approved drafts to the QuickBooks SANDBOX and
 * the resulting batch records. The summary email is a development preview:
 * the exact message is stored and shown here; nothing is sent.
 */
type Status = "queued" | "held" | "failed" | "unconfirmed";
export type Batch = {
  id: string; submittedAt: string; submittedBy: string; completedAt: string | null; state: "running" | "complete";
  items: Array<{ storeId: string; storeName: string; eventId: string | null; amount: string | null; status: Status; checkId: string | null; verifiedAmount: string | null; detail: string }>;
  notification: null | { to: string; state: "claimed" | "previewed" | "sent" | "unconfirmed"; mode: "preview" | "live"; message: { to: string; subject: string; text: string } | null };
};
export type BatchCandidate = { storeId: string; storeName: string; amount: string; approvedHash: string };

const STATUS: Record<Status, { text: string; cls: string }> = {
  queued: { text: "Queued — Print Later (confirmed)", cls: "bg-[#059669]/10 text-[#34d399] border-[#059669]/30" },
  held: { text: "Held — not submitted", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
  failed: { text: "Failed — rejected", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
  unconfirmed: { text: "Reconciliation needed", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
};
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" });
const newRequestId = () => (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, "");

export function ChipplyCheckBatches({ base, invalidateKey, ready, canWrite }: {
  base: string; invalidateKey: readonly unknown[]; ready: BatchCandidate[]; canWrite: boolean;
}) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const focus = new URLSearchParams(window.location.search).get("batch");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [requestId, setRequestId] = useState(newRequestId);
  const batches = useQuery({ queryKey: [...invalidateKey, "batches"], queryFn: () => customFetch<{ batches: Batch[] }>(`${base}/batches`), refetchOnMount: "always" });
  const chosen = ready.filter(r => picked.has(r.storeId));
  const submit = useMutation({
    mutationFn: () => customFetch<Batch>(`${base}/batches`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, items: chosen.map(c => ({ storeId: c.storeId, approvedHash: c.approvedHash })) }) }),
    onSuccess: (b) => {
      const n = b.items.filter(i => i.status === "queued").length;
      toast({ title: `Batch ${b.id} recorded`, description: `${n} of ${b.items.length} confirmed in QuickBooks sandbox. Summary email preview saved.` });
      setPicked(new Set()); setRequestId(newRequestId());
      cache.invalidateQueries({ queryKey: invalidateKey });
    },
    onError: (e: unknown) => {
      const body = (e as { data?: { error?: string } })?.data;
      toast({ title: "Batch not submitted", description: body?.error ?? "Request failed", variant: "destructive" });
      cache.invalidateQueries({ queryKey: invalidateKey });
    },
    onSettled: () => setConfirming(false),
  });

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-4" data-testid="panel-check-batches">
      <div>
        <h2 className="text-sm font-semibold text-white flex items-center gap-2"><Layers size={15} className="text-[#059669]" /> Approved batches</h2>
        <p className="text-xs text-slate-400 mt-0.5">
          Submits approved drafts (vendor already confirmed) to the QuickBooks sandbox as Print Later checks. A check counts as queued only after QuickBooks confirms it by read-back; nothing is printed or paid. Ambiguous results show “Reconciliation needed” and are never retried. One summary email per batch goes to the shared info@ inbox only, with counts and totals but no names, addresses or notes — in development it is a stored preview and is not sent.
        </p>
      </div>
      {ready.length > 0 ? (
        <div className="space-y-2">
          {ready.map(r => (
            <label key={r.storeId} className="flex items-center gap-2 text-sm text-slate-200" data-testid={`batch-pick-${r.storeId}`}>
              <input type="checkbox" checked={picked.has(r.storeId)} onChange={e => setPicked(p => { const n = new Set(p); if (e.target.checked) n.add(r.storeId); else n.delete(r.storeId); return n; })} />
              {r.storeName} · {fmtMoney(r.amount)}
            </label>
          ))}
          <Button size="sm" disabled={!chosen.length || !canWrite || submit.isPending} onClick={() => setConfirming(true)} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-submit-batch">
            Submit {chosen.length || ""} approved check{chosen.length === 1 ? "" : "s"} as a batch
          </Button>
          {!canWrite && <p className="text-xs text-slate-500">Sandbox writes are off or the sandbox is not connected.</p>}
        </div>
      ) : <p className="text-xs text-slate-500">No approved drafts with a confirmed vendor are waiting.</p>}

      {batches.isLoading ? <div className="text-slate-400 text-sm flex items-center"><Loader2 size={14} className="animate-spin mr-2" /> Loading batches…</div>
        : batches.isError ? <p className="text-sm text-red-300">Could not load batches.</p>
        : (batches.data?.batches ?? []).map(b => (
          <details key={b.id} open={focus === b.id} className={`rounded-lg border ${focus === b.id ? "border-[#059669]/50" : "border-slate-800"} p-3`} data-testid={`batch-${b.id}`}>
            <summary className="cursor-pointer text-sm text-slate-200">
              <span className="font-semibold">{b.id}</span> · {when(b.submittedAt)} · {b.submittedBy} · {(["queued", "held", "failed", "unconfirmed"] as Status[]).map(s => {
                const n = b.items.filter(i => i.status === s).length; return n ? `${n} ${s === "unconfirmed" ? "need reconcile" : s}` : null;
              }).filter(Boolean).join(", ")}{b.state === "running" ? " · in progress" : ""}
            </summary>
            <ul className="mt-2 space-y-1.5">
              {b.items.map(i => (
                <li key={i.storeId} className="text-sm flex items-start gap-2 flex-wrap">
                  <span className={`text-[11px] border rounded px-1.5 py-0.5 ${STATUS[i.status].cls}`}>{STATUS[i.status].text}</span>
                  <span className="text-slate-200">{i.storeName}</span>
                  <span className="text-slate-400">{fmtMoney(i.status === "queued" ? i.verifiedAmount ?? "0" : i.amount ?? "0")}</span>
                  {i.checkId && <span className="text-xs text-slate-500">sandbox check {i.checkId}</span>}
                  <span className="text-xs text-slate-500 w-full">{i.detail}</span>
                </li>
              ))}
            </ul>
            {b.notification?.message && (
              <div className="mt-3 rounded border border-slate-800 bg-slate-950 p-2">
                <p className="text-xs text-slate-400 flex items-center gap-1.5"><Mail size={12} />
                  Summary email {b.notification.mode === "preview" ? "preview (not sent)" : b.notification.state} · to {b.notification.to} only</p>
                <p className="text-xs text-slate-200 mt-1 font-semibold">{b.notification.message.subject}</p>
                <pre className="text-xs text-slate-300 whitespace-pre-wrap mt-1">{b.notification.message.text}</pre>
              </div>
            )}
          </details>
        ))}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent className="bg-slate-900 border-slate-700">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-white">Submit {chosen.length} approved check{chosen.length === 1 ? "" : "s"} to the QuickBooks sandbox?</AlertDialogTitle>
            <AlertDialogDescription className="text-slate-400">
              Each check is created once as Print Later in the sandbox company. Drafts whose approval changed are held, not submitted. A summary email preview for the info@ inbox is stored; nothing is sent.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="border-slate-700 text-slate-300">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={(e) => { e.preventDefault(); submit.mutate(); }} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-confirm-batch">
              {submit.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />} Submit batch
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
