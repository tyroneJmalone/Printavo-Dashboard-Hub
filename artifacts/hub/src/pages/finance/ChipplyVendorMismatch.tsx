import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ExternalLink, Loader2 } from "lucide-react";
import { useDraftEdit } from "./ChipplyDraftEditor";
import { useVendorChoice } from "./ChipplyVendorChoice";
import { addressLines, CHECKS_KEY, qboVendorUrl, type Address, type Draft, type Hold, type Review } from "./chipplyCheckTypes";

const squash = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const same = (a: string | null | undefined, b: string | null | undefined) => squash(a).toUpperCase() === squash(b).toUpperCase();

/**
 * The vendor's address as a draft address. QuickBooks often keeps the payee name on
 * line 1; that line is dropped so the street stays on line 1. Null when incomplete.
 */
export function vendorAddressForDraft(v: NonNullable<Hold["vendor"]>): Address | null {
  const a = v.billAddr;
  if (!a || !squash(a.line1) || !squash(a.city) || !squash(a.state) || !squash(a.postalCode)) return null;
  const lines = [a.line1, a.line2].map(squash).filter(Boolean).filter(l => !same(l, v.displayName) && !same(l, v.printOnCheckName));
  if (!lines.length) return null;
  return { line1: lines[0], line2: lines[1] ?? null, city: squash(a.city), state: squash(a.state), postalCode: squash(a.postalCode) };
}

/**
 * Shown when a vendor with the exact payee name exists but its printed name or
 * address differs. Staff either take the vendor's details for this check (a normal
 * draft edit, so approval is still required) or fix the vendor and re-stage.
 */
export function VendorMismatchPanel({ review, draft, isProd, canEdit, canChoose }: { review: Review; draft: Draft; isProd: boolean; canEdit: boolean; canChoose: boolean }) {
  const h = review.holds.find(x => x.code === "vendor_mismatch" && x.vendor);
  const [note, setNote] = useState("Use the existing QuickBooks vendor's printed name and address.");
  const [acceptNote, setAcceptNote] = useState("Payee matches the QuickBooks vendor; mail this check to the address on the Chipply account summary.");
  const save = useDraftEdit(review.storeId, review.editRevision ?? 0, CHECKS_KEY);
  const accept = useVendorChoice(review);
  if (!h?.vendor) return null;
  const v = h.vendor;
  const qb = isProd ? "QuickBooks" : "sandbox";
  const vAddr = vendorAddressForDraft(v);
  const changes: Record<string, unknown> = {};
  if (v.nameDiffers) changes.printOnCheckName = v.printOnCheckName;
  if (v.addrDiffers && vAddr) changes.mailingAddress = vAddr;
  const usable = Object.keys(changes).length > 0 && (!v.addrDiffers || !!vAddr);
  const parts = (v.addressText ?? "").split(",").map(squash).filter(Boolean);
  const vendorLines = parts.length >= 3 ? [...parts.slice(0, -3), `${parts[parts.length - 3]}, ${parts[parts.length - 2]} ${parts[parts.length - 1]}`]
    : v.billAddr ? addressLines(v.billAddr) : parts;

  const row = (label: string, ours: React.ReactNode, theirs: React.ReactNode, differs: boolean) => (
    <div className="grid grid-cols-[110px_1fr_1fr] gap-2 text-sm py-1.5 border-t border-slate-800 first:border-t-0">
      <span className="text-[11px] font-semibold text-slate-500 pt-0.5">{label}</span>
      <div className="text-slate-200 break-words">{ours}</div>
      <div className={`break-words ${differs ? "text-amber-200 font-semibold" : "text-slate-200"}`}>{theirs}</div>
    </div>
  );

  return (
    <div className="rounded-lg border border-amber-500/30 bg-[#0f172a] p-3 space-y-3" data-testid="panel-vendor-mismatch">
      <div>
        <p className="text-xs font-semibold text-amber-300">Resolve the vendor difference</p>
        <p className="text-xs text-slate-400 mt-0.5">The {qb} vendor “{v.displayName}” already exists. A check prints the vendor's name and address, so the draft and the vendor must agree.</p>
      </div>
      <div>
        <div className="grid grid-cols-[110px_1fr_1fr] gap-2 text-[11px] font-semibold text-slate-500 pb-1">
          <span /> <span>This draft</span> <span>{isProd ? "QuickBooks" : "Sandbox"} vendor</span>
        </div>
        {row("Printed on check", draft.printOnCheckName, v.printOnCheckName, v.nameDiffers)}
        {row("Mailing address", addressLines(draft.mailingAddress).map((l, i) => <div key={i}>{l}</div>),
          vendorLines.length ? vendorLines.map((l, i) => <div key={i}>{l}</div>) : <span className="italic">No address on the vendor</span>, v.addrDiffers)}
      </div>

      {!v.nameDiffers && v.addrDiffers && (
        <div className="space-y-2" data-testid="option-accept-draft-address">
          <p className="text-xs font-semibold text-slate-300">Option 1 — keep the draft's address on this check</p>
          <p className="text-xs text-slate-400">The payee and printed name already match the {qb} vendor. The check is written to that vendor but mailed to the draft's address. The vendor's profile in {qb} is not changed. If the vendor's address in {qb} or the draft's address changes later, this choice has to be made again.</p>
          {canEdit && canChoose ? (
            <>
              <Textarea value={acceptNote} onChange={e => setAcceptNote(e.target.value)} rows={2} maxLength={1000}
                className="bg-slate-900 border-slate-700 text-slate-100 text-sm" data-testid="input-accept-address-note" />
              <Button disabled={accept.isPending || squash(acceptNote).length < 3} onClick={() => accept.mutate({ choice: "accept_draft_address", vendorId: v.id, reason: acceptNote })}
                className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-accept-draft-address">
                {accept.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />} Keep the draft's address
              </Button>
              <p className="text-xs text-slate-500">The hold then clears and the Approve draft button appears.</p>
            </>
          ) : (
            <p className="text-xs text-slate-500">{!canEdit ? "This draft can no longer be changed." : "Only admins can make this choice."}</p>
          )}
        </div>
      )}

      <div className="space-y-2">
        <p className="text-xs font-semibold text-slate-300">Option {!v.nameDiffers && v.addrDiffers ? 2 : 1} — use the vendor's details on this check</p>
        {usable && canEdit ? (
          <>
            <Textarea value={note} onChange={e => setNote(e.target.value)} rows={2} maxLength={1000}
              className="bg-slate-900 border-slate-700 text-slate-100 text-sm" data-testid="input-vendor-mismatch-note" />
            <Button disabled={save.isPending || squash(note).length < 3} onClick={() => save.mutate({ changes, note })}
              className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-use-vendor-details">
              {save.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />} Use the vendor's details
            </Button>
            <p className="text-xs text-slate-500">This edits the draft only. The hold then clears and the Approve draft button appears.</p>
          </>
        ) : (
          <p className="text-xs text-slate-500">{!canEdit ? "This draft can no longer be edited." : `The vendor's address is missing or incomplete, so this option isn't available.`}</p>
        )}
      </div>

      <div className="space-y-1">
        <p className="text-xs font-semibold text-slate-300">Option {!v.nameDiffers && v.addrDiffers ? 3 : 2} — fix the vendor in {qb}</p>
        <p className="text-xs text-slate-400">If the draft is right, correct the vendor's “Print on check as” name or billing address in {qb}, then click <span className="font-semibold text-slate-200">Re-stage draft</span> above.</p>
        {isProd && (
          <a href={qboVendorUrl(v.id)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-[#34d399] hover:underline" data-testid="link-mismatch-vendor">
            Open vendor in QuickBooks <ExternalLink size={11} />
          </a>
        )}
      </div>
    </div>
  );
}
