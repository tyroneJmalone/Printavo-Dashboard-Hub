import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { Link2, Loader2, Plus, Undo2 } from "lucide-react";
import { addressLines, CHECKS_BASE, CHECKS_KEY, when, type Review } from "./chipplyCheckTypes";

type Choice = { choice: "link"; vendorId: string } | { choice: "create_new" } | { choice: "clear" } | { choice: "accept_draft_address"; vendorId: string };

/** Saves a vendor choice for the draft on screen (bound to its hash); approval is needed again. */
export function useVendorChoice(review: Review, onDone?: () => void) {
  const cache = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: (body: Choice & { reason?: string }) => customFetch<Review>(`${CHECKS_BASE}/${review.storeId}/vendor_choice`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, expectedHash: review.draftHash }),
    }),
    onSuccess: () => {
      toast({ title: "Vendor choice saved", description: "Approval is needed again. Nothing was changed in QuickBooks." });
      onDone?.(); cache.invalidateQueries({ queryKey: CHECKS_KEY });
    },
    onError: (e: unknown) => {
      const body = (e as { data?: { error?: string } })?.data;
      toast({ title: "Vendor choice not saved", description: body?.error ?? (e instanceof Error ? e.message : "Request failed"), variant: "destructive" });
      cache.invalidateQueries({ queryKey: CHECKS_KEY });
    },
  });
}

/** Shown after an admin accepted the draft's address for an existing vendor (this check only). */
export function AddressAcceptancePanel({ review, qbLabel, canChoose }: { review: Review; qbLabel: string; canChoose: boolean }) {
  const decide = useVendorChoice(review);
  const d = review.vendorDecision;
  if (d?.kind !== "accept_draft_address") return null;
  const locked = !!review.check || ["check_created", "uncertain"].includes(review.state);
  return (
    <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-3 space-y-1 text-sm" data-testid="panel-address-acceptance">
      <p><span className="font-semibold text-white">Using {qbLabel} vendor “{d.displayName}” with the draft's address</span> — this check is mailed to:</p>
      <div className="text-slate-200 pl-2">{addressLines(d.mailingAddress).map((l, i) => <div key={i}>{l}</div>)}</div>
      <p className="text-xs text-slate-400">The vendor's profile in {qbLabel} is not changed. Reason: {d.reason} · {d.by} · {when(d.at)}</p>
      {canChoose && !locked && (
        <Button size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate({ choice: "clear" })}
          className="text-slate-400 hover:text-white h-7 px-2" data-testid="button-clear-address-acceptance">
          <Undo2 size={13} className="mr-1" /> Undo
        </Button>
      )}
    </div>
  );
}

/**
 * Possible existing vendors: active QuickBooks vendors at the payee's exact mailing
 * address whose name differs. The Hub never picks one; an admin chooses with a
 * reason. Nothing in QuickBooks is changed by choosing.
 */
export function VendorChoicePanel({ review, qbLabel, canChoose }: { review: Review; qbLabel: string; canChoose: boolean }) {
  const [picking, setPicking] = useState<Choice | null>(null);
  const [reason, setReason] = useState("");
  const decide = useVendorChoice(review, () => { setPicking(null); setReason(""); });
  const candidates = review.vendorCandidates ?? [];
  const decision = review.vendorDecision?.kind === "accept_draft_address" ? null : review.vendorDecision ?? null;
  const locked = !!review.vendor || !!review.check || ["vendor_created", "check_created", "uncertain"].includes(review.state);
  const nearMisses = review.vendorNearMisses ?? [];
  if (!candidates.length && !decision && !nearMisses.length) return null;

  const reasonBox = (label: string) => (
    <div className="space-y-2 pt-2" data-testid="form-vendor-choice">
      <Textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} maxLength={1000}
        placeholder={label} className="bg-slate-950 border-slate-700 text-sm" data-testid="input-vendor-choice-reason" />
      <div className="flex gap-2">
        <Button size="sm" disabled={reason.trim().length < 3 || decide.isPending} onClick={() => decide.mutate({ ...picking!, reason })}
          className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-save-vendor-choice">
          {decide.isPending && <Loader2 size={13} className="mr-1.5 animate-spin" />} Save choice
        </Button>
        <Button size="sm" variant="ghost" onClick={() => { setPicking(null); setReason(""); }} className="text-slate-400">Cancel</Button>
      </div>
    </div>
  );

  return (
    <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-3 space-y-3" data-testid="panel-vendor-choice">
      <div>
        <p className="text-xs font-semibold text-sky-300">{candidates.length || decision ? `Possible existing ${qbLabel} vendor` : `No ${qbLabel} vendor at this address`}</p>
        {candidates.length === 0 && !decision && <p className="text-xs text-slate-400 mt-0.5">No active vendor is named exactly “{review.draft?.payeeName}” or has its mailing address, so a new vendor would be created. These vendors look related by name but have a different address, so they can't be chosen here. If one of them is the payee, fix the address in QuickBooks or edit the draft address to match, then re-stage.</p>}
        {(candidates.length > 0 || !!decision) && <p className="text-xs text-slate-400 mt-0.5">No vendor is named exactly “{review.draft?.payeeName}”. These active vendors have the same mailing address. Choosing one changes nothing in {qbLabel}; the check prints the vendor's own “print on check” name.</p>}
      </div>

      {decision && (
        <div className="rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm space-y-1" data-testid="text-vendor-decision">
          {decision.kind === "link"
            ? <p><span className="font-semibold text-white">Using existing vendor “{decision.displayName}”</span> — the check will print “{decision.printOnCheckName}”.</p>
            : <p><span className="font-semibold text-white">A new vendor will be created</span> — none of the suggested vendors is this payee.</p>}
          <p className="text-xs text-slate-400">Reason: {decision.reason} · {decision.by} · {when(decision.at)}</p>
          {canChoose && !locked && (
            <Button size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate({ choice: "clear" })}
              className="text-slate-400 hover:text-white h-7 px-2" data-testid="button-clear-vendor-choice">
              <Undo2 size={13} className="mr-1" /> Undo choice
            </Button>
          )}
        </div>
      )}

      {candidates.map(v => {
        const chosen = decision?.kind === "link" && decision.vendorId === v.id;
        return (
          <div key={v.id} className={`rounded-md border px-3 py-2 ${chosen ? "border-[#34d399]/50 bg-[#34d399]/5" : "border-slate-700 bg-slate-900"}`} data-testid={`card-vendor-candidate-${v.id}`}>
            <div className="flex items-start justify-between gap-2 flex-wrap">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white">{v.displayName}</p>
                {v.companyName && <p className="text-xs text-slate-400">Company: {v.companyName}</p>}
                <p className="text-xs text-slate-300">Check would print: <span className="font-semibold">“{v.printOnCheckName}”</span></p>
                <p className="text-xs text-slate-500">{v.addressText || addressLines(v.billAddr).join(", ")}</p>
              </div>
              {canChoose && !locked && !chosen && (
                <Button size="sm" variant="outline" onClick={() => { setPicking({ choice: "link", vendorId: v.id }); setReason(""); }}
                  className="border-slate-600 text-slate-200 hover:bg-slate-800" data-testid={`button-use-vendor-${v.id}`}>
                  <Link2 size={13} className="mr-1.5" /> Use this existing vendor
                </Button>
              )}
            </div>
            <ul className="mt-1.5 text-xs text-slate-300 list-disc pl-4 space-y-0.5">{v.reasons.map(r => <li key={r}>{r}</li>)}</ul>
            {picking?.choice === "link" && picking.vendorId === v.id && reasonBox(`Why is “${v.displayName}” this payee? (required)`)}
          </div>
        );
      })}

      {nearMisses.length > 0 && (
        <div className="space-y-1.5" data-testid="list-vendor-near-misses">
          <p className="text-[11px] font-semibold text-slate-500">Related by name, different address (not selectable)</p>
          {nearMisses.map(v => (
            <div key={v.id} className="rounded-md border border-dashed border-slate-700 px-3 py-1.5 text-xs text-slate-400" data-testid={`card-vendor-near-miss-${v.id}`}>
              <span className="font-semibold text-slate-300">{v.displayName}</span> · {v.addressText}
              <ul className="list-disc pl-4 mt-0.5">{v.reasons.map(r => <li key={r}>{r}</li>)}</ul>
            </div>
          ))}
        </div>
      )}

      {canChoose && !locked && candidates.length > 0 && decision?.kind !== "create_new" && (
        picking?.choice === "create_new" ? reasonBox("Why is none of these the payee? (required)") : (
          <Button size="sm" variant="ghost" onClick={() => { setPicking({ choice: "create_new" }); setReason(""); }}
            className="text-slate-300 hover:text-white" data-testid="button-create-new-vendor-anyway">
            <Plus size={13} className="mr-1.5" /> None of these — create a new vendor
          </Button>
        )
      )}
      {!canChoose && !locked && <p className="text-xs text-slate-500">Choosing a vendor needs the connected company and approval permission.</p>}
    </div>
  );
}
