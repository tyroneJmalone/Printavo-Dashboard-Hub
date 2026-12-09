import { Link } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { formatDistanceToNow } from "date-fns";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

/**
 * Voice Quote Queue: Tyler's comments on the one pinned Missive conversation
 * each become ONE unsent Printavo quote immediately (his standing approval).
 * This panel shows what the monitor did and offers a manual "Check now".
 */

interface QueueRow {
  commentId: string;
  commentCreatedAt: string;
  status: "processing" | "created" | "held" | "ignored" | "duplicate" | "failed";
  reason: string | null;
  intakeId: string | null;
  intakeReference: string | null;
  visualId: number | null;
  total: string | null;
  detail: { readBy?: "rules" | "ai"; accepted?: boolean; canonical?: string } | null;
}
interface QueueOverview {
  conversationId: string;
  state: { startedAt: string; lastCheckAt: string | null; lastResult: string | null } | null;
  rows: QueueRow[];
  format: string[];
  blockers: string[];
}
interface QueueCheckResult { ran: boolean; message: string; commentsRead: number }

const url = (path: string) => `${import.meta.env.BASE_URL}api/quote-drafts/intake/${path}`;
const KEY = ["quote-intake", "queue"];

const STATUS: Record<QueueRow["status"], { label: string; cls: string }> = {
  created: { label: "Quote created", cls: "text-emerald-400" },
  held: { label: "Held — nothing created", cls: "text-amber-300" },
  duplicate: { label: "Possible duplicate — nothing created", cls: "text-amber-300" },
  ignored: { label: "Not Tyler's comment — ignored", cls: "text-slate-500" },
  failed: { label: "Needs manual check", cls: "text-red-400" },
  processing: { label: "Interrupted — needs manual check", cls: "text-red-400" },
};

export function VoiceQuoteQueuePanel() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const overview = useQuery({ queryKey: KEY, queryFn: () => customFetch<QueueOverview>(url("queue")), refetchInterval: 60_000 });
  const check = useMutation({
    mutationFn: () => customFetch<QueueCheckResult>(url("queue/check"), { method: "POST" }),
    onSuccess: (r) => {
      toast({ title: r.ran ? "Queue checked" : "Queue not checked", description: r.message });
      void qc.invalidateQueries({ queryKey: ["quote-intake"] });
    },
    onError: (err: Error) => toast({ title: "Queue check failed", description: err.message, variant: "destructive" }),
  });
  const data = overview.data;
  const on = data ? data.blockers.length === 0 : false;
  return (
    <div className="bg-[#0f172a] border border-slate-800 rounded-2xl p-4 flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-xs font-bold text-slate-400 uppercase tracking-wider">Voice Quote Queue</div>
          <p className="text-xs text-slate-400 mt-1">
            Each new comment Tyler writes on the Missive conversation “Voice Quote Queue” creates one unsent Printavo quote right away.
            Checked every 2 minutes. Each comment is used once; edits are not re-read. Unfamiliar wording is read by AI and every value is checked against the original words; anything unclear is held, not guessed.
          </p>
        </div>
        <Button onClick={() => check.mutate()} disabled={check.isPending || !on} className="bg-[#059669] hover:bg-[#047857] text-white shrink-0">
          {check.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
          Check queue now
        </Button>
      </div>
      {overview.isLoading && <p className="text-xs text-slate-500">Loading…</p>}
      {data && (
        <>
          <p className={`text-xs ${on ? "text-emerald-400" : "text-amber-300"}`}>
            {on ? "Monitoring is on." : `Monitoring is off. ${data.blockers.join(" ")}`}
            {data.state?.lastCheckAt && <span className="text-slate-500"> · Last check {formatDistanceToNow(new Date(data.state.lastCheckAt), { addSuffix: true })}: {data.state.lastResult}</span>}
          </p>
          <details className="text-xs text-slate-400">
            <summary className="cursor-pointer text-slate-300">Comment format</summary>
            <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-[#020617] border border-slate-800 p-3 text-slate-300">{data.format.join("\n")}</pre>
          </details>
          {data.rows.length === 0 ? (
            <p className="text-xs text-slate-500">No queue comments processed yet.</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-1 pr-3 font-medium">Comment</th>
                  <th className="py-1 pr-3 font-medium">Result</th>
                  <th className="py-1 font-medium">Details</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.commentId} className="border-t border-slate-800 align-top">
                    <td className="py-1.5 pr-3 text-slate-400 whitespace-nowrap">{new Date(r.commentCreatedAt).toLocaleString()}</td>
                    <td className={`py-1.5 pr-3 ${STATUS[r.status].cls}`}>
                      {STATUS[r.status].label}
                      {r.detail?.readBy === "ai" && <span className="ml-1.5 rounded border border-sky-500/30 bg-sky-500/10 px-1 text-[10px] text-sky-300">Read by AI</span>}
                    </td>
                    <td className="py-1.5 text-slate-300">
                      <span className="flex flex-col gap-0.5">
                        {(r.intakeId || r.visualId) && (
                          <span>
                            {r.intakeId && <Link href={`/ai-quotes/intake/${r.intakeId}`} className="text-emerald-400 hover:underline">{r.intakeReference}</Link>}
                            {r.visualId && <> · Printavo quote #{r.visualId}</>}
                            {r.total && <> · ${r.total}</>}
                          </span>
                        )}
                        {r.reason && <span className="text-slate-400">{r.reason}</span>}
                        {r.detail?.canonical && (
                          <details>
                            <summary className="cursor-pointer text-slate-500">How the Hub read it</summary>
                            <pre className="mt-1 whitespace-pre-wrap text-slate-400">{r.detail.canonical}</pre>
                          </details>
                        )}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  );
}
