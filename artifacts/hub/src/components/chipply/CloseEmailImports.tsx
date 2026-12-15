import { useState } from "react";
import { Link } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Mail, RefreshCw, ChevronDown, ChevronRight } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { getListChipplyStoresQueryKey, getListDetectedChipplyStoresQueryKey } from "@workspace/api-client-react";

interface ImportRow {
  messageId: string;
  conversationId: string;
  subject: string | null;
  deliveredAt: string | null;
  salesId: string | null;
  outcome: string;
  detail: string | null;
  storeId: string | null;
  storeName: string | null;
  processedAt: string;
}
interface RunSummary { conversationsChecked: number; messagesExamined: number; created: Array<{ salesId: string; storeName: string; storeId: string }>; updated: Array<{ salesId: string; storeName: string; storeId: string }>; outcomes: Record<string, number> }
interface Status { configured: boolean; running: boolean; scheduled: boolean; lastRun: { at: string; trigger: string; summary?: RunSummary; error?: string } | null }

const OUTCOME_LABEL: Record<string, string> = {
  created: "Store created",
  updated_from_newer_email: "Refreshed from newer email",
  already_in_hub: "Already in the Hub",
  no_orders: "Skipped: 0 orders",
  no_sales_id: "Needs review: no Sales ID",
  multiple_sales_ids: "Needs review: several Sales IDs",
  not_from_chipply: "Skipped: not sent by Chipply",
  manual_fetch: "Fetched from store page",
  unreadable: "Needs review: unreadable",
};
const NEEDS_REVIEW = new Set(["no_sales_id", "multiple_sales_ids", "unreadable"]);

const fmt = (v: string | null) =>
  v ? new Date(v).toLocaleString([], { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
const missiveUrl = (id: string) => `https://mail.missiveapp.com/#inbox/conversations/${encodeURIComponent(id)}`;

/** Automatic Sales → Chipply Stores creation from Chipply close emails in Missive. */
export function CloseEmailImports() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const q = useQuery({ queryKey: ["chipply-close-email-imports"], queryFn: () => apiFetch<{ status: Status; imports: ImportRow[] }>("/chipply/close-email-imports") });
  const run = useMutation({
    mutationFn: () => apiFetch<{ summary: RunSummary | null; running?: boolean }>("/chipply/close-email-imports/run", { method: "POST" }),
    onSuccess: ({ summary }) => {
      if (!summary) {
        setMessage("Still searching Missive (the first search of every inbox takes a few minutes). Refresh this page shortly to see the results.");
        qc.invalidateQueries({ queryKey: ["chipply-close-email-imports"] });
        return;
      }
      const n = summary.created.length;
      const u = summary.updated.length;
      const parts = [
        n > 0 ? `created ${n} store${n === 1 ? "" : "s"} (${summary.created.map((c) => c.storeName).join(", ")})` : null,
        u > 0 ? `refreshed ${u} from newer emails` : null,
      ].filter(Boolean);
      setMessage(`Checked ${summary.messagesExamined} new close email${summary.messagesExamined === 1 ? "" : "s"}; ${parts.length ? parts.join("; ") : "no store changes"}.`);
      qc.invalidateQueries({ queryKey: ["chipply-close-email-imports"] });
      qc.invalidateQueries({ queryKey: getListChipplyStoresQueryKey() });
      qc.invalidateQueries({ queryKey: getListDetectedChipplyStoresQueryKey() });
    },
    onError: (err) => setMessage(err instanceof Error ? err.message : "Check failed"),
  });

  const status = q.data?.status;
  const rows = q.data?.imports ?? [];
  const created = rows.filter((r) => r.outcome === "created").length;
  const review = rows.filter((r) => NEEDS_REVIEW.has(r.outcome)).length;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl px-4 py-3 space-y-2" data-testid="panel-close-email-imports">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <button type="button" onClick={() => setOpen((o) => !o)} className="flex items-center gap-2 text-left">
          {open ? <ChevronDown size={14} className="text-slate-400" /> : <ChevronRight size={14} className="text-slate-400" />}
          <Mail size={16} className="text-[#34d399]" />
          <span className="text-sm font-semibold text-white">Automatic from close emails</span>
          <span className="text-xs text-slate-400">
            {status?.scheduled ? "checks every 30 min" : "check manually here"}
            {status?.lastRun ? ` · last checked ${fmt(status.lastRun.at)}` : ""}
            {created > 0 ? ` · ${created} created` : ""}
            {review > 0 ? ` · ${review} need review` : ""}
          </span>
        </button>
        <Button size="sm" variant="outline" disabled={run.isPending || status?.configured === false} onClick={() => { setMessage(null); run.mutate(); }} data-testid="button-check-close-emails">
          <RefreshCw size={14} className={`mr-1.5 ${run.isPending ? "animate-spin" : ""}`} />
          {run.isPending ? "Checking…" : "Check now"}
        </Button>
      </div>
      {message && <p className="text-xs text-slate-300" data-testid="text-close-email-result">{message}</p>}
      {status?.lastRun?.error && <p className="text-xs text-amber-400">Last check failed: {status.lastRun.error}</p>}
      {open && (
        <div className="space-y-2 pt-1">
          <p className="text-xs text-slate-400">
            Reads Chipply "Web Store Closed" emails in Missive (delivered Oct 1, 2026 or later): those labeled Merch Payouts and also
            any in other inboxes the connected Missive account can see, so untagged emails are not missed. Only emails sent by
            chipply.com are used. A store is
            created only from the exact Sales ID in the email's Chipply link, never by name. Stores already in the Hub are left
            unchanged; a store created here is refreshed from a newer close email only until someone edits it or imports its Sales
            Report. The email's fundraising figure is not a payout; checks still need the Sales Report.
          </p>
          {rows.length === 0 ? (
            <p className="text-xs text-slate-500">No close emails checked yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-slate-500 text-left">
                  <tr><th className="py-1 pr-3">Email</th><th className="py-1 pr-3">Sales ID</th><th className="py-1 pr-3">Result</th><th className="py-1">Delivered</th></tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.messageId} className="border-t border-slate-800 align-top">
                      <td className="py-1 pr-3">
                        <a href={missiveUrl(r.conversationId)} target="_blank" rel="noreferrer" className="text-slate-200 hover:text-white underline-offset-2 hover:underline">
                          {(r.subject ?? "").replace(/\s*[-–—]\s*Web Store Closed\s*$/i, "") || "Close email"}
                        </a>
                      </td>
                      <td className="py-1 pr-3 text-slate-300 tabular-nums">{r.salesId ?? "—"}</td>
                      <td className="py-1 pr-3">
                        {r.storeId ? (
                          <Link href={`/chipply/${r.storeId}`} className={r.outcome === "created" || r.outcome === "updated_from_newer_email" ? "text-[#34d399] hover:underline" : "text-slate-300 hover:underline"}>
                            {OUTCOME_LABEL[r.outcome] ?? r.outcome}
                          </Link>
                        ) : (
                          <span className={NEEDS_REVIEW.has(r.outcome) ? "text-amber-400" : "text-slate-400"} title={r.detail ?? undefined}>
                            {OUTCOME_LABEL[r.outcome] ?? r.outcome}
                          </span>
                        )}
                      </td>
                      <td className="py-1 text-slate-400 whitespace-nowrap">{fmt(r.deliveredAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
