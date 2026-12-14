import { useMemo, useState } from "react";
import { TrendingUp } from "lucide-react";
import { useStoreDataExport } from "@/components/chipply/DetailedData";
import { computeMargins, marginPct, storeAdjustments, type MarginGroup } from "@/lib/chipply-margins";

const money = (c: number | null) => (c == null ? "Not in export" : (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" }));
const pct = (v: number | null) => (v == null ? "—" : `${v.toFixed(1)}%`);
const tone = (c: number) => (c < 0 ? "text-red-400" : "text-[#34d399]");

/** Store margins from the current Data Export. Chipply dollars only; never combined with Printavo revenue. */
export function DataExportMargins({ storeId }: { storeId: string }) {
  const query = useStoreDataExport(storeId);
  const [group, setGroup] = useState<MarginGroup>("style");
  const data = query.data;
  const result = useMemo(() => (data ? computeMargins(data.lines, group) : null), [data, group]);
  const adj = data ? storeAdjustments(data.summary.orderComponentsCents ?? {}) : null;

  return (
    <div id="section-export-margins" data-testid="panel-export-margins" className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-3 flex-wrap">
        <h2 className="text-sm font-bold text-white flex items-center gap-2">
          <TrendingUp size={15} className="text-[#059669]" />Margins from the Data Export
        </h2>
        {data && (
          <div role="group" aria-label="Group margins by" className="flex rounded-lg border border-slate-700 overflow-hidden text-xs">
            {(["style", "decoration"] as const).map(g => (
              <button key={g} data-testid={`button-margins-by-${g}`} aria-pressed={group === g} onClick={() => setGroup(g)}
                className={`px-3 py-1.5 ${group === g ? "bg-slate-700 text-white" : "text-slate-400 hover:bg-slate-800"}`}>
                By {g}
              </button>
            ))}
          </div>
        )}
      </div>

      {query.isLoading ? <div className="m-4 h-24 rounded-lg bg-slate-800 animate-pulse" />
        : query.error ? <p role="alert" className="px-4 py-6 text-sm text-red-300">Couldn't load the Data Export: {query.error instanceof Error ? query.error.message : "request failed"}</p>
        : !data || !result ? <p className="px-4 py-8 text-sm text-slate-500 text-center" data-testid="text-no-export-margins">Upload this store's Data Export to see margins by style and decoration.</p>
        : (
          <>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-2 p-4 text-sm">
              {([["Items sold", money(result.total.salesCents), ""], ["Fundraising (to the organization)", money(result.total.fundraisingCents), ""],
                ["Mint revenue", money(result.total.revenueCents), ""], ["Known cost", money(result.total.costCents), ""],
                ["Margin", `${money(result.total.marginCents)} · ${pct(marginPct(result.total.marginCents, result.total.revenueCents))}`, tone(result.total.marginCents)]] as const)
                .map(([l, v, c]) => (
                  <div key={l} className="rounded-lg bg-slate-800 p-3">
                    <p className="text-xs text-slate-400">{l}</p>
                    <p className={`font-bold ${c || "text-white"}`} data-testid={`text-margin-${l.split(" ")[0].toLowerCase()}`}>{v}</p>
                  </div>
                ))}
            </div>

            {result.inconsistent > 0 && (
              <p role="alert" className="mx-4 mb-3 rounded-lg border border-amber-800 bg-amber-950/30 p-2 text-xs text-amber-200">
                {result.inconsistent} line{result.inconsistent === 1 ? "" : "s"} in this export have prices that don't add up to the item price. They are included as Chipply reported them; check them in Chipply before relying on these margins.
              </p>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-800 text-left text-xs text-slate-400">
                    <th className="px-4 py-2 font-semibold">{group === "style" ? "Style" : "Decoration"}</th>
                    <th className="px-4 py-2 font-semibold text-right">Qty</th>
                    <th className="px-4 py-2 font-semibold text-right">Items sold</th>
                    <th className="px-4 py-2 font-semibold text-right">Fundraising</th>
                    <th className="px-4 py-2 font-semibold text-right">Mint revenue</th>
                    <th className="px-4 py-2 font-semibold text-right">Garment cost</th>
                    {result.total.otherCostCents !== 0 && <th className="px-4 py-2 font-semibold text-right">Other cost</th>}
                    <th className="px-4 py-2 font-semibold text-right">Margin</th>
                    <th className="px-4 py-2 font-semibold text-right">Margin %</th>
                  </tr>
                </thead>
                <tbody>
                  {[...result.rows, result.total].map(r => {
                    const isTotal = r.key === "total";
                    return (
                      <tr key={r.key} data-testid={`row-margin-${r.key}`} className={isTotal ? "bg-slate-800/40 font-semibold" : "border-b border-slate-800/60"}>
                        <td className="px-4 py-2">
                          <span className="text-slate-200">{r.label}</span>
                          {r.detail && <span className="block text-xs text-slate-500 max-w-[22rem] truncate">{r.detail}</span>}
                        </td>
                        <td className="px-4 py-2 text-right text-slate-200">{r.quantity}</td>
                        <td className="px-4 py-2 text-right font-mono text-xs text-slate-300">{money(r.salesCents)}</td>
                        <td className="px-4 py-2 text-right font-mono text-xs text-slate-400">{money(r.fundraisingCents)}</td>
                        <td className="px-4 py-2 text-right font-mono text-xs text-slate-200">{money(r.revenueCents)}</td>
                        <td className="px-4 py-2 text-right font-mono text-xs text-slate-300">{money(r.garmentCostCents)}</td>
                        {result.total.otherCostCents !== 0 && <td className="px-4 py-2 text-right font-mono text-xs text-slate-300">{money(r.otherCostCents)}</td>}
                        <td className={`px-4 py-2 text-right font-mono text-xs ${tone(r.marginCents)}`}>{money(r.marginCents)}</td>
                        <td className={`px-4 py-2 text-right text-xs ${tone(r.marginCents)}`}>{pct(marginPct(r.marginCents, r.revenueCents))}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {adj && (
              <div className="p-4 space-y-2 text-xs border-t border-slate-800">
                <p className="font-semibold text-slate-300">Store-level amounts (not split by style)</p>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                  {([["Chipply fees", adj.chipplyFees], ["Card fees", adj.cardFees], ["Promotions / discounts", adj.promotions], ["Shipping + handling collected", adj.shipping == null || adj.handling == null ? null : adj.shipping + adj.handling]] as const)
                    .map(([l, v]) => <div key={l} className="rounded-lg bg-slate-800/60 p-2"><p className="text-slate-400">{l}</p><p className="text-slate-200 font-mono" data-testid={`text-store-${l.split(" ")[0].toLowerCase()}`}>{money(v)}</p></div>)}
                </div>
                {adj.chipplyFees != null && adj.cardFees != null && (
                  <p className="text-slate-300" data-testid="text-margin-after-fees">
                    Margin after Chipply and card fees: <span className={`font-mono font-semibold ${tone(result.total.marginCents - adj.chipplyFees - adj.cardFees)}`}>{money(result.total.marginCents - adj.chipplyFees - adj.cardFees)}</span>
                    {group === "decoration" && " (whole store)"}
                  </p>
                )}
              </div>
            )}

            <p className="px-4 pb-4 text-xs text-slate-500">
              Mint revenue is what buyers paid for items minus the fundraising share. Known cost is the cost Chipply recorded: garment cost, plus decoration and options cost where Chipply has them. Decoration labor, ink, thread and supplies are not in Chipply, so these margins are before production costs. Promotions are shown but not deducted, because the export doesn't say whether a discount reduced Mint's share or the fundraising. Shipping is money collected; the actual postage cost isn't in the export. Decoration grouping uses the method matched from Printavo where available. Chipply dollars stay separate from Printavo revenue.
            </p>
          </>
        )}
    </div>
  );
}
