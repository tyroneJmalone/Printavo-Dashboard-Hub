import { RefreshCw } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { getGetNeedsOrderingQueryKey, useRefreshNeedsOrderingOrder } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";

function checkedLabel(iso: string | null | undefined): string {
  if (!iso) return "Not checked yet";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Not checked yet";
  return `Checked ${d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
}

/** Re-reads one invoice from Printavo (read only) and reloads the queue. */
export function RefreshInvoiceButton({ orderId, visualId, detailSyncedAt }: {
  orderId: string; visualId: string | number; detailSyncedAt?: string | null;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const refresh = useRefreshNeedsOrderingOrder({
    mutation: {
      onSuccess: (result) => {
        queryClient.invalidateQueries({ queryKey: getGetNeedsOrderingQueryKey() });
        toast({
          title: result.changed ? `Invoice #${visualId} updated from Printavo` : `Invoice #${visualId} is already current`,
          description: result.needOrderingLines === 0
            ? "No lines on this invoice need ordering any more, so it will leave the queue."
            : `${result.needOrderingLines} line${result.needOrderingLines === 1 ? "" : "s"} still need ordering.`,
        });
      },
      onError: (err: unknown) => {
        const message = (err as { data?: { error?: string } })?.data?.error;
        toast({ variant: "destructive", title: `Could not refresh #${visualId}`, description: message ?? "Printavo could not be reached. Try again shortly." });
      },
    },
  });
  return (
    <div className="flex flex-col items-end gap-0.5">
      <button
        type="button"
        onClick={() => refresh.mutate({ orderId })}
        disabled={refresh.isPending}
        className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-300 hover:bg-slate-700 hover:text-white disabled:opacity-60"
        title="Re-read this invoice's line items from Printavo now"
        data-testid={`button-refresh-invoice-${orderId}`}
      >
        <RefreshCw size={12} className={refresh.isPending ? "animate-spin" : ""} aria-hidden="true" />
        {refresh.isPending ? "Refreshing…" : "Refresh from Printavo"}
      </button>
      <span className="text-[10px] text-slate-500">{checkedLabel(detailSyncedAt)}</span>
    </div>
  );
}
