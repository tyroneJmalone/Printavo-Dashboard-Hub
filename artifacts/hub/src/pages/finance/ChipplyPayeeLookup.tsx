import { WEEKLY_KEY } from "./ChipplyCheckWeeklyCycle";
import { CheckOnlyAddress, type AddressChoice } from "./CheckOnlyAddress";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { History, Loader2, Search, Undo2, UserCheck } from "lucide-react";
import { fmtMoney } from "../ChipplyStores";
import { addressLines, CHECKS_BASE, CHECKS_KEY, fmtDate, when, type Review } from "./chipplyCheckTypes";

const errText = (e: unknown) => (e as { data?: { error?: string } })?.data?.error ?? (e instanceof Error ? e.message : "Request failed");

/**
 * When Chipply lists no payee: an admin can search QuickBooks check history (read-only)
 * for organizations paid before, then pick one with a reason. The check then pays that
 * existing vendor exactly as QuickBooks has it. Nothing in QuickBooks changes here.
 */
export function PayeeLookupPanel({ review, qbLabel, canRead, sourceHolds }: { sourceHolds?: Review["holds"]; review: Review; qbLabel: string; canRead: boolean }) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [picking, setPicking] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const post = (action: string, body?: unknown) => customFetch<Review>(`${CHECKS_BASE}/${review.storeId}/${action}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
  });
  const lookup = useMutation({
    mutationFn: () => post("payee_lookup"),
    onSuccess: (r) => {
      const n = r.payeeLookup?.suggestions.length ?? 0;
      toast({ title: n ? `${n} possible payee${n === 1 ? "" : "s"} found` : "No likely payee found", description: `Read-only search of ${qbLabel} checks. Nothing was changed.` });
      cache.invalidateQueries({ queryKey: CHECKS_KEY }); cache.invalidateQueries({queryKey: ["chipply-store-check-holds"]});
    },
    onError: (e) => toast({ title: "Lookup failed", description: errText(e), variant: "destructive" }),
  });
  const choose = useMutation({
    mutationFn: (body: AddressChoice | { choice: "pick"; vendorId: string; reason: string } | { choice: "clear" } | { choice: "confirm_address"; token: string }) => post("payee_choice", body),
    onSuccess: (_r, body) => {
      toast({ title: body.choice === "check_only" || body.choice === "confirm_address" ? "Payee and address confirmed" : body.choice === "pick" ? "Payee picked" : "Payee pick removed", description: `Approval is needed again. Nothing was changed in ${qbLabel}.` });
      setPicking(null); setReason(""); cache.invalidateQueries({ queryKey: CHECKS_KEY }); cache.invalidateQueries({queryKey: ["chipply-store-check-holds"]});
      cache.invalidateQueries({queryKey: WEEKLY_KEY});
    },
    onError: (e) => { toast({ title: "Payee not saved", description: errText(e), variant: "destructive" }); cache.invalidateQueries({ queryKey: CHECKS_KEY }); },
  });

  const pick = review.payeePick ?? null;
  const incomplete = (sourceHolds ?? review.holds).find(h => h.code === "profit_check_note_problem");
  const token = incomplete?.confirmationToken;
  const needsPayee = review.holds.some(h => h.code === "missing_notes_no_verified_prior_check");
  if (!pick && !needsPayee) return null;
  const locked = !!review.vendor || !!review.check || ["vendor_created", "check_created", "uncertain"].includes(review.state);
  const found = review.payeeLookup ?? null;

  return (
    <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-3 space-y-3" data-testid="panel-payee-lookup">
      <div>
        <p className="text-xs font-semibold text-sky-300 flex items-center gap-1.5"><History size={13} /> Payee from {qbLabel} check history</p>
        <p className="text-xs text-slate-400 mt-0.5">
          {incomplete ? "Compare the Account Summary with QuickBooks. Save a match with a reason, then confirm the printed name and mailing address." : pick ? `An admin selected this existing ${qbLabel} vendor from past checks. Check approval is separate.`
            : `Chipply lists no payee for this store. Search ${qbLabel} checks from the last 3 years for an organization paid before, then pick the right one. The search only reads ${qbLabel}.`}
        </p>
      </div>

      {incomplete?.fragment && <div className="rounded-md border border-amber-400/30 bg-amber-400/5 p-3 text-sm text-amber-100">
        <p className="text-xs font-semibold text-amber-300">Account Summary · {incomplete.nameOnly ? "payee listed without an address" : "incomplete address"}</p>
        <p className="mt-1">“{incomplete.fragment}”</p>
        {pick && !token && <p className="mt-1 text-xs">Cannot confirm against this selection. Verify the instructions in store Notes and re-stage.</p>}
      </div>}
      {pick && (
        <div className="rounded-md border border-[#34d399]/40 bg-[#34d399]/5 px-3 py-2 text-sm space-y-1" data-testid="text-payee-pick">
          <p><span className="font-semibold text-white">{pick.displayName}</span> — check prints “{pick.printOnCheckName}”</p>
          <div className="text-xs text-slate-300">{addressLines(pick.mailingAddress).join(", ")}</div>
          {pick.lastCheck && <p className="text-xs text-slate-400">Last check {pick.lastCheck.id} · {fmtDate(pick.lastCheck.date)} · {fmtMoney(pick.lastCheck.amount)}</p>}
          <p className="text-xs text-slate-400">Reason: {pick.reason} · {pick.by} · {when(pick.at)}</p>
          {pick.addressConfirmation && !incomplete && <p className="text-xs text-emerald-300">Confirmed against “{pick.addressConfirmation.fragment}” by {pick.addressConfirmation.by} · {when(pick.addressConfirmation.at)}</p>}
          {pick.checkOnly && <>
            <p className="font-semibold text-sky-300">Check-only address · QuickBooks vendor unchanged</p>
            <p className="text-xs">Vendor address: {pick.checkOnly.partial || "None on file"}</p>
            {canRead && !locked && <CheckOnlyAddress key={pick.checkOnly.revision} pick={pick} suggestion={found?.suggestions.find(s=>s.vendorId===pick.vendorId)} busy={choose.isPending} save={choose.mutate}/>}
          </>}
          {!pick.checkOnly && token && canRead && !locked && <div className="space-y-2 pt-2">
            <p className="text-xs text-slate-300">Confirm only if the printed name and full mailing address above are correct. This does not approve or write a check.</p>
            <Button size="sm" className="h-auto whitespace-normal bg-emerald-700 py-2 text-white hover:bg-emerald-600" disabled={choose.isPending}
              onClick={() => choose.mutate({ choice: "confirm_address", token })} data-testid="button-confirm-payee-address">
              Confirm QuickBooks Payee &amp; Address
            </Button>
          </div>}
          {!pick.checkOnly && canRead && !locked && (
            <Button size="sm" variant="ghost" disabled={choose.isPending} onClick={() => choose.mutate({ choice: "clear" })}
              className="text-slate-400 hover:text-white h-7 px-2" data-testid="button-clear-payee-pick">
              <Undo2 size={13} className="mr-1" /> Undo pick
            </Button>
          )}
        </div>
      )}

      {!pick && (
        <>
          <div className="flex items-center gap-3 flex-wrap">
            <Button size="sm" disabled={!canRead || lookup.isPending} onClick={() => lookup.mutate()}
              className="bg-sky-700 text-white hover:bg-sky-600 whitespace-normal h-auto py-2" data-testid="button-payee-lookup">
              {lookup.isPending ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : <Search size={13} className="mr-1.5" />}
              {found ? "Search again" : `Find past payees in ${qbLabel}`}
            </Button>
            {!canRead && <span className="text-xs text-slate-500">Connect {qbLabel} first.</span>}
            {found && <span className="text-xs text-slate-500">Searched {when(found.at)} by {found.by} · {found.vendorsScanned} vendors paid by check since {fmtDate(found.since)}</span>}
          </div>

          {found && found.suggestions.length === 0 && (
            <p className="text-xs text-slate-400" data-testid="text-payee-none">No vendor paid by check has a name like this store's organization, store name or Printavo names. Add “Payee:” and “Mail to:” lines to the store Notes instead.</p>
          )}

          {found?.suggestions.map(s => {
            const mismatch = incomplete?.nameOnly && !incomplete.compatibleVendorIds?.includes(s.vendorId);
            return (
            <div key={s.vendorId} className="rounded-md border border-slate-700 bg-slate-900 px-3 py-2" data-testid={`card-payee-suggestion-${s.vendorId}`}>
              <div className="flex items-start justify-between gap-2 flex-wrap">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white">{s.displayName}</p>
                  {s.companyName && s.companyName !== s.displayName && <p className="text-xs text-slate-400">Company: {s.companyName}</p>}
                  <p className="text-xs text-slate-300">Check would print: <span className="font-semibold">“{s.printOnCheckName}”</span></p>
                  <p className="text-xs text-slate-500">{s.addressText || "No address on file"}</p>
                </div>
                {canRead && !locked && !mismatch && s.addressComplete && picking !== s.vendorId && (
                  <Button size="sm" variant="outline" onClick={() => { setPicking(s.vendorId); setReason(""); }}
                    className="border-slate-600 text-slate-200 hover:bg-slate-800" data-testid={`button-pick-payee-${s.vendorId}`}>
                    <UserCheck size={13} className="mr-1.5" /> Use this payee
                  </Button>
                )}
              </div>
              {mismatch && <p className="text-xs text-amber-300">The vendor or printed name doesn’t match “{incomplete.fragment}”. Verify the store Notes before selecting a payee.</p>}
              {!s.addressComplete && <p className="text-xs text-amber-300 mt-1">{qbLabel} has no complete mailing address. Verify the destination before using this vendor.</p>}
              {!s.addressComplete && canRead && !locked && !mismatch && <CheckOnlyAddress key={s.evidence} suggestion={s} busy={choose.isPending || lookup.isPending} save={choose.mutate}/>}
              <p className="text-xs text-slate-400 mt-1.5">
                {s.checkCount} check{s.checkCount === 1 ? "" : "s"} · {s.recentChecks.map(c => `${fmtDate(c.date)} ${fmtMoney(c.amount)}${c.hubCheck ? " (Hub)" : ""}`).join(" · ")}
              </p>
              <ul className="mt-1 text-xs text-slate-300 list-disc pl-4 space-y-0.5">{s.reasons.map(r => <li key={r}>{r}</li>)}</ul>
              {!mismatch && picking === s.vendorId && (
                <div className="space-y-2 pt-2" data-testid="form-payee-pick">
                  <Textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} maxLength={1000}
                    placeholder={`Why is “${s.displayName}” this store's payee? (required)`} className="bg-slate-950 border-slate-700 text-sm" data-testid="input-payee-pick-reason" />
                  <div className="flex gap-2">
                    <Button size="sm" disabled={reason.trim().length < 3 || choose.isPending} onClick={() => choose.mutate({ choice: "pick", vendorId: s.vendorId, reason })}
                      className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-save-payee-pick">
                      {choose.isPending && <Loader2 size={13} className="mr-1.5 animate-spin" />} {incomplete?.nameOnly ? "Save for confirmation" : "Save payee"}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => { setPicking(null); setReason(""); }} className="text-slate-400">Cancel</Button>
                  </div>
                </div>
              )}
            </div>
          );})}
        </>
      )}
    </div>
  );
}
