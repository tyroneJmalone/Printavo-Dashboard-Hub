import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Layers, Loader2, Mail } from "lucide-react";
import { fmtMoney } from "../ChipplyStores";

/**
 * Batch history: every one-click approval batch (and older approved-check
 * batches) with per-store results and the summary email that was produced.
 * New batches are started from the This week card (Approve & queue).
 */
type Status = "queued" | "held" | "failed" | "unconfirmed";
export type Batch = {
  id: string; submittedAt: string; submittedBy: string; completedAt: string | null; state: "running" | "complete";
  kind?: "approved_checks" | "approve_and_queue";
  items: Array<{ storeId: string; storeName: string; eventId: string | null; amount: string | null; status: Status; checkId: string | null; verifiedAmount: string | null; detail: string;
    vendorId?: string | null; vendorCreated?: boolean }>;
  notification: null | { to: string; state: "claimed" | "previewed" | "sent" | "unconfirmed"; mode: "preview" | "live"; message: { to: string; subject: string; text: string } | null };
};

const STATUS: Record<Status, { text: string; cls: string }> = {
  queued: { text: "Queued — Print Later (confirmed)", cls: "bg-[#059669]/10 text-[#34d399] border-[#059669]/30" },
  held: { text: "Held — not submitted", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
  failed: { text: "Failed — rejected", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
  unconfirmed: { text: "Reconciliation needed", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
};
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" });

export function ChipplyCheckBatches({ base, invalidateKey }: { base: string; invalidateKey: readonly unknown[] }) {
  const focus = new URLSearchParams(window.location.search).get("batch");
  const batches = useQuery({ queryKey: [...invalidateKey, "batches"], queryFn: () => customFetch<{ batches: Batch[] }>(`${base}/batches`), refetchOnMount: "always" });

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-4" data-testid="panel-check-batches">
      <div>
        <h2 className="text-sm font-semibold text-white flex items-center gap-2"><Layers size={15} className="text-[#059669]" /> Batch history</h2>
        <p className="text-xs text-slate-400 mt-0.5">
          Start a batch with Approve & queue on the This week card. A check counts as queued only after QuickBooks confirms it by read-back; nothing is printed or paid. Ambiguous results show “Reconciliation needed” and are never retried. One summary email per batch goes to the shared info@ inbox only, with counts and totals but no names, addresses or notes{import.meta.env.DEV ? " — in development it is a stored preview and is not sent" : ""}.
        </p>
      </div>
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
                  {i.checkId && <span className="text-xs text-slate-500">check {i.checkId}</span>}
                  {i.vendorCreated && <span className="text-xs text-sky-300">new vendor {i.vendorId ?? ""}</span>}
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

    </div>
  );
}
