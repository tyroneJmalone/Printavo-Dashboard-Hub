import { useState } from "react";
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
 * nothing reaches Printavo. There is no live button.
 */

interface CheckItem { code: string; ok: boolean; message: string }
interface HandoffRow { status: "claimed" | "created" | "unknown"; resultQuoteId: string | null; requestDigest: string; error: string | null }
interface Readiness {
  checks: CheckItem[];
  eligibleForMock: boolean;
  eligibleForLive: false;
  draftRevision: number | null;
  preview: { requestDigest: string; requestPreview: string } | null;
  existing: HandoffRow | null;
}

const LABEL: Record<string, string> = {
  environment: "Development Hub",
  intake_real: "Real request (not synthetic)",
  intake_complete: "Nothing missing",
  draft_open: "Draft still open",
  request_preserved: "Draft matches the request",
  customer_contact: "Unique verified customer and contact",
  product_pricing: "Exact product and Hub pricing",
  safe_initial_state: "Private, safe starting state in Printavo",
  live_writer: "Live writer",
  existing_handoff: "No earlier handoff",
};

const api = (path: string) => `${import.meta.env.BASE_URL}api/quote-drafts/intake/${path}`;

export function PrintavoHandoffPanel({ intakeId }: { intakeId: string }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [phrase, setPhrase] = useState("");
  const check = useMutation({
    mutationFn: () => customFetch<Readiness>(api(`requests/${intakeId}/printavo-handoff`)),
    onSuccess: (r) => setReadiness(r),
    onError: (err: Error) => toast({ title: "Check failed", description: err.message, variant: "destructive" }),
  });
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
      check.mutate();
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
        <Button size="sm" variant="outline" onClick={() => check.mutate()} disabled={check.isPending}>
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
          {readiness.preview && (
            <details className="text-xs">
              <summary className="cursor-pointer text-slate-400">Exact Printavo request (not sent)</summary>
              <pre className="mt-2 whitespace-pre-wrap break-all bg-slate-950 border border-slate-800 rounded-lg p-3 text-slate-300">{readiness.preview.requestPreview}</pre>
            </details>
          )}
          <div className="flex items-start gap-2 text-xs text-amber-300">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>Live creation stays off until Printavo's starting status, its automations and customer-portal visibility are verified.</span>
          </div>
          {readiness.eligibleForMock && (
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
