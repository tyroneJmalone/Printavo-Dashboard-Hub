import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Printer, X } from "lucide-react";
import {
  lookupManualPrintBatch,
  getLookupManualPrintBatchQueryKey,
  useStartManualPrintBatch,
  useGetAutoPrintConfig,
  getListAutoPrintRunsQueryKey,
  getListAutoPrintJobsQueryKey,
  type ManualPrintBatchCandidate,
} from "@workspace/api-client-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { AutoPrintSection } from "./AutoPrintSection";

const MAX = 30;
const button = "rounded-lg border border-slate-600 px-3 py-2 text-sm text-slate-200 disabled:opacity-50";
const date = (v: string) => new Date(v).toLocaleString("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

function apiError(err: unknown): string | undefined {
  return err && typeof err === "object" && "data" in err
    ? (err as { data?: { error?: string } }).data?.error : undefined;
}

function useDebounced(value: string, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

function Row({ c, onRemove }: { c: ManualPrintBatchCandidate; onRemove?: () => void }) {
  return (
    <div className="flex items-start gap-2 text-[12px]">
      <div className="min-w-0 flex-1">
        <span className="font-medium text-slate-100">#{c.visualId}</span>
        <span className="text-slate-300"> {c.nickname ?? ""}</span>
        <div className="text-slate-400">
          {[c.customer, c.statusName].filter(Boolean).join(" · ")}
          {c.lastPrintedAt && <span className="text-amber-300"> · reprint (last printed {date(c.lastPrintedAt)})</span>}
        </div>
        {c.blockedReason ? <div className="text-red-300">{c.blockedReason}</div>
          : c.inSourceStatus
            ? <div className="text-emerald-300">Status will move per AutoPrint routing</div>
            : <div className="text-slate-400">Print only — not in an AutoPrint status, so its status won’t change</div>}
      </div>
      {onRemove && (
        <button type="button" onClick={onRemove} aria-label={`Remove #${c.visualId}`} className="text-slate-400 hover:text-slate-100">
          <X size={14} />
        </button>
      )}
    </div>
  );
}

/** Admin-selected batch sent through the AutoPrint pipeline (same format, copies, PO copies, status routing). */
export function ManualPrintBatch() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: config } = useGetAutoPrintConfig();
  const [search, setSearch] = useState("");
  const [paste, setPaste] = useState("");
  const [selected, setSelected] = useState<ManualPrintBatchCandidate[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const q = useDebounced(search.trim(), 300);
  const results = useQuery({
    queryKey: getLookupManualPrintBatchQueryKey({ q }),
    queryFn: ({ signal }) => lookupManualPrintBatch({ q }, { signal }),
    enabled: q.length > 0,
  });

  const add = (items: ManualPrintBatchCandidate[]) => {
    const problems: string[] = [];
    setSelected((prev) => {
      const next = [...prev];
      for (const c of items) {
        if (next.some((s) => s.visualId === c.visualId)) continue;
        if (c.blockedReason) { problems.push(`#${c.visualId}: ${c.blockedReason}`); continue; }
        if (next.length >= MAX) { problems.push(`Batch limit is ${MAX} invoices`); break; }
        next.push(c);
      }
      return next;
    });
    setMessage(problems.join(" "));
  };

  const addPasted = async () => {
    const nums = [...new Set(paste.split(/[\s,]+/).filter(Boolean))];
    if (!nums.length) return;
    if (nums.some((n) => !/^\d{1,9}$/.test(n))) { setMessage("Enter invoice numbers only, separated by spaces or commas."); return; }
    try {
      const res = await lookupManualPrintBatch({ invoices: nums.slice(0, MAX).join(",") });
      add(res.items);
      setPaste("");
    } catch (err) {
      setMessage(apiError(err) ?? "Could not look up those invoices.");
    }
  };

  const start = useStartManualPrintBatch({
    mutation: {
      onSuccess: () => {
        toast({ title: "Manual batch started", description: `${selected.length} invoice(s) are being sent to PrintNode. Results appear under Recent runs.` });
        setSelected([]); setConfirm(false); setMessage("");
        const refresh = () => {
          queryClient.invalidateQueries({ queryKey: getListAutoPrintRunsQueryKey() });
          queryClient.invalidateQueries({ queryKey: getListAutoPrintJobsQueryKey() });
        };
        refresh(); [5000, 20000, 60000].forEach((ms) => setTimeout(refresh, ms));
      },
      onError: (err: unknown) => {
        setConfirm(false);
        toast({ title: "Could not start batch", description: apiError(err) ?? "Batch failed to start", variant: "destructive" });
      },
    },
  });

  const reprints = selected.filter((c) => c.lastPrintedAt).length;
  const moving = selected.filter((c) => c.inSourceStatus).length;
  const disabledReason = config?.dryRun ? "AutoPrint is in dry-run mode; manual batches are disabled."
    : !config?.printerId ? "No printer is configured." : null;

  return (
    <AutoPrintSection title="Manual batch print" testId="manual-batch-section">
      <p className="text-xs text-slate-400">
        Choose specific invoices to send to the printer now. They use the same workorder format, copies, cover sheet,
        Hub PO copies and status routing as AutoPrint, and are logged in run history as a manual batch.
        Status changes apply only to invoices currently in an AutoPrint status.
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="manual-batch-search" className="text-xs text-slate-300">Search by invoice number, nickname or customer</label>
          <input id="manual-batch-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. 22251"
            className="w-full rounded-lg border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-slate-100" data-testid="input-manual-batch-search" />
          {results.isFetching && <div className="text-xs text-slate-400 flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> Searching…</div>}
          {q && results.data && (
            <ul className="max-h-64 overflow-auto rounded-lg border border-slate-700 divide-y divide-slate-800">
              {results.data.items.length === 0 && <li className="p-2 text-xs text-slate-400">No synced invoices match.</li>}
              {results.data.items.map((c) => {
                const chosen = selected.some((s) => s.visualId === c.visualId);
                return (
                  <li key={c.visualId} className="flex items-start gap-2 p-2">
                    <div className="flex-1"><Row c={c} /></div>
                    <button type="button" className="rounded border border-slate-600 px-2 py-1 text-[11px] text-slate-200 disabled:opacity-40"
                      disabled={chosen || !!c.blockedReason} onClick={() => add([c])} data-testid={`button-add-${c.visualId}`}>
                      {chosen ? "Added" : "Add"}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <label htmlFor="manual-batch-paste" className="text-xs text-slate-300 block pt-1">Or paste several invoice numbers</label>
          <div className="flex gap-2">
            <input id="manual-batch-paste" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="22251, 22252 22253"
              onKeyDown={(e) => { if (e.key === "Enter") void addPasted(); }}
              className="flex-1 rounded-lg border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-slate-100" data-testid="input-manual-batch-paste" />
            <button type="button" className={button} onClick={() => void addPasted()} disabled={!paste.trim()}>Add</button>
          </div>
          {message && <p className="text-xs text-amber-300" role="status">{message}</p>}
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-300">Selected ({selected.length}/{MAX})</span>
            {selected.length > 0 && <button type="button" className="text-xs text-slate-400 underline" onClick={() => setSelected([])}>Clear</button>}
          </div>
          <div className="min-h-[80px] max-h-72 overflow-auto rounded-lg border border-slate-700 p-2 space-y-2">
            {selected.length === 0
              ? <p className="text-xs text-slate-500">No invoices selected.</p>
              : selected.map((c) => <Row key={c.visualId} c={c} onRemove={() => setSelected((p) => p.filter((s) => s.visualId !== c.visualId))} />)}
          </div>
          {disabledReason && <p className="text-xs text-amber-300">{disabledReason}</p>}
          <button type="button" className="flex items-center gap-2 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
            disabled={!selected.length || !!disabledReason || start.isPending} onClick={() => setConfirm(true)} data-testid="button-manual-batch-print">
            <Printer size={14} /> Print {selected.length || ""} selected
          </button>
        </div>
      </div>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send {selected.length} invoice(s) to the printer?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>Printer: {config?.printerName ?? config?.printerId} · {config?.copies ?? 1} cop{(config?.copies ?? 1) === 1 ? "y" : "ies"} each.</p>
                <p>{selected.map((c) => `#${c.visualId}`).join(", ")}</p>
                {reprints > 0 && <p>{reprints} were printed before and will be marked as reprints.</p>}
                <p>{moving} will move to their production status per your AutoPrint routing; {selected.length - moving} will print without a status change. Hub PO copies print as AutoPrint does.</p>
                <p>This sends real print jobs and cannot be undone.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={start.isPending} data-testid="button-confirm-manual-batch"
              onClick={(e) => { e.preventDefault(); start.mutate({ data: { invoices: selected.map((c) => c.visualId) } }); }}>
              {start.isPending ? "Starting…" : "Print now"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AutoPrintSection>
  );
}
