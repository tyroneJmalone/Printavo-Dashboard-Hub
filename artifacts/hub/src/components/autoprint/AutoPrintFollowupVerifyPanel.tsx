import { useState } from "react";
import {
  useResolveAutoPrintFollowup,
  type AutoPrintFollowupPreview,
  type AutoPrintFollowupVerification,
  type AutoPrintFollowupVerificationItem,
} from "@workspace/api-client-react";
import { AlertTriangle, CheckCircle2, CircleDashed, HelpCircle, Loader2, XCircle } from "lucide-react";

const GROUPS: { outcome: AutoPrintFollowupVerificationItem["outcome"]; title: string; icon: typeof CheckCircle2; tone: string }[] = [
  { outcome: "confirmed", title: "Confirmed in Printavo", icon: CheckCircle2, tone: "text-emerald-300" },
  { outcome: "remaining", title: "Still remaining", icon: CircleDashed, tone: "text-sky-300" },
  { outcome: "unknown", title: "Cannot be established", icon: HelpCircle, tone: "text-amber-300" },
  { outcome: "conflict", title: "Conflicts (left untouched)", icon: XCircle, tone: "text-red-300" },
];

function errMessage(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { data?: { error?: string }; message?: string };
  return e.data?.error ?? e.message;
}

/**
 * Shows a read-only live verification of a held correction. The admin must
 * tick every unconfirmed item before releasing the hold (no Printavo writes)
 * or staging a new correction (which still needs its own confirmation).
 */
export function AutoPrintFollowupVerifyPanel({ verification, onClose, onStaged, onReleased, onSettled }: {
  verification: AutoPrintFollowupVerification;
  onClose: () => void;
  onStaged: (preview: AutoPrintFollowupPreview) => void;
  onReleased: (message: string) => void;
  onSettled: () => void;
}) {
  const [acks, setAcks] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const resolve = useResolveAutoPrintFollowup();
  const pending = verification.items.filter((i) => i.outcome !== "confirmed");
  const allAcked = pending.every((i) => acks.includes(i.key));
  const blocked = verification.blockers.length > 0;
  const toggle = (key: string) => setAcks((cur) => cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]);

  const run = (action: "release" | "stage") => {
    setError(null);
    resolve.mutate({ verificationId: verification.verificationId, data: { action, acknowledged: acks, note: note.trim() || null } }, {
      onSuccess: (r) => {
        if (action === "stage" && r.preview) onStaged(r.preview);
        else onReleased(`Hold on #${verification.visualId} released. No Printavo changes were made.`);
      },
      onError: (e) => setError(`${errMessage(e) ?? "Resolution failed"}. Nothing further was applied; verify again before any other action.`),
      onSettled,
    });
  };

  return (
    <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2.5" data-testid="panel-followup-verify">
      <div className="flex flex-wrap items-center gap-2 text-slate-300">
        <span className="font-semibold">Live verification · #{verification.visualId}</span>
        <span className="text-slate-500">read-only check by {verification.actor}; nothing was changed</span>
      </div>
      {blocked && (
        <div role="alert" className="mt-2 flex gap-2 rounded border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-red-200" data-testid="text-followup-verify-blocker">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />{verification.blockers.join(" ")}
        </div>
      )}
      <div className="mt-2 space-y-2">
        {GROUPS.map(({ outcome, title, icon: Icon, tone }) => {
          const items = verification.items.filter((i) => i.outcome === outcome);
          if (!items.length) return null;
          return (
            <div key={outcome} data-testid={`group-followup-verify-${outcome}`}>
              <div className={`flex items-center gap-1.5 text-[11px] uppercase tracking-wide ${tone}`}><Icon size={12} /> {title}</div>
              <ul className="mt-1 space-y-1">
                {items.map((i) => (
                  <li key={i.key} className="rounded border border-slate-800 bg-[#020617] px-2 py-1.5">
                    <label className="flex items-start gap-2">
                      {outcome !== "confirmed" && (
                        <input type="checkbox" className="mt-0.5 accent-[#059669]" checked={acks.includes(i.key)} onChange={() => toggle(i.key)}
                          disabled={resolve.isPending} data-testid={`checkbox-followup-ack-${i.key}`} />
                      )}
                      <span>
                        <span className="text-slate-200">{i.label}</span>
                        <span className="block text-slate-400">{i.detail}</span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
      {pending.length > 0 && (
        <p className="mt-2 text-slate-400">Tick each item after checking it yourself in Printavo. Nothing is resent automatically.</p>
      )}
      <input type="text" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Optional note for the history"
        className="mt-2 w-full rounded border border-slate-700 bg-[#020617] px-2 py-1 text-slate-200" data-testid="input-followup-verify-note" />
      {error && <div role="alert" className="mt-2 text-red-300" data-testid="text-followup-verify-error">{error}</div>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={blocked || !allAcked || resolve.isPending} onClick={() => run("release")}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-600 bg-slate-800 px-3 py-1.5 text-slate-100 disabled:opacity-40" data-testid="button-followup-release">
          {resolve.isPending && <Loader2 size={13} className="animate-spin" />} Release hold (no Printavo changes)
        </button>
        <button type="button" disabled={!verification.canStage || !allAcked || resolve.isPending} onClick={() => run("stage")}
          title={verification.canStage ? undefined : "Only remaining changes without conflicts can be staged"}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[#059669]/40 bg-[#059669]/15 px-3 py-1.5 text-[#10b981] disabled:opacity-40" data-testid="button-followup-stage">
          Stage correction for remaining changes
        </button>
        <button type="button" disabled={resolve.isPending} onClick={onClose} className="rounded-lg px-3 py-1.5 text-slate-400 hover:text-slate-200" data-testid="button-followup-verify-cancel">Cancel</button>
      </div>
      <p className="mt-1.5 text-[11px] text-slate-500">Staging creates a new preview that you confirm separately. Releasing keeps full history and never prints.</p>
    </div>
  );
}
