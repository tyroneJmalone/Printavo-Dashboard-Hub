import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, Upload } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";

/**
 * Store page: upload Chipply's "Full Store Account Summary" PDF. The server reads it,
 * checks the Sales ID matches this store and that Fundraising − Org Fees = Net Total,
 * and keeps only the parsed figures and PROFIT CHECK note. Chipply Checks reads them
 * together with the Data Export, so no SalesReport is needed.
 */
interface Summary {
  salesOrder: string; storeName: string; customer: string | null;
  fundraisingCents: number; orgFeesCents: number; netTotalCents: number;
  chipplyFeesCents: number | null; cardFeesCents: number | null;
  totalOrders: number | null; printedAt: string | null;
  profitCheck: { payeeName: string | null; addressLines: string[]; mailTo: string | null; problem: string | null };
}
interface Saved { id: string; sourceName: string; actor: string; createdAt: string; versions: number; summary: Summary }

const usd = (c: number | null) => (c == null ? "—" : (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" }));

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-slate-400">{label}</span>
      <span className={strong ? "text-white font-semibold" : "text-slate-200"}>{value}</span>
    </div>
  );
}

export function AccountSummaryPanel({ storeId, bare }: { storeId: string; bare?: boolean }) {
  const client = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const path = `/chipply/data/stores/${encodeURIComponent(storeId)}/account-summary`;
  const current = useQuery({
    queryKey: ["chipply-account-summary", storeId],
    queryFn: () => apiFetch<{ accountSummary: Saved | null }>(path),
  });
  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (!/\.pdf$/i.test(file.name)) throw new Error("Choose the Account Summary PDF.");
      if (file.size > 2 * 1024 * 1024) throw new Error("File exceeds 2 MB.");
      const body = new FormData(); body.append("file", file);
      return apiFetch<{ accountSummary: Saved }>(path, { method: "POST", body });
    },
    onMutate: () => setError(null),
    onError: e => setError((e as Error).message),
    onSuccess: data => {
      client.setQueryData(["chipply-account-summary", storeId], data);
      client.invalidateQueries({ queryKey: ["chipply-store-check-holds", storeId] });
      client.invalidateQueries({ queryKey: ["chipply-store-check-cycle", storeId] });
    },
  });

  const saved = current.data?.accountSummary ?? null;
  const s = saved?.summary;
  return (
    <div className={bare ? "space-y-2 text-sm" : "bg-slate-900 border border-slate-800 rounded-xl px-4 py-3 space-y-2 text-sm"} data-testid="panel-account-summary">
      <div className="flex items-center gap-2 flex-wrap">
        <FileText size={15} className="text-[#059669]" />
        <h2 className="text-sm font-semibold text-white">Account Summary <span className="font-normal text-slate-500">· PDF</span></h2>
        <input ref={input} type="file" accept="application/pdf,.pdf" className="hidden" data-testid="input-account-summary"
          onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload.mutate(f); }} />
        <Button size="sm" variant="outline" className="ml-auto border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white"
          disabled={upload.isPending} onClick={() => input.current?.click()} data-testid="button-upload-account-summary">
          <Upload size={13} className="mr-1.5" />{upload.isPending ? "Reading…" : saved ? "Replace PDF" : "Upload PDF"}
        </Button>
      </div>
      {error && <p className="text-xs text-red-300" data-testid="text-account-summary-error">{error}</p>}
      {current.isError && <p className="text-xs text-red-300">The Account Summary could not be loaded.</p>}
      {!saved && !current.isLoading && !current.isError && (
        <p className="text-xs text-slate-400" data-testid="text-no-account-summary">
          Not uploaded. In Chipply, open the store’s Account Summary, save it as a PDF, and upload it here. Together with the Data Export, it supplies the check amount and the PROFIT CHECK payee.
        </p>
      )}
      {s && saved && (
        <div className="grid md:grid-cols-2 gap-x-6 gap-y-1 text-xs" data-testid="account-summary-values">
          <div className="space-y-1">
            <Row label="Fundraising" value={usd(s.fundraisingCents)} />
            <Row label="Organization fees" value={usd(s.orgFeesCents)} />
            <Row label="Net total (check amount)" value={usd(s.netTotalCents)} strong />
            <Row label="Card fees (never deducted)" value={usd(s.cardFeesCents)} />
          </div>
          <div className="space-y-1">
            <p className="text-[11px] font-semibold text-slate-400">PROFIT CHECK note</p>
            {s.profitCheck.payeeName && <p className="text-slate-200" data-testid="text-account-summary-payee">{s.profitCheck.payeeName}</p>}
            {s.profitCheck.addressLines.map(l => <p key={l} className="text-slate-300">{l}</p>)}
            {s.profitCheck.problem && <p className="text-amber-200" data-testid="text-account-summary-payee-problem">{s.profitCheck.problem}</p>}
          </div>
          <p className="md:col-span-2 text-[11px] text-slate-500 pt-1">
            Sales Order {s.salesOrder} · {saved.sourceName} · uploaded by {saved.actor} {new Date(saved.createdAt).toLocaleString()}
            {saved.versions > 1 ? ` · ${saved.versions} versions kept` : ""}
          </p>
        </div>
      )}
    </div>
  );
}
