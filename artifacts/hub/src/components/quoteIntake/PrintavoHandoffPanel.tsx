import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { CheckCircle2, Loader2, ShieldAlert, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";

/**
 * Development-only Printavo handoff check for one quote intake. "Check" runs
 * the same reads CONFIRM QUOTE makes and lists every precondition. "Run mock
 * write" builds the exact quoteCreate request and gives it to a mock writer —
 * nothing reaches Printavo. For the one approved Beercelona pilot an admin can
 * also record a review (production due time, exact request and total); the
 * live button only appears when the server reports every live gate open,
 * which is never the case while the live switch is off.
 */

interface CheckItem { code: string; ok: boolean; message: string }
interface HandoffRow { status: "claimed" | "created" | "unknown"; resultQuoteId: string | null; resultVisualId: number | null; requestDigest: string; error: string | null }
interface PilotReview { reviewedBy: string; reviewedAt: string; total: string; productionDueAt: string; draftRevision: number }
interface Readiness {
  checks: CheckItem[];
  eligibleForMock: boolean;
  eligibleForLive: boolean;
  draftRevision: number | null;
  preview: { requestDigest: string; requestPreview: string } | null;
  pricing: Array<{ garmentId: string; quantity: number; unitPrice: number; total: number }> | null;
  productionDueAt: string | null;
  existing: HandoffRow | null;
  live: HandoffRow | null;
  review: PilotReview | null;
  productionDueIsPreview?: boolean;
  productionDueSource?: "reviewed" | "default" | "override" | null;
  customerDueDate?: string | null;
  defaultProductionDueAt?: string | null;
  requestedProductionDueAt?: string | null;
  reviewBlockers?: string[];
}

const LIVE_PHRASE = "CREATE BEERCELONA TEST QUOTE";
/** Mirrors the server's REVIEW_REQUIRED checks. */
const REVIEW_CODES = ["environment", "intake_real", "intake_complete", "draft_open", "request_preserved", "customer_contact", "production_date", "product_pricing", "pilot_target", "live_once"];
const DUE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;
const totalOf = (r: Readiness) => r.pricing ? r.pricing.reduce((t, p) => t + p.total, 0).toFixed(2) : null;

const LABEL: Record<string, string> = {
  environment: "Development Hub",
  intake_real: "Real request (not synthetic)",
  intake_complete: "Nothing missing",
  draft_open: "Draft still open",
  request_preserved: "Draft matches the request",
  customer_contact: "Unique verified customer and contact",
  product_pricing: "Exact product and Hub pricing",
  production_date: "Production due date and time",
  safe_initial_state: "Private, safe starting state in Printavo",
  existing_handoff: "No earlier mock handoff",
  pilot_target: "Approved pilot (Beercelona / Tyler Gauthier)",
  pilot_review: "Admin review of the exact request",
  live_gate: "Live switch",
  live_once: "One-time live pilot unused",
};

const api = (path: string) => `${import.meta.env.BASE_URL}api/quote-drafts/intake/${path}`;

export function PrintavoHandoffPanel({ intakeId }: { intakeId: string }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [phrase, setPhrase] = useState("");
  const [livePhrase, setLivePhrase] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [reviewError, setReviewError] = useState<string | null>(null);
  const check = useMutation({
    mutationFn: (previewDue?: string) => customFetch<Readiness>(api(`requests/${intakeId}/printavo-handoff${previewDue ? `?productionDueAt=${encodeURIComponent(previewDue)}` : ""}`)),
    onSuccess: (r) => setReadiness(r),
    onError: (err: Error) => toast({ title: "Check failed", description: err.message, variant: "destructive" }),
  });
  // Keep the entered time across rechecks; prefill once from a saved review or the requested time in the pilot's history.
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || !readiness) return;
    const known = (readiness.productionDueSource === "reviewed" ? readiness.productionDueAt : null)
      ?? readiness.defaultProductionDueAt ?? readiness.requestedProductionDueAt ?? null;
    if (known) { prefilled.current = true; setDueAt((cur) => cur || known); }
  }, [readiness]);
  // A review counts only while it still matches the exact request, total, times and revision.
  const hasReview = readiness?.checks.find((c) => c.code === "pilot_review")?.ok === true;
  // Every check carries the entered time until a review saves one, so a recheck never drops it.
  const runCheck = () => check.mutate(!hasReview && DUE_RE.test(dueAt) ? dueAt : undefined);
  const post = <T,>(path: string, body: unknown) => customFetch<T>(api(`requests/${intakeId}/printavo-handoff${path}`), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const review = useMutation({
    mutationFn: () => post<PilotReview>("/review", {
      revision: readiness?.draftRevision, productionDueAt: readiness?.productionDueAt,
      requestDigest: readiness?.preview?.requestDigest, total: readiness ? totalOf(readiness) : null,
      requestPreview: readiness?.preview?.requestPreview,
    }),
    onMutate: () => setReviewError(null),
    onSuccess: () => { toast({ title: "Review recorded", description: "Nothing was sent to Printavo." }); check.mutate(undefined); },
    onError: (err: Error) => { setReviewError(err.message); toast({ title: "Review refused", description: err.message, variant: "destructive" }); },
  });
  const live = useMutation({
    mutationFn: () => post<{ outcome: string; handoff: HandoffRow; statusWarning?: string | null }>("/live", {
      confirmation: livePhrase, revision: readiness?.draftRevision, requestDigest: readiness?.preview?.requestDigest,
    }),
    onSuccess: (r) => {
      toast({ title: r.outcome === "duplicate" ? "Already created" : "Test quote created in Printavo", description: r.statusWarning ?? `Quote ${r.handoff.resultVisualId ?? r.handoff.resultQuoteId}.` });
      setLivePhrase("");
      check.mutate(undefined);
    },
    onError: (err: Error) => { toast({ title: "Live write refused or uncertain", description: err.message, variant: "destructive" }); check.mutate(undefined); },
  });
  const reconcile = useMutation({
    mutationFn: () => post<{ outcome: string }>("/live/reconcile", {}),
    onSuccess: () => { toast({ title: "Reconciled", description: "The uncertain attempt was matched to one Printavo quote." }); check.mutate(undefined); },
    onError: (err: Error) => toast({ title: "Still locked", description: err.message, variant: "destructive" }),
  });
  const ok = (code: string) => readiness?.checks.find((c) => c.code === code)?.ok === true;
  // The server lists the reasons; an older API without that field falls back to the same review checks.
  const reviewBlockers = readiness?.reviewBlockers ?? (readiness
    ? readiness.checks.filter((c) => REVIEW_CODES.includes(c.code) && !c.ok).map((c) => c.message)
      .concat(readiness.checks.find((c) => c.code === "pilot_review")?.ok ? ["This exact request is already reviewed."] : [])
    : []);
  const reviewable = Boolean(readiness?.preview) && reviewBlockers.length === 0;
  const previewMatchesInput = readiness?.productionDueAt === dueAt;
  const mock = useMutation({
    mutationFn: () => customFetch<{ outcome: string; handoff: HandoffRow }>(api(`requests/${intakeId}/printavo-handoff/mock`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmation: phrase, revision: readiness?.draftRevision }),
    }),
    onSuccess: (r) => {
      toast({ title: r.outcome === "duplicate" ? "Already recorded" : "Mock write recorded", description: "Nothing was sent to Printavo." });
      setPhrase("");
      void qc.invalidateQueries({ queryKey: ["quote-intake"] });
      check.mutate(undefined);
    },
    onError: (err: Error) => toast({ title: "Mock write refused", description: err.message, variant: "destructive" }),
  });

  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-slate-400">
        Development check only. Uses the same verification as CONFIRM QUOTE (customer, product, vendor cost, pricing,
        Printavo matrices) and builds the exact quote request. The write goes to a <span className="text-slate-200">mock</span>; live creation is blocked.
      </p>
      <div>
        <Button size="sm" variant="outline" onClick={runCheck} disabled={check.isPending}>
          {check.isPending && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />}Check readiness
        </Button>
      </div>
      {readiness && (
        <>
          <ul className="flex flex-col gap-1.5">
            {readiness.checks.map((c) => (
              <li key={c.code} className="flex gap-2">
                {c.ok ? <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" /> : <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />}
                <span><span className="text-slate-200">{LABEL[c.code] ?? c.code}:</span> <span className="text-slate-400">{c.message}</span></span>
              </li>
            ))}
          </ul>
          {readiness.existing && (
            <p className="text-xs text-amber-300">
              Mock handoff {readiness.existing.status}{readiness.existing.resultQuoteId ? ` (${readiness.existing.resultQuoteId})` : ""}
              {readiness.existing.error ? ` — ${readiness.existing.error}` : ""}
            </p>
          )}
          {readiness.pricing && (
            <p className="text-xs text-slate-300">
              Hub pricing (existing rules): {readiness.pricing.map((p) => `${p.quantity} × $${p.unitPrice.toFixed(2)}`).join(", ")} — total <span className="text-slate-100">${totalOf(readiness)}</span>
            </p>
          )}
          <p className="text-xs text-slate-300" data-testid="due-dates">
            Customer due: <span className="text-slate-100">{readiness.customerDueDate ?? "not set"}</span>
            {" · "}Production due: <span className="text-slate-100">{readiness.productionDueAt ?? "not set"}</span>
            {readiness.productionDueSource === "default" && " (default: 2 calendar days before, 5 p.m. Eastern — not reviewed yet)"}
            {readiness.productionDueSource === "override" && " (your typed time — not saved until you record the review)"}
            {readiness.productionDueSource === "reviewed" && " (reviewed)"}
          </p>
          {readiness.review && !hasReview && (
            <p className="text-xs text-amber-300">An earlier review no longer matches (a date, the request or the total changed). Review again.</p>
          )}
          {!hasReview && (
            <div className="flex flex-col gap-1.5 rounded-lg border border-slate-800 p-2.5">
              <span className="text-xs text-slate-300">Step 1 — Production due time (prefilled with the default; change it to override. Not saved until you record the review)</span>
              <div className="flex items-center gap-2">
                <Input value={dueAt} onChange={(e) => setDueAt(e.target.value)} placeholder="Production due, e.g. 2026-12-10T12:00:00-05:00" className="h-8 max-w-[320px] text-xs" />
                <Button size="sm" variant="outline" onClick={() => check.mutate(dueAt)} disabled={!DUE_RE.test(dueAt) || check.isPending}>
                  {check.isPending && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />}Preview with this time
                </Button>
              </div>
            </div>
          )}
          {readiness.preview && (
            <details className="text-xs">
              <summary className="cursor-pointer text-slate-400">Exact Printavo request (not sent)</summary>
              <pre className="mt-2 whitespace-pre-wrap break-all bg-slate-950 border border-slate-800 rounded-lg p-3 text-slate-300">{readiness.preview.requestPreview}</pre>
            </details>
          )}
          {hasReview && readiness.review ? (
            <p className="text-xs text-emerald-300">
              Review recorded by {readiness.review!.reviewedBy}: ${readiness.review!.total}, due {readiness.review!.productionDueAt}, revision {readiness.review!.draftRevision}.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5 rounded-lg border border-slate-800 p-2.5">
              <span className="text-xs text-slate-300">Step 2 — Record review of the exact request above (Hub only; nothing is sent)</span>
              <div>
                <Button size="sm" onClick={() => review.mutate()} disabled={!reviewable || !previewMatchesInput || review.isPending || check.isPending}>
                  {review.isPending && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />}
                  {reviewable ? `Record review: ${totalOf(readiness)}, due ${readiness.productionDueAt}` : "Record review"}
                </Button>
              </div>
              {!reviewable && (
                <ul className="text-xs text-amber-300 list-disc pl-4" data-testid="review-blockers">
                  {(reviewBlockers.length ? reviewBlockers : ["Preview with a production due time first (Step 1)."]).map((b) => <li key={b}>{b}</li>)}
                </ul>
              )}
              {reviewable && !previewMatchesInput && (
                <p className="text-xs text-amber-300">The time in Step 1 differs from the previewed one. Press "Preview with this time" again first.</p>
              )}
              {reviewError && <p className="text-xs text-red-300" data-testid="review-error">Last review refused: {reviewError}</p>}
            </div>
          )}
          {readiness.live && (
            <p className="text-xs text-amber-300">
              Live pilot {readiness.live.status}{readiness.live.resultVisualId ? ` (#${readiness.live.resultVisualId})` : readiness.live.resultQuoteId ? ` (${readiness.live.resultQuoteId})` : ""}
              {readiness.live.error ? ` — ${readiness.live.error}` : ""}
            </p>
          )}
          {readiness.live?.status === "unknown" && (
            <Button size="sm" variant="outline" onClick={() => reconcile.mutate()} disabled={reconcile.isPending}>
              {reconcile.isPending && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />}Check Printavo for the uncertain attempt (read-only)
            </Button>
          )}
          {readiness.eligibleForLive ? (
            <div className="flex items-center gap-2">
              <Input value={livePhrase} onChange={(e) => setLivePhrase(e.target.value)} placeholder={`Type "${LIVE_PHRASE}"`} className="h-8 max-w-[300px]" />
              <Button size="sm" variant="destructive" onClick={() => live.mutate()} disabled={livePhrase !== LIVE_PHRASE || live.isPending}>
                {live.isPending && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />}Create the one test quote
              </Button>
            </div>
          ) : (
            <div className="flex items-start gap-2 text-xs text-amber-300">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>Live creation is off. It needs the verified Printavo starting state, the live switch, and an admin review of this exact request.</span>
            </div>
          )}
          {/* The mock re-checks with the saved (reviewed) time only, so it is offered only after a review and never on a preview. */}
          {readiness.eligibleForMock && hasReview && readiness.productionDueIsPreview !== true && (
            <div className="flex items-center gap-2">
              <Input value={phrase} onChange={(e) => setPhrase(e.target.value)} placeholder='Type "CONFIRM QUOTE"' className="h-8 max-w-[220px]" />
              <Button size="sm" onClick={() => mock.mutate()} disabled={phrase !== "CONFIRM QUOTE" || mock.isPending}>
                {mock.isPending && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />}Run mock write
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
