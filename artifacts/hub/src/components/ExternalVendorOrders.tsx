import { useState } from "react";
import { PrintavoOrderLink } from "@/components/PrintavoOrderLink";
import {
  useListExternalVendorOrders,
  getListExternalVendorOrdersQueryKey,
  useImportExternalVendorOrders,
  useRefreshExternalVendorOrder,
  refreshExternalVendorOrder,
  useGetExternalVendorImportStatus,
  getGetExternalVendorImportStatusQueryKey,
  type ExternalVendorImportRun,
  type ExternalVendorImportStatus,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { ChevronDown, ChevronRight, Download, ExternalLink, Loader2, RefreshCw, AlertTriangle } from "lucide-react";

const VENDOR_LABELS: Record<string, string> = { sanmar: "SanMar", ss: "S&S" };

function apiError(err: unknown): string | undefined {
  return err && typeof err === "object" && "data" in err
    ? (err as { data?: { error?: string } }).data?.error
    : undefined;
}

function trackingUrl(carrier: string | null, n: string): string {
  const c = (carrier ?? "").toLowerCase();
  if (c.includes("fedex")) return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(n)}`;
  if (c.includes("usps")) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(n)}`;
  return `https://www.ups.com/track?tracknum=${encodeURIComponent(n)}`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " " +
    d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function orderDate(iso: string | null): string {
  const date = iso?.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
  if (!date) return "Not provided by vendor";
  const value = new Date(`${date}T12:00:00Z`);
  return Number.isFinite(value.getTime())
    ? value.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
    : "Not provided by vendor";
}

export function ExternalVendorOrders() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [open, setOpen] = useState(true);
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null);
  const [bulkOutcomes, setBulkOutcomes] = useState<string[]>([]);

  const { data, isLoading, isError, error, refetch, isFetching } = useListExternalVendorOrders({
    query: { queryKey: getListExternalVendorOrdersQueryKey(), staleTime: 30_000, refetchOnWindowFocus: true },
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: getListExternalVendorOrdersQueryKey() });
  const importStatus = useGetExternalVendorImportStatus({
    query: {
      queryKey: getGetExternalVendorImportStatusQueryKey(),
      refetchOnWindowFocus: true,
      // Keep polling while a run (possibly started by someone else, or before
      // this page was left) is still in progress on the server.
      refetchInterval: (q) => (q.state.data?.running ? 5_000 : false),
    },
  });
  const invalidateStatus = () => queryClient.invalidateQueries({ queryKey: getGetExternalVendorImportStatusQueryKey() });

  const importOrders = useImportExternalVendorOrders({
    mutation: {
      onMutate: () => { setTimeout(() => { void invalidateStatus(); }, 500); },
      onSettled: () => { void invalidateStatus(); },
      onSuccess: (r) => {
        invalidate();
        toast({
          title: r.status === "succeeded" ? "Import finished" : r.status === "failed" ? "Import failed" : "Import finished with errors",
          description: `${r.imported} new · ${r.updated} updated · ${r.skippedHub} already in Hub`,
          variant: r.status === "succeeded" ? undefined : "destructive",
        });
      },
      onError: (err) => toast({ title: "Import failed", description: apiError(err) ?? "Request failed", variant: "destructive" }),
    },
  });

  const refreshOne = useRefreshExternalVendorOrder({
    mutation: {
      onSuccess: (o) => { invalidate(); toast({ title: "Vendor status checked", description: `PO ${o.poNumber}${o.vendorStatus ? ` · ${o.vendorStatus}` : ""}` }); },
      onError: (err) => toast({ title: "Vendor check failed", description: apiError(err) ?? "Request failed", variant: "destructive" }),
    },
  });

  const orders = data ?? [];
  const active = orders.filter((o) => !o.terminal);

  const refreshAll = async () => {
    if (!active.length || bulk) return;
    const out: string[] = [];
    setBulkOutcomes([]);
    setBulk({ done: 0, total: active.length });
    try {
      for (const [i, o] of active.entries()) {
        try {
          const r = await refreshExternalVendorOrder(o.id);
          out.push(`PO ${o.poNumber} · ${r.vendorStatus ?? "no vendor status"}${r.terminal ? " · finished" : ""}`);
        } catch (err) {
          out.push(`PO ${o.poNumber} · failed — ${apiError(err) ?? (err instanceof Error ? err.message : "Request failed")}`);
        }
        setBulkOutcomes([...out]);
        setBulk({ done: i + 1, total: active.length });
      }
      toast({ title: "External checks finished", description: `${active.length} active records checked.` });
    } finally {
      setBulk(null);
      invalidate();
    }
  };

  return (
    <section className="mt-6 rounded-lg border border-slate-800 bg-slate-950/40" data-testid="section-external-orders">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <button type="button" onClick={() => setOpen((v) => !v)} className="flex items-center gap-2 text-left" data-testid="button-toggle-external">
          {open ? <ChevronDown className="w-4 h-4 text-slate-400" /> : <ChevronRight className="w-4 h-4 text-slate-400" />}
          <span className="text-[15px] font-semibold text-slate-100">Placed outside Hub</span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">{orders.length}</span>
          <span className="text-[12px] text-slate-500">Read-only vendor records · no Hub purchasing actions</span>
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => { void refreshAll(); }}
            disabled={!!bulk || active.length === 0 || refreshOne.isPending}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-md text-[13px] font-medium text-slate-300 border border-slate-700 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed"
            data-testid="button-refresh-external-active"
          >
            {bulk ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            {bulk ? `Checking ${bulk.done}/${bulk.total}` : `Refresh active (${active.length})`}
          </button>
          <button
            type="button"
            onClick={() => importOrders.mutate()}
            disabled={importOrders.isPending || !!bulk || !!importStatus.data?.running}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-md text-[13px] font-medium bg-[#059669]/10 text-[#10b981] border border-[#059669]/30 hover:bg-[#059669]/20 disabled:opacity-40 disabled:cursor-not-allowed"
            data-testid="button-import-external"
          >
            {importOrders.isPending || importStatus.data?.running ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
            {importStatus.data?.running ? "Import running…" : importStatus.data?.retryNeeded ? "Retry import (last 7 days)" : "Import last 7 days"}
          </button>
        </div>
      </div>

      {open && (
        <div className="border-t border-slate-800 px-4 py-4">
          <div className="mb-4 grid gap-2 text-[12px] text-slate-400 md:grid-cols-2">
            <div className="rounded border border-slate-800 bg-slate-900/60 p-3">
              <div className="font-semibold text-slate-200">S&amp;S · placed date</div>
              Imports orders S&amp;S reports as placed in the last seven days.
            </div>
            <div className="rounded border border-slate-800 bg-slate-900/60 p-3">
              <div className="font-semibold text-slate-200">SanMar · status-updated date</div>
              SanMar only reports when an order's status last changed, so the import covers orders updated in the last seven days. The original order date is not available and is shown as unknown.
            </div>
          </div>
          <p className="mb-4 text-[12px] text-slate-500">POs already submitted through Hub are skipped by the server, so nothing appears twice.</p>

          <ImportHistory status={importStatus.data} isLoading={importStatus.isLoading} isError={importStatus.isError} onRetryLoad={() => { void importStatus.refetch(); }} />
          {bulkOutcomes.length > 0 && (
            <div className="mb-4 rounded-lg border border-slate-700 bg-slate-900/70 p-3 text-xs text-slate-300" role="status">
              <div className="font-semibold text-slate-100 mb-1">Refresh outcomes</div>
              {bulkOutcomes.map((l, i) => <div key={i} className="py-0.5">{l}</div>)}
            </div>
          )}

          {isLoading ? (
            <div className="space-y-2" data-testid="loading-external">
              {[0, 1, 2].map((i) => <div key={i} className="h-10 rounded bg-slate-800/50 animate-pulse" />)}
            </div>
          ) : isError ? (
            <div className="rounded border border-red-500/30 bg-red-500/5 p-4 text-[13px] text-red-300">
              Could not load external records: {apiError(error) ?? "Request failed"}
              <button type="button" onClick={() => { void refetch(); }} className="ml-3 underline" data-testid="button-retry-external">Retry</button>
            </div>
          ) : orders.length === 0 ? (
            <div className="text-center py-10 text-slate-500 text-[14px]">
              No outside orders imported yet. Use Import last 7 days to pull recent SanMar and S&amp;S orders placed outside Hub.
            </div>
          ) : (
            <div className={`rounded-lg border border-slate-800 overflow-x-auto ${isFetching ? "opacity-80" : ""}`}>
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="bg-slate-900/80 text-slate-400 text-left text-[11px] uppercase tracking-wider">
                    <th className="px-4 py-2.5 font-semibold">PO #</th>
                    <th className="px-4 py-2.5 font-semibold">Vendor</th>
                    <th className="px-4 py-2.5 font-semibold">Order / confirmation</th>
                    <th className="px-4 py-2.5 font-semibold">Vendor status</th>
                    <th className="px-4 py-2.5 font-semibold">Warehouse</th>
                    <th className="px-4 py-2.5 font-semibold">Delivery (vendor)</th>
                    <th className="px-4 py-2.5 font-semibold">Tracking</th>
                    <th className="px-4 py-2.5 font-semibold">Order date</th>
                    <th className="px-4 py-2.5 font-semibold">Last checked</th>
                    <th className="px-4 py-2.5" />
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => {
                    const busy = refreshOne.isPending && refreshOne.variables?.id === o.id;
                    return (
                      <tr key={o.id} className="border-t border-slate-800/80 bg-[#0b1220]" data-testid={`row-external-order-${o.id}`}>
                        <td className="px-4 py-3 font-semibold text-slate-200">
                          {o.poNumber}
                          <div className="mt-1 flex flex-wrap gap-2 text-xs text-emerald-400">
                            {o.invoices?.map(invoice => <PrintavoOrderLink key={invoice.orderId} orderId={invoice.orderId} visualId={invoice.visualId} />)}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-slate-300">{VENDOR_LABELS[o.vendor] ?? o.vendor}</td>
                        <td className="px-4 py-3 text-slate-400">
                          {o.orderNumbers.length ? o.orderNumbers.join(", ") : "—"}
                          {o.reference && !o.orderNumbers.includes(o.reference) && <div className="text-[11px] text-slate-500">Ref {o.reference}</div>}
                        </td>
                        <td className="px-4 py-3 text-slate-300">
                          {o.vendorStatus ?? "—"}
                          {o.terminal && <span className="ml-1.5 rounded bg-slate-700/60 px-1.5 py-0.5 text-[10px] uppercase text-slate-300">final</span>}
                        </td>
                        <td className="px-4 py-3 text-slate-400">{o.warehouse ?? "Not provided by vendor"}</td>
                        <td className="px-4 py-3 text-slate-400">{o.deliveryStatus ?? "—"}</td>
                        <td className="px-4 py-3">
                          {o.tracking.length === 0 ? <span className="text-slate-500">—</span> : (
                            <div className="flex flex-col gap-1">
                              {o.tracking.map((t) => (
                                <a key={t.trackingNumber} href={trackingUrl(t.carrier, t.trackingNumber)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[#10b981] hover:underline" data-testid={`link-external-tracking-${t.trackingNumber}`}>
                                  {t.trackingNumber}<ExternalLink className="w-3 h-3" />
                                  {t.carrier && <span className="text-slate-500 text-[11px]">{t.carrier}</span>}
                                </a>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <div className="text-slate-400">{orderDate(o.orderDate)}</div>
                        </td>
                        <td className="px-4 py-3 text-slate-500 whitespace-nowrap">{fmtDate(o.checkedAt)}</td>
                        <td className="px-4 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => refreshOne.mutate({ id: o.id })}
                            disabled={refreshOne.isPending || !!bulk}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-[12px] font-medium text-slate-300 border border-slate-700 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed"
                            data-testid={`button-refresh-external-${o.id}`}
                          >
                            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                            {o.terminal ? "Refresh details" : "Check vendor"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const RUN_STATUS: Record<string, { label: string; cls: string }> = {
  running: { label: "Running", cls: "bg-sky-500/15 text-sky-300 border-sky-500/30" },
  succeeded: { label: "Completed", cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" },
  partial: { label: "Partial — some lookups failed", cls: "bg-amber-500/15 text-amber-300 border-amber-500/30" },
  failed: { label: "Failed", cls: "bg-red-500/15 text-red-300 border-red-500/30" },
  interrupted: { label: "Interrupted", cls: "bg-red-500/15 text-red-300 border-red-500/30" },
};

function RunBadge({ status }: { status: string }) {
  const s = RUN_STATUS[status] ?? { label: status, cls: "bg-slate-700/40 text-slate-300 border-slate-600" };
  return <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${s.cls}`} data-testid={`badge-import-${status}`}>{s.label}</span>;
}

function RunCounts({ run }: { run: Pick<ExternalVendorImportRun, "imported" | "updated" | "skippedHub"> }) {
  return <>{run.imported} new · {run.updated} updated · {run.skippedHub} skipped (already in Hub)</>;
}

function ImportHistory({ status, isLoading, isError, onRetryLoad }: {
  status: ExternalVendorImportStatus | undefined; isLoading: boolean; isError: boolean; onRetryLoad: () => void;
}) {
  if (isLoading) return <div className="mb-4 h-16 rounded-lg bg-slate-800/40 animate-pulse" data-testid="loading-import-history" />;
  if (isError || !status) {
    return (
      <div className="mb-4 rounded-lg border border-red-500/30 bg-red-500/5 p-3 text-xs text-red-300">
        Could not load import history.
        <button type="button" onClick={onRetryLoad} className="ml-2 underline" data-testid="button-retry-import-history">Retry</button>
      </div>
    );
  }
  const run = status.latest;
  if (!run) return <p className="mb-4 text-[12px] text-slate-500" data-testid="text-no-import-runs">No imports have been run yet.</p>;
  return (
    <div className="mb-4 rounded-lg border border-slate-700 bg-slate-900/70 p-3 text-xs text-slate-300" role="status" data-testid="status-import-result">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-slate-100">Latest import</span>
        <RunBadge status={run.status} />
        <span className="text-slate-500">
          started {fmtDate(run.startedAt)}{run.finishedAt ? ` · finished ${fmtDate(run.finishedAt)}` : ""}
        </span>
      </div>
      <div className="mt-1 text-slate-400">Window {fmtDate(run.since)} – {fmtDate(run.through)} · <RunCounts run={run} /></div>

      {status.retryNeeded && (
        <div className="mt-2 flex items-start gap-1.5 rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-amber-200" data-testid="text-import-retry-needed">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
          Retry recommended for {status.retryVendors.map(v => VENDOR_LABELS[v] ?? v).join(" and ")}. Re-running is safe: existing records are updated, not duplicated, and finished orders are not re-checked.
        </div>
      )}

      <div className="mt-3 grid gap-2 md:grid-cols-2">
        {run.vendors.map(v => {
          const good = status.lastSuccessful.find(l => l.vendor === v.vendor);
          return (
            <div key={v.vendor} className="rounded border border-slate-800 bg-slate-950/40 p-2" data-testid={`import-vendor-${v.vendor}`}>
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-200">{VENDOR_LABELS[v.vendor] ?? v.vendor}</span>
                <RunBadge status={v.status} />
                <span className="text-[11px] text-slate-500">{v.dateBasis.toLowerCase()} date</span>
              </div>
              <div className="mt-1"><RunCounts run={v} /></div>
              <div className="mt-1 text-[11px] text-slate-500" data-testid={`text-last-successful-${v.vendor}`}>
                Last successful window: {good?.since && good.through
                  ? `${fmtDate(good.since)} – ${fmtDate(good.through)}`
                  : "none yet"}
              </div>
              {v.errors.map((e, i) => (
                <div key={i} className="mt-1 flex items-start gap-1.5 text-amber-300"><AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />{e}</div>
              ))}
            </div>
          );
        })}
      </div>
      {run.failure && (
        <div className="mt-2 flex items-start gap-1.5 text-red-300"><AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />{run.failure}</div>
      )}
      {run.status === "interrupted" && (
        <div className="mt-2 flex items-start gap-1.5 text-red-300"><AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />This import was interrupted before it finished (the server restarted). Counts may be incomplete.</div>
      )}

      {status.recent.length > 1 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-slate-400 hover:text-slate-200" data-testid="button-toggle-import-history">Earlier imports</summary>
          <ul className="mt-1 space-y-1">
            {status.recent.slice(1).map(r => (
              <li key={r.id} className="flex flex-wrap items-center gap-2 text-slate-400" data-testid={`row-import-run-${r.id}`}>
                <RunBadge status={r.status} />
                <span>{fmtDate(r.startedAt)}</span>
                <span className="text-slate-500"><RunCounts run={r} />{r.errors.length ? ` · ${r.errors.length} error${r.errors.length === 1 ? "" : "s"}` : ""}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
