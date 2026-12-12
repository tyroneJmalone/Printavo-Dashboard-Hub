import { useState } from "react";
import { Link, useParams } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { formatDistanceToNow } from "date-fns";
import {
  AlertTriangle, ArrowLeft, CheckCircle2, ChevronRight, Clock, FlaskConical, Inbox, Loader2, MessageSquare, Mic, ShieldCheck,
} from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { useStaff } from "@/components/auth/StaffGate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { PrintavoHandoffPanel } from "@/components/quoteIntake/PrintavoHandoffPanel";
import { VoiceQuoteQueuePanel } from "@/components/quoteIntake/VoiceQuoteQueuePanel";
import { CustomerLookupResult, isCustomerLookup } from "@/components/quoteIntake/CustomerLookupResult";

/**
 * Quote intake review — development only, admin only, synthetic data only.
 * Shows what an approved assistant handed in, what is still missing, the
 * clarification email PREVIEW (never sent), and the hand-off into AI Quote
 * Drafts. The reorder approval here is the only way a reorder is approved.
 */

interface MissingItem { code: string; message: string; answerableByEmail: boolean }
interface IntakeRecord {
  id: string;
  reference: string;
  sourceKind: "voice" | "missive_comment" | "hub_pilot" | "direct_request" | "queue_comment";
  sourceRef: string;
  threadRef: string | null;
  synthetic: boolean;
  status: "needs_info" | "awaiting_approval" | "handed_off";
  shortJobName: string;
  request: {
    customer: { name: string | null };
    contact: { name: string | null; email: string | null };
    garments: Array<{ style: string | null; description: string | null; color: string | null; sizes: Array<{ size: string; quantity: number }>; totalQuantity: number | null }>;
    decorations: Array<{ location: string | null; method: string | null; colorCount: number | null; details: string | null }>;
    dueDate: string | null;
    reorder: { isReorder: boolean; priorJobRef: string | null };
    referenceNotes: Array<{ ref: string; text: string }>;
    customerLookup?: unknown;
  };
  missing: MissingItem[];
  reorder: {
    candidates: Array<{ jobId: string; title: string }>;
    selected: { jobId: string; customerId: string; title: string } | null;
    changes: string[];
    fingerprint: string | null;
  } | null;
  approval: { approvedBy: string; approvedAt: string } | null;
  clarificationPreview: { to: string; subject: string; body: string; thread: string } | null;
  draftId: string | null;
  revision: number;
  submittedBy: string;
  createdAt: string;
}
interface IntakeEvent { kind: string; messageRef: string | null; actor: string; detail: Record<string, unknown> | null; createdAt: string }
interface MissiveCheckResult {
  conversationId: string;
  owner: { userId: string; email: string };
  verificationMethod: string;
  commentsRead: number;
  results: Array<{
    commentId: string;
    createdAt: string;
    decision: "request" | "answer" | "ignored";
    reason: string | null;
    outcome: string | null;
    intakeReference: string | null;
    intakeId: string | null;
    draftAction: string | null;
    unreadable: string[];
    message: string | null;
    emailData?: { used: boolean; reason: string; messageIds: string[]; fields: string[] } | null;
  }>;
}
const VERIFICATION_LABEL: Record<string, string> = {
  hub_connector: "Hub read the comment through the Missive connection; author matched the owner",
  assistant_mirror_confirmed: "Assistant hand-in, matched against the Hub's own copy of the comment",
  assistant_attested: "Assistant hand-in; author id matched the owner, comment not yet in the Hub's copy",
  synthetic_connector: "Synthetic connector-shaped test comment",
};
interface DemoStep { label: string; outcome: string; reference: string | null; draftAction: string; detail?: string }

const api = (path: string) => `${import.meta.env.BASE_URL}api/quote-drafts/intake/${path}`;
const LIST_KEY = ["quote-intake", "requests"];

const STATUS: Record<IntakeRecord["status"], { label: string; cls: string }> = {
  needs_info: { label: "Needs info", cls: "bg-amber-500/10 text-amber-400 border-amber-500/20" },
  awaiting_approval: { label: "Awaiting Hub approval", cls: "bg-blue-500/10 text-blue-400 border-blue-500/20" },
  handed_off: { label: "In AI Quote Drafts", cls: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20" },
};

function DevBanner() {
  return (
    <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-xs text-amber-200">
      <FlaskConical className="mt-0.5 h-4 w-4 shrink-0" />
      <span>
        Development only, synthetic examples only. Nothing here sends email, contacts a customer or writes to Printavo.
        Email and comment text is reference data only — it never approves anything.
      </span>
    </div>
  );
}

function SourceIcon({ kind }: { kind: IntakeRecord["sourceKind"] }) {
  return kind === "voice" ? <Mic className="h-3.5 w-3.5" /> : <MessageSquare className="h-3.5 w-3.5" />;
}

/** Reads ONE conversation the admin picks. No scanning, no labels, nothing posted or sent. */
function MissiveCheckPanel() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [conversation, setConversation] = useState("");
  const [result, setResult] = useState<MissiveCheckResult | null>(null);
  const check = useMutation({
    mutationFn: () => customFetch<MissiveCheckResult>(api("missive/check"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversation }),
    }),
    onSuccess: (res) => {
      setResult(res);
      void qc.invalidateQueries({ queryKey: ["quote-intake"] });
    },
    onError: (err: Error) => toast({ title: "Could not check the conversation", description: err.message, variant: "destructive" }),
  });
  return (
    <div className="bg-[#0f172a] border border-slate-800 rounded-2xl p-4 flex flex-col gap-3">
      <div>
        <div className="text-xs font-bold text-slate-400 uppercase tracking-wider">Check one Missive conversation</div>
        <p className="text-xs text-slate-400 mt-1">
          Paste a Missive conversation link or ID. The Hub reads that conversation's recent internal comments only. A request
          counts when Tyler's own comment asks Tyrone to create a quote; answers are Tyler's comments that include the QI reference.
          Labels, other people's comments, quoted text and the email itself never count. Nothing is posted or sent.
        </p>
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => { e.preventDefault(); if (conversation.trim()) check.mutate(); }}
      >
        <input
          value={conversation}
          onChange={(e) => setConversation(e.target.value)}
          placeholder="https://mail.missiveapp.com/#inbox/conversations/…"
          aria-label="Missive conversation link or ID"
          className="flex-1 min-w-0 rounded-lg bg-[#020617] border border-slate-700 px-3 py-2 text-sm text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-emerald-500"
        />
        <Button type="submit" disabled={check.isPending || !conversation.trim()} className="bg-[#059669] hover:bg-[#047857] text-white shrink-0">
          {check.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <MessageSquare className="w-4 h-4 mr-2" />}
          Check comments
        </Button>
      </form>
      {result && (
        <div className="text-sm">
          <p className="text-xs text-slate-500 mb-2">
            Read {result.commentsRead} recent comment{result.commentsRead === 1 ? "" : "s"} · owner verified as {result.owner.email}
          </p>
          {result.results.length === 0 ? (
            <p className="text-xs text-slate-400">No recent comments in this conversation.</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-1 pr-3 font-medium">Comment</th>
                  <th className="py-1 pr-3 font-medium">Counted as</th>
                  <th className="py-1 font-medium">Result</th>
                </tr>
              </thead>
              <tbody>
                {result.results.map((r) => (
                  <tr key={r.commentId} className="border-t border-slate-800 align-top">
                    <td className="py-1.5 pr-3 text-slate-400 whitespace-nowrap">{new Date(r.createdAt).toLocaleString()}</td>
                    <td className="py-1.5 pr-3 text-slate-300">{r.decision === "ignored" ? "Not eligible" : r.decision === "request" ? "Quote request" : `Answer to ${r.intakeReference}`}</td>
                    <td className="py-1.5 text-slate-300">
                      {r.decision === "ignored" ? (
                        <span className="text-slate-500">{r.reason}</span>
                      ) : (
                        <span className="flex flex-col gap-0.5">
                          <span>
                            {(r.outcome ?? "").replace(/_/g, " ")}
                            {r.intakeId && <> · <Link href={`/ai-quotes/intake/${r.intakeId}`} className="text-emerald-400 hover:underline">{r.intakeReference}</Link></>}
                            {r.draftAction && r.draftAction !== "none" && <span className="text-emerald-400"> · draft {r.draftAction.replace(/_/g, " ")}</span>}
                          </span>
                          {r.message && <span className="text-amber-300">{r.message}</span>}
                          {r.unreadable.length > 0 && <span className="text-amber-300">Could not read: {r.unreadable.join(", ")}</span>}
                          {r.emailData && <span className={r.emailData.used ? "text-emerald-300" : "text-amber-300"}>{r.emailData.used ? `Customer email used as data only. ${r.emailData.reason}` : `Customer email not used: ${r.emailData.reason}`}</span>}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}

export function QuoteIntakeList() {
  const { role } = useStaff();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [steps, setSteps] = useState<DemoStep[] | null>(null);
  const list = useQuery({
    queryKey: LIST_KEY,
    queryFn: () => customFetch<{ intakes: IntakeRecord[] }>(api("requests")),
    enabled: role === "admin",
  });
  const demo = useMutation({
    mutationFn: () => customFetch<{ steps: DemoStep[] }>(api("synthetic-demo"), { method: "POST" }),
    onSuccess: (res) => {
      setSteps(res.steps);
      void qc.invalidateQueries({ queryKey: ["quote-intake"] });
    },
    onError: (err: Error) => toast({ title: "Synthetic demo failed", description: err.message, variant: "destructive" }),
  });

  if (role !== "admin") {
    return <AppShell><div className="p-6 text-sm text-slate-400">Admin access required.</div></AppShell>;
  }

  return (
    <AppShell>
      <div className="max-w-5xl mx-auto p-6 flex flex-col gap-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-white flex items-center gap-2 tracking-tight">
              <Inbox className="text-[#10b981]" size={26} /> Quote Intake
            </h1>
            <p className="text-sm text-slate-400 mt-1">
              Spoken requests and Tyler's own Missive comments asking Tyrone for a quote. Complete requests
              go to <Link href="/ai-quotes" className="text-emerald-400 hover:underline">AI Quote Drafts</Link> for review.
            </p>
          </div>
          <Button onClick={() => demo.mutate()} disabled={demo.isPending} className="bg-[#059669] hover:bg-[#047857] text-white shrink-0">
            {demo.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <FlaskConical className="w-4 h-4 mr-2" />}
            Run synthetic demo
          </Button>
        </div>
        <DevBanner />
        <VoiceQuoteQueuePanel />
        <MissiveCheckPanel />

        {steps && (
          <div className="bg-[#0f172a] border border-slate-800 rounded-2xl p-4">
            <div className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-2">Synthetic demo — what the assistant handed in</div>
            <ol className="flex flex-col gap-1 text-sm">
              {steps.map((s, i) => (
                <li key={i} className="flex flex-wrap items-center gap-2 text-slate-300">
                  <span className="text-slate-500 w-5 text-right">{i + 1}.</span>
                  <span>{s.label}</span>
                  <Badge variant="outline" className="text-[10px] uppercase border-slate-700 text-slate-300">{s.outcome.replace(/_/g, " ")}</Badge>
                  {s.draftAction !== "none" && <span className="text-[11px] text-emerald-400">draft {s.draftAction.replace(/_/g, " ")}</span>}
                  {s.detail && <span className="text-[11px] text-amber-300">{s.detail}</span>}
                </li>
              ))}
            </ol>
          </div>
        )}

        {list.isLoading ? (
          <div className="py-12 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-slate-500" /></div>
        ) : list.error ? (
          <div className="text-sm text-red-400">{(list.error as Error).message}</div>
        ) : list.data?.intakes.length === 0 ? (
          <div className="bg-[#0f172a]/50 border border-slate-800/50 rounded-xl p-8 text-center text-sm text-slate-400">
            No quote intake requests yet. Run the synthetic demo to see the flow.
          </div>
        ) : (
          <div className="grid gap-3">
            {list.data?.intakes.map((r) => (
              <Link key={r.id} href={`/ai-quotes/intake/${r.id}`} className="block bg-[#0f172a] border border-slate-800 rounded-xl p-4 hover:border-slate-700 hover:bg-[#1e293b] transition-colors group">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-3 mb-1.5">
                      <span className="font-mono text-xs text-slate-500">{r.reference}</span>
                      <Badge variant="outline" className={`text-[10px] uppercase font-bold py-0 h-5 border ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</Badge>
                      {r.synthetic && <Badge variant="outline" className="text-[10px] uppercase py-0 h-5 border-amber-500/30 text-amber-300">synthetic</Badge>}
                      <span className="text-[10px] text-slate-500 flex items-center gap-1"><SourceIcon kind={r.sourceKind} />{r.sourceKind === "voice" ? "Voice" : r.sourceKind === "hub_pilot" ? "Hub pilot" : r.sourceKind === "direct_request" ? "Direct request" : "Missive comment"}</span>
                      <span className="text-[10px] text-slate-500 flex items-center gap-1"><Clock className="w-3 h-3" />{formatDistanceToNow(new Date(r.createdAt), { addSuffix: true })}</span>
                    </div>
                    <p className="text-sm text-slate-200">{r.shortJobName}</p>
                    {r.missing.length > 0 && (
                      <p className="text-xs text-amber-300/90 mt-1">Missing: {r.missing.map((m) => m.code.replace(/_/g, " ")).join(", ")}</p>
                    )}
                  </div>
                  <ChevronRight className="w-5 h-5 text-slate-600 group-hover:text-[#10b981] mt-2" />
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </AppShell>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-[#0f172a] border border-slate-800 rounded-2xl p-4">
      <div className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-3">{title}</div>
      {children}
    </div>
  );
}

const EVENT_LABEL: Record<string, string> = {
  submitted: "Handed in",
  duplicate_ignored: "Duplicate hand-in ignored",
  answer_applied: "Answer applied",
  answer_not_merged: "Answer kept on intake (draft not changed)",
  draft_created: "AI Quote Draft created",
  draft_updated: "AI Quote Draft updated",
  approved: "Reorder approved in the Hub",
  reference_only_notice: "Permission-like text treated as reference only",
  printavo_mock_created: "Mock Printavo write recorded (nothing sent)",
  printavo_mock_rejected: "Mock Printavo write rejected (nothing created)",
  printavo_mock_unknown: "Mock Printavo write uncertain (locked)",
  customer_email_lookup: "Customer looked up by email",
};

export function QuoteIntakeDetail() {
  const { id } = useParams<{ id: string }>();
  const { role } = useStaff();
  const { toast } = useToast();
  const qc = useQueryClient();
  const detail = useQuery({
    queryKey: ["quote-intake", "detail", id],
    queryFn: () => customFetch<{ record: IntakeRecord; events: IntakeEvent[]; draft: { id: string; status: string; revision: number } | null }>(api(`requests/${id}`)),
    enabled: role === "admin" && Boolean(id),
  });
  const approve = useMutation({
    mutationFn: (r: IntakeRecord) =>
      customFetch(api(`requests/${r.id}/approve-reorder`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: r.revision, customerId: r.reorder!.selected!.customerId, priorJobId: r.reorder!.selected!.jobId, fingerprint: r.reorder!.fingerprint }),
      }),
    onSuccess: () => {
      toast({ title: "Reorder approved", description: "Handed to AI Quote Drafts for review. Nothing was sent or written to Printavo." });
      void qc.invalidateQueries({ queryKey: ["quote-intake"] });
    },
    onError: (err: Error) => toast({ title: "Not approved", description: err.message, variant: "destructive" }),
  });

  if (role !== "admin") return <AppShell><div className="p-6 text-sm text-slate-400">Admin access required.</div></AppShell>;
  if (detail.isLoading) return <AppShell><div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-slate-500" /></div></AppShell>;
  if (!detail.data) return <AppShell><div className="p-6 text-sm text-red-400">{(detail.error as Error | null)?.message ?? "Not found"}</div></AppShell>;

  const { record: r, events, draft } = detail.data;
  const req = r.request;
  const canApprove = r.status === "awaiting_approval" && r.reorder?.selected && r.reorder.fingerprint;

  return (
    <AppShell>
      <div className="max-w-5xl mx-auto p-6 flex flex-col gap-5">
        <Link href="/ai-quotes/intake" className="text-xs text-slate-400 hover:text-white flex items-center gap-1"><ArrowLeft className="w-3.5 h-3.5" /> Quote Intake</Link>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-bold text-white">{r.shortJobName}</h1>
          <span className="font-mono text-xs text-slate-500">{r.reference}</span>
          <Badge variant="outline" className={`text-[10px] uppercase font-bold border ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</Badge>
          {r.synthetic && <Badge variant="outline" className="text-[10px] uppercase border-amber-500/30 text-amber-300">synthetic</Badge>}
        </div>
        <DevBanner />

        <div className="grid gap-5 md:grid-cols-2">
          <Section title="Source">
            <dl className="grid grid-cols-[110px_1fr] gap-y-1.5 text-sm">
              <dt className="text-slate-500">Type</dt><dd className="text-slate-200 flex items-center gap-1.5"><SourceIcon kind={r.sourceKind} />{r.sourceKind === "voice" ? "Spoken request" : r.sourceKind === "hub_pilot" ? "Approved Beercelona pilot (created in the Hub)" : r.sourceKind === "direct_request" ? "Explicit assistant request (token-authenticated)" : "Tyler's Missive comment"}</dd>
              <dt className="text-slate-500">Source ref</dt><dd className="font-mono text-xs text-slate-300 break-all">{r.sourceRef}</dd>
              <dt className="text-slate-500">Thread</dt><dd className="font-mono text-xs text-slate-300 break-all">{r.threadRef ?? "Not bound yet"}</dd>
              <dt className="text-slate-500">Handed in by</dt><dd className="text-slate-300">{r.submittedBy}</dd>
            </dl>
          </Section>
          <Section title="Request (as understood)">
            <dl className="grid grid-cols-[110px_1fr] gap-y-1.5 text-sm">
              <dt className="text-slate-500">Customer</dt><dd className="text-slate-200">{req.customer.name ?? "—"}</dd>
              <dt className="text-slate-500">Contact</dt><dd className="text-slate-200">{[req.contact.name, req.contact.email].filter(Boolean).join(" · ") || "—"}</dd>
              <dt className="text-slate-500">Due</dt><dd className="text-slate-200">{req.dueDate ?? "—"}</dd>
              <dt className="text-slate-500">Garments</dt>
              <dd className="text-slate-200">{req.garments.length === 0 ? (req.reorder.isReorder ? "From prior job" : "—") : req.garments.map((g, i) => (
                <div key={i}>{[g.style, g.color].filter(Boolean).join(" ")} {g.sizes.length ? `(${g.sizes.map((s) => `${s.size} ${s.quantity}`).join(", ")})` : g.totalQuantity ? `(${g.totalQuantity} pcs)` : ""}</div>
              ))}</dd>
              <dt className="text-slate-500">Decoration</dt>
              <dd className="text-slate-200">{req.decorations.length === 0 ? (req.reorder.isReorder ? "From prior job" : "—") : req.decorations.map((d, i) => (
                <div key={i}>{[d.location, d.method, d.colorCount ? `${d.colorCount} color` : null].filter(Boolean).join(" · ")}</div>
              ))}</dd>
            </dl>
          </Section>
        </div>

        {isCustomerLookup(req.customerLookup) && (
          <Section title="Customer email lookup (read-only)">
            <CustomerLookupResult lookup={req.customerLookup} />
          </Section>
        )}

        {r.missing.length > 0 && (
          <Section title="Still missing">
            <ul className="flex flex-col gap-2 text-sm">
              {r.missing.map((m, i) => (
                <li key={i} className="flex items-start gap-2 text-slate-200">
                  <AlertTriangle className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
                  <span>{m.message}{!m.answerableByEmail && <span className="ml-2 text-[11px] text-blue-300">(Hub action — a reply cannot do this)</span>}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {r.reorder && (
          <Section title="Reorder">
            {r.reorder.candidates.length > 1 && !r.reorder.selected && (
              <p className="text-sm text-slate-300 mb-2">Possible prior jobs: {r.reorder.candidates.map((c) => `${c.jobId} (${c.title})`).join(", ")}</p>
            )}
            {r.reorder.selected && (
              <>
                <p className="text-sm text-slate-200">Prior job: <span className="font-mono">{r.reorder.selected.jobId}</span> — {r.reorder.selected.title}</p>
                <ul className="mt-2 text-sm text-slate-300 list-disc pl-5">{r.reorder.changes.map((c) => <li key={c}>{c}</li>)}</ul>
              </>
            )}
            {r.approval && <p className="mt-3 text-xs text-emerald-400 flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> Approved by {r.approval.approvedBy}</p>}
            {canApprove && (
              <div className="mt-4 flex items-center gap-3">
                <Button onClick={() => approve.mutate(r)} disabled={approve.isPending} className="bg-[#059669] hover:bg-[#047857] text-white">
                  {approve.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ShieldCheck className="w-4 h-4 mr-2" />}
                  Approve customer, prior job and changes
                </Button>
                <span className="text-xs text-slate-500">Creates or updates the AI Quote Draft only. CONFIRM QUOTE is still required later.</span>
              </div>
            )}
          </Section>
        )}

        {r.clarificationPreview && (
          <Section title="Clarification email — preview only, not sent">
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-sm">
              <div className="text-xs text-slate-500">To: <span className="text-slate-300">{r.clarificationPreview.to}</span></div>
              <div className="text-xs text-slate-500">Subject: <span className="text-slate-300">{r.clarificationPreview.subject}</span></div>
              <div className="text-xs text-slate-500 mb-2">Thread: <span className="text-slate-300">{r.clarificationPreview.thread}</span></div>
              <pre className="whitespace-pre-wrap font-sans text-slate-200 text-sm">{r.clarificationPreview.body}</pre>
            </div>
          </Section>
        )}

        {r.draftId && (
          <Section title="AI Quote Draft">
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="text-slate-300">Draft {r.draftId.split("-")[0]} · {draft?.status ?? "missing"} · revision {draft?.revision ?? "—"}</span>
              <Link href={`/ai-quotes/${r.draftId}`} className="text-emerald-400 hover:underline">Open for review</Link>
            </div>
            {r.synthetic && <p className="mt-2 text-xs text-amber-300">Synthetic: CONFIRM QUOTE is refused for this draft.</p>}
          </Section>
        )}

        {r.draftId && (
          <Section title="Printavo handoff (development, mock write only)">
            <PrintavoHandoffPanel intakeId={r.id} />
          </Section>
        )}

        <Section title="History">
          <ul className="flex flex-col gap-1.5 text-sm">
            {events.map((e, i) => (
              <li key={i} className="flex flex-wrap gap-2 text-slate-300">
                <span className="text-[11px] text-slate-500 w-36 shrink-0">{new Date(e.createdAt).toLocaleString()}</span>
                <span>{EVENT_LABEL[e.kind] ?? e.kind}</span>
                {e.messageRef && <span className="font-mono text-[11px] text-slate-500">{e.messageRef}</span>}
                {typeof e.detail?.reason === "string" && <span className="text-[11px] text-amber-300 w-full pl-[9.5rem]">{e.detail.reason}</span>}
                {typeof (e.detail?.verification as { method?: string } | undefined)?.method === "string" && (
                  <span className="text-[11px] text-emerald-300 w-full pl-[9.5rem]">
                    Verified: {VERIFICATION_LABEL[(e.detail!.verification as { method: string }).method] ?? (e.detail!.verification as { method: string }).method}
                  </span>
                )}
                {Array.isArray(e.detail?.phrases) && <span className="text-[11px] text-amber-300">“{(e.detail!.phrases as string[]).join("”, “")}”</span>}
              </li>
            ))}
          </ul>
        </Section>
      </div>
    </AppShell>
  );
}
