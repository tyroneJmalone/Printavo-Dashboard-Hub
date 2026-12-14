import { useState } from "react";
import { FileSpreadsheet, FolderUp, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DetailedDataImport, useStoreDataExport } from "./DetailedData";
import { AccountSummaryPanel } from "./AccountSummaryPanel";
import { StoreAutoFetchRow } from "./ChipplyAutoFetch";

/**
 * Store page: every Chipply report upload for this store in one place, near the top.
 * Data Export + Account Summary drive Chipply Checks; the Margin Report is optional
 * (per-style profit only) and its preview/save table stays further down the page.
 */
export function StoreReportUploads({ storeId, marginCount, onUploadMargin }: {
  storeId: string; marginCount: number; onUploadMargin: () => void;
}) {
  const [dataOpen, setDataOpen] = useState(false);
  const dataExport = useStoreDataExport(storeId);
  const de = dataExport.data ?? null;
  const btn = "border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white";

  return (
    <section id="section-report-uploads" className="bg-slate-900 border border-slate-800 rounded-xl px-4 py-3 space-y-3 text-sm" data-testid="panel-report-uploads">
      <div>
        <h2 className="text-sm font-bold text-white flex items-center gap-2">
          <FolderUp size={15} className="text-[#059669]" /> Chipply reports for this store
        </h2>
        <p className="text-xs text-slate-500">For the check, upload the Data Export and the Account Summary. The Margin Report is optional.</p>
      </div>

      <StoreAutoFetchRow storeId={storeId} />

      <div className="space-y-1 border-t border-slate-800 pt-3" data-testid="row-data-export">
        <div className="flex items-center gap-2 flex-wrap">
          <FileSpreadsheet size={15} className="text-[#059669]" />
          <h3 className="text-sm font-semibold text-white">Data Export <span className="font-normal text-slate-500">· CSV or XLSX (“Data-Export-All-Results”)</span></h3>
          <Button size="sm" variant="outline" className={`ml-auto ${btn}`} onClick={() => setDataOpen(true)} data-testid="button-upload-data-export">
            <Upload size={13} className="mr-1.5" />{de ? "Replace Data Export" : "Upload Data Export"}
          </Button>
        </div>
        <p className="text-xs text-slate-400" data-testid="text-data-export-status">
          {dataExport.isLoading ? "Checking…"
            : dataExport.isError ? "The Data Export status could not be loaded."
            : de ? `Uploaded: ${de.sourceName} · ${new Date(de.importedAt).toLocaleString()} · Sales ID ${de.salesOrder}`
            : "Not uploaded."}
        </p>
        <DetailedDataImport hideTrigger expectedStoreId={storeId} open={dataOpen} onOpenChange={setDataOpen} onSaved={() => setDataOpen(false)} />
      </div>

      <div className="border-t border-slate-800 pt-3">
        <AccountSummaryPanel storeId={storeId} bare />
      </div>

      <div className="space-y-1 border-t border-slate-800 pt-3" data-testid="row-margin-report">
        <div className="flex items-center gap-2 flex-wrap">
          <FileSpreadsheet size={15} className="text-slate-500" />
          <h3 className="text-sm font-semibold text-white">Margin Report <span className="font-normal text-slate-500">· CSV, optional</span></h3>
          <Button size="sm" variant="outline" className={`ml-auto ${btn}`} onClick={onUploadMargin} data-testid="button-upload-margin-top">
            <Upload size={13} className="mr-1.5" />{marginCount ? "Replace Margin Report" : "Upload Margin Report"}
          </Button>
        </div>
        <p className="text-xs text-slate-400">
          {marginCount ? `${marginCount} styles saved. ` : "Not uploaded. "}
          Per-style sales, cost and profit only; not used for the check. You review it in the Margin report table lower on this page before saving.
        </p>
      </div>
    </section>
  );
}
