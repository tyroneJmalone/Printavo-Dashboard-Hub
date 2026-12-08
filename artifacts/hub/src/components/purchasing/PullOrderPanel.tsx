import { useState } from "react";
import { DownloadCloud, Loader2, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetNeedsOrderingQueryKey,
  usePullNeedsOrderingOrder,
  type PullNeedsOrderingOrderResult,
} from "@workspace/api-client-react";

const STATUS_LABELS: Record<string, string> = {
  need_ordering: "Need ordering",
  attached_to_po: "Attached to PO",
  ordered: "Ordered",
  arrived: "Arrived",
  partially_received: "Partially received",
  received: "Received",
  in: "In",
};

function goodsLabel(status: string | null): string {
  return status ? STATUS_LABELS[status] ?? status : "No goods status";
}

/**
 * Pull one invoice or quote from Printavo by number so a hot item can be
 * ordered without waiting for the regular refresh. Reads only.
 */
export function PullOrderPanel({ onShowInQueue }: { onShowInQueue: (visualId: string) => void }) {
  const queryClient = useQueryClient();
  const [number, setNumber] = useState("");
  const [result, setResult] = useState<PullNeedsOrderingOrderResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const pull = usePullNeedsOrderingOrder({
    mutation: {
      onSuccess: (data) => {
        setResult(data);
        setErrorText(null);
        queryClient.invalidateQueries({ queryKey: getGetNeedsOrderingQueryKey() });
      },
      onError: (err: unknown) => {
        setResult(null);
        setErrorText((err as { data?: { error?: string } })?.data?.error ?? "Could not reach Printavo. Try again shortly.");
      },
    },
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const value = number.trim();
    if (!value || pull.isPending) return;
    pull.mutate({ data: { visualId: value } });
  };

  return (
    <div className="mt-3 rounded-lg border border-slate-800 bg-slate-900/50 p-3">
      <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
        <label htmlFor="pull-order-number" className="text-xs font-semibold text-slate-300">
          Pull an invoice or quote from Printavo
        </label>
        <input
          id="pull-order-number"
          type="text"
          inputMode="numeric"
          placeholder="e.g. 23416"
          value={number}
          onChange={(e) => setNumber(e.target.value)}
          className="w-32 bg-slate-900 border border-slate-700 rounded-md px-3 py-1.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#10b981] focus:ring-1 focus:ring-[#10b981]"
          data-testid="input-pull-order"
        />
        <button
          type="submit"
          disabled={pull.isPending || !number.trim()}
          className="inline-flex items-center gap-1.5 rounded-md bg-[#10b981] px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-[#0ea472] disabled:opacity-50"
          data-testid="button-pull-order"
        >
          {pull.isPending ? <Loader2 size={13} className="animate-spin" /> : <DownloadCloud size={13} />}
          {pull.isPending ? "Pulling…" : "Pull now"}
        </button>
        <span className="text-[11px] text-slate-500">Reads the order and its line items from Printavo right now. Nothing in Printavo is changed.</span>
      </form>

      {errorText && <div className="mt-2 text-xs text-red-400" role="status">{errorText}</div>}

      {result && (
        <div className="mt-3 rounded-md border border-slate-700 bg-slate-950/40" data-testid="pulled-order-result">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3 py-2">
            <div className="text-sm text-white">
              <span className="font-bold">{result.orderType === "quote" ? "Quote" : "Invoice"} #{result.visualId}</span>
              <span className="text-slate-400"> · {result.customerCompany || "—"} · {result.nickname || "—"}</span>
            </div>
            <div className="flex items-center gap-2">
              {result.needOrderingLines > 0 && (
                <button
                  type="button"
                  onClick={() => onShowInQueue(result.visualId)}
                  className="rounded border border-[#10b981]/60 px-2 py-1 text-[11px] font-semibold text-[#10b981] hover:bg-[#10b981]/10"
                >
                  Show in queue
                </button>
              )}
              <button type="button" onClick={() => setResult(null)} className="text-slate-500 hover:text-white" aria-label="Close pulled order">
                <X size={14} />
              </button>
            </div>
          </div>
          <div className="px-3 py-2 text-xs text-slate-300">
            {result.lines.length === 0
              ? "This order has no line items in Printavo."
              : result.needOrderingLines > 0
                ? `${result.needOrderingLines} line${result.needOrderingLines === 1 ? " is" : "s are"} marked Need ordering and now in the queue.`
                : "No lines are marked Need ordering, so nothing was added to the queue. To order one, set its Goods Status to Need Ordering in Printavo, then pull again."}
          </div>
          {result.lines.length > 0 && (
            <table className="w-full text-xs">
              <tbody className="divide-y divide-slate-800">
                {result.lines.map((line) => (
                  <tr key={line.id}>
                    <td className="px-3 py-1.5 font-semibold text-white">{line.itemNumber || "No style"}</td>
                    <td className="px-3 py-1.5 text-slate-300">{line.color || "—"}</td>
                    <td className="px-3 py-1.5 text-slate-400">{line.description || ""}</td>
                    <td className="px-3 py-1.5 text-right text-slate-300">{line.items} pcs</td>
                    <td className={`px-3 py-1.5 text-right font-semibold ${line.productStatus === "need_ordering" ? "text-[#10b981]" : "text-slate-500"}`}>
                      {goodsLabel(line.productStatus)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
