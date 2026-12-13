import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { CheckCircle2, Clock, ExternalLink, FlaskConical, Link2, Loader2, Mail, MessageSquareQuote, Plus, RefreshCcw, Send } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { useStaff } from "@/components/auth/StaffGate";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { SenderSettings } from "@/components/mintAsk/SenderSettings";

/**
 * Mint Ask pilot — development only, admin only, synthetic data only.
 * Test records, the customer email preview, one internal test send per
 * record, and the confirmed answers captured on the public response page.
 */

interface AdminRecord {
  id: string; reference: string; createdBy: string; createdAt: string; expiresAt: string; expired: boolean;
  sample: { contactName: string; organization: string; orderTitle: string; quantity: number; garment: string };
  send: { state: "claimed" | "sent" | "failed" | "unconfirmed" | null; to: string | null; from: string | null; subject: string | null; detail: string | null; sentAt: string | null; delivery: "delivered" | "pending" | "unknown" | null; deliveryDetail: string | null; deliveryCheckedAt: string | null };
  answers: Array<{ questionKey: string; value: string; confirmedAt: string; current: boolean; source: string }>;
  replies: Array<{ id: string; fromAddress: string | null; receivedAt: string; excerpt: string; state: string; detail: string | null; extraction: Record<string, ExtractedAnswer | undefined> }>;
  repliesCheckedAt: string | null;
  notifications: Array<{ round: number; audience: string; state: string; subject: string; detail: string | null; createdAt: string }>;
}
interface ExtractedAnswer { value: string | null; clear: boolean; quote: string; outcome: string; note?: string }
const SOURCE_LABEL: Record<string, string> = { page: "on the page", tap: "one tap from email", reply: "from email reply", reply_reviewed: "from reply, staff-accepted" };
const OUTCOME_LABEL: Record<string, { text: string; cls: string }> = {
  applied: { text: "Recorded", cls: "text-emerald-300" },
  accepted: { text: "Accepted by staff", cls: "text-emerald-300" },
  unchanged: { text: "Same as saved answer", cls: "text-slate-400" },
  older: { text: "Not applied: newer answer exists", cls: "text-slate-400" },
  needs_review: { text: "Unclear: needs review", cls: "text-amber-300" },
  dismissed: { text: "Dismissed", cls: "text-slate-500" },
};
interface SendResult { state: "sent" | "failed" | "unconfirmed"; subject: string; to: string; from: string; responseUrl: string; detail: string }

const base = `${import.meta.env.BASE_URL}api/mint-ask/admin`;
const KEY = ["mint-ask", "records"] as const;
const QUESTIONS: Array<{ key: string; label: string }> = [
  { key: "garment_color", label: "Garment color" },
  { key: "individual_names", label: "Individual names" },
  { key: "in_hand_date", label: "In-hand date" },
];
const VALUE_LABEL: Record<string, string> = { black: "Black", navy: "Navy", heather_gray: "Heather Gray", yes: "Yes", no: "No", undecided: "Undecided" };
const label = (key: string, v: string) => key === "in_hand_date"
  ? new Date(`${v}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" })
  : VALUE_LABEL[v] ?? v;
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const SEND_LABEL: Record<string, { text: string; cls: string }> = {
  sent: { text: "Missive accepted the email", cls: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30" },
  claimed: { text: "Sending…", cls: "bg-slate-700/40 text-slate-300 border-slate-600" },
  failed: { text: "Send refused (nothing sent)", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
  unconfirmed: { text: "Send unconfirmed: check the inbox", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
};
const DELIVERY_LABEL: Record<string, { text: string; cls: string }> = {
  delivered: { text: "Missive sent it", cls: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30" },
  pending: { text: "Not sent yet: still waiting in Missive", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
  unknown: { text: "Delivery not confirmed", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
};
const errText = (e: unknown) => (e as { data?: { error?: string; detail?: string } })?.data?.error ?? (e as { data?: { detail?: string } })?.data?.detail ?? (e instanceof Error ? e.message : "Request failed");

export default function MintAsk() {
  const { role } = useStaff();
  const cache = useQueryClient();
  const { toast } = useToast();
  const [links, setLinks] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ subject: string; html: string } | null>(null);
  const [confirmSend, setConfirmSend] = useState<AdminRecord | null>(null);
  const q = useQuery({
    queryKey: KEY, enabled: role === "admin", refetchInterval: 10_000,
    queryFn: () => customFetch<{ records: AdminRecord[]; sender: string; recipient: string }>(`${base}/requests`),
  });
  const create = useMutation({
    mutationFn: () => customFetch<{ id: string; reference: string; responseUrl: string }>(`${base}/requests`, { method: "POST" }),
    onSuccess: (r) => { setLinks((l) => ({ ...l, [r.id]: r.responseUrl })); toast({ title: `Test record ${r.reference} created` }); cache.invalidateQueries({ queryKey: KEY }); },
    onError: (e) => toast({ title: "Not created", description: errText(e), variant: "destructive" }),
  });
  const rotate = useMutation({
    mutationFn: (id: string) => customFetch<{ id: string; responseUrl: string }>(`${base}/requests/${id}/link`, { method: "POST" }),
    onSuccess: (r) => { setLinks((l) => ({ ...l, [r.id]: r.responseUrl })); toast({ title: "New link issued", description: "The previous link no longer works." }); },
    onError: (e) => toast({ title: "No new link", description: errText(e), variant: "destructive" }),
  });
  const showPreview = useMutation({
    mutationFn: (id: string) => {
      const link = links[id];
      return customFetch<{ subject: string; html: string }>(`${base}/requests/${id}/email-preview${link ? `?link=${encodeURIComponent(link)}` : ""}`);
    },
    onSuccess: setPreview,
    onError: (e) => toast({ title: "Preview failed", description: errText(e), variant: "destructive" }),
  });
  const checkReplies = useMutation({
    mutationFn: () => customFetch<{ records: AdminRecord[] }>(`${base}/requests?checkReplies=1`),
    onSuccess: (d) => { cache.setQueryData(KEY, (old: { records: AdminRecord[]; sender: string; recipient: string } | undefined) => old ? { ...old, records: d.records } : old); toast({ title: "Checked for replies" }); },
    onError: (e) => toast({ title: "Reply check failed", description: errText(e), variant: "destructive" }),
  });
  const delivery = useMutation({
    mutationFn: (id: string) => customFetch<{ state: string; detail: string }>(`${base}/requests/${id}/delivery`, { method: "POST" }),
    onSuccess: (d) => toast({ title: DELIVERY_LABEL[d.state]?.text ?? "Checked", description: d.detail }),
    onError: (e) => toast({ title: "Delivery check failed", description: errText(e), variant: "destructive" }),
    onSettled: () => cache.invalidateQueries({ queryKey: KEY }),
  });
  const review = useMutation({
    mutationFn: (v: { replyId: string; questionKey: string; action: "accept" | "dismiss" }) =>
      customFetch(`${base}/replies/${v.replyId}/review`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ questionKey: v.questionKey, action: v.action }) }),
    onSuccess: () => cache.invalidateQueries({ queryKey: KEY }),
    onError: (e) => toast({ title: "Not saved", description: errText(e), variant: "destructive" }),
  });
  const send = useMutation({
    mutationFn: (id: string) => customFetch<SendResult>(`${base}/requests/${id}/send`, { method: "POST" }),
    onSuccess: (r, id) => { setLinks((l) => ({ ...l, [id]: r.responseUrl })); toast({ title: "Test email sent", description: `“${r.subject}” to ${r.to}` }); },
    onError: (e) => toast({ title: "Test email not sent", description: errText(e), variant: "destructive" }),
    onSettled: () => { setConfirmSend(null); cache.invalidateQueries({ queryKey: KEY }); },
  });

  if (role !== "admin") return <AppShell><div className="p-6 text-sm text-slate-400">Admin access required.</div></AppShell>;
  const records = q.data?.records ?? [];

  return (
    <AppShell>
      <div className="max-w-5xl mx-auto px-4 py-6 space-y-5">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h1 className="text-xl font-bold text-white flex items-center gap-2"><MessageSquareQuote size={20} className="text-emerald-400" /> Mint Ask <span className="text-xs font-semibold px-2 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-300">Dev pilot</span></h1>
            <p className="text-sm text-slate-400 mt-1 max-w-2xl">
              Email a customer three order decisions and capture their answers on a no-login page. Synthetic sample data only.
              Nothing here touches Printavo, real customers or orders, and the test email can only go to {q.data?.recipient ?? "the internal test inbox"}.
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => checkReplies.mutate()} disabled={checkReplies.isPending} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white">
              {checkReplies.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <RefreshCcw size={14} className="mr-1.5" />} Check replies now
            </Button>
            <Button onClick={() => create.mutate()} disabled={create.isPending} className="bg-emerald-600 hover:bg-emerald-700 text-white" data-testid="button-create-mint-ask">
              {create.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <Plus size={14} className="mr-1.5" />} Create test record
            </Button>
          </div>
        </div>

        <SenderSettings onSaved={() => cache.invalidateQueries({ queryKey: KEY })} />

        {q.isLoading ? <div className="flex items-center text-slate-400 text-sm"><Loader2 size={16} className="animate-spin mr-2" /> Loading…</div>
          : q.isError ? <p className="text-sm text-red-300">Could not load test records.</p>
          : records.length === 0 ? (
            <div className="bg-slate-900 border border-slate-800 rounded-xl p-8 text-center text-sm text-slate-400">
              <FlaskConical className="mx-auto mb-2 text-slate-500" /> No test records yet. Create one to get a response link.
            </div>
          ) : records.map((r) => {
            const current = Object.fromEntries(r.answers.filter((a) => a.current).map((a) => [a.questionKey, a]));
            const answered = QUESTIONS.filter((x) => current[x.key]).length;
            const history = r.answers.filter((a) => !a.current);
            const link = links[r.id];
            const sendLabel = r.send.state ? SEND_LABEL[r.send.state] : null;
            return (
              <div key={r.id} className="bg-slate-900 border border-slate-800 rounded-xl p-4 sm:p-5 space-y-4" data-testid={`mint-ask-${r.reference}`}>
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div>
                    <p className="text-white font-semibold">{r.reference} · {r.sample.orderTitle}</p>
                    <p className="text-xs text-slate-400">{r.sample.organization} · {r.sample.quantity} × {r.sample.garment}</p>
                    <p className="text-xs text-slate-500 mt-0.5">Created {when(r.createdAt)} by {r.createdBy} · {r.expired ? <span className="text-red-300">link expired</span> : <>link expires {when(r.expiresAt)}</>}</p>
                  </div>
                  <div className="text-right">
                    <p className={`text-sm font-semibold ${answered === 3 ? "text-emerald-300" : "text-slate-200"}`}>{answered} of 3 answered</p>
                    <div className="w-40 h-1.5 bg-slate-800 rounded mt-1.5 ml-auto overflow-hidden"><div className="h-full bg-emerald-500" style={{ width: `${(answered / 3) * 100}%` }} /></div>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {QUESTIONS.map((x) => {
                    const a = current[x.key];
                    return (
                      <div key={x.key} className={`rounded-lg border px-3 py-2 ${a ? "border-emerald-500/30 bg-emerald-500/5" : "border-slate-800"}`}>
                        <p className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">{x.label}</p>
                        {a ? <>
                          <p className="text-sm font-semibold text-white flex items-center gap-1.5"><CheckCircle2 size={13} className="text-emerald-400" /> {label(x.key, a.value)}</p>
                          <p className="text-[11px] text-slate-500">{when(a.confirmedAt)} · {SOURCE_LABEL[a.source] ?? a.source}</p>
                        </> : <p className="text-sm text-slate-500 flex items-center gap-1.5"><Clock size={13} /> Waiting</p>}
                      </div>
                    );
                  })}
                </div>

                {history.length > 0 && (
                  <details className="text-xs text-slate-400">
                    <summary className="cursor-pointer text-slate-300">Changed answers ({history.length})</summary>
                    <ul className="mt-1.5 space-y-0.5">{history.map((h, i) => <li key={i}>{QUESTIONS.find((x) => x.key === h.questionKey)?.label}: {label(h.questionKey, h.value)} · confirmed {when(h.confirmedAt)}, later changed</li>)}</ul>
                  </details>
                )}

                {r.replies.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-xs font-semibold text-slate-300">Email replies</p>
                    {r.replies.map((rep) => (
                      <div key={rep.id} className={`rounded-lg border px-3 py-2 text-xs ${rep.state === "needs_review" ? "border-amber-500/40 bg-amber-500/5" : "border-slate-800"}`}>
                        <p className="text-slate-400">{rep.fromAddress ?? "unknown sender"} · {when(rep.receivedAt)}{rep.state === "no_answers" ? " · no answers found" : rep.state === "error" ? ` · could not read: ${rep.detail ?? ""}` : ""}</p>
                        <p className="text-slate-200 whitespace-pre-wrap mt-1 line-clamp-4">{rep.excerpt}</p>
                        <div className="mt-2 space-y-1">
                          {QUESTIONS.map((x) => {
                            const it = rep.extraction?.[x.key];
                            if (!it || it.outcome === "none") return null;
                            const o = OUTCOME_LABEL[it.outcome] ?? { text: it.outcome, cls: "text-slate-400" };
                            return (
                              <div key={x.key} className="flex items-center gap-2 flex-wrap">
                                <span className="text-slate-500 w-28">{x.label}</span>
                                <span className="text-white font-semibold">{it.value ? label(x.key, it.value) : "—"}</span>
                                {it.quote && <span className="text-slate-500 italic">“{it.quote}”</span>}
                                <span className={o.cls}>{o.text}</span>
                                {it.note && <span className="text-slate-500">{it.note}</span>}
                                {it.outcome === "needs_review" && (
                                  <span className="flex gap-1.5 ml-auto">
                                    {it.value && <Button size="sm" className="h-6 px-2 text-[11px] bg-emerald-600 hover:bg-emerald-700 text-white" disabled={review.isPending} onClick={() => review.mutate({ replyId: rep.id, questionKey: x.key, action: "accept" })}>Accept {label(x.key, it.value)}</Button>}
                                    <Button size="sm" variant="outline" className="h-6 px-2 text-[11px] border-slate-700 text-slate-300" disabled={review.isPending} onClick={() => review.mutate({ replyId: rep.id, questionKey: x.key, action: "dismiss" })}>Dismiss</Button>
                                  </span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {r.send.state === "sent" && <p className="text-[11px] text-slate-500">Replies checked {r.repliesCheckedAt ? when(r.repliesCheckedAt) : "not yet"} (automatically about once a minute while this page is open).</p>}

                {r.notifications.length > 0 && (
                  <details className="text-xs text-slate-400">
                    <summary className="cursor-pointer text-slate-300">Confirmation emails ({r.notifications.length})</summary>
                    <ul className="mt-1.5 space-y-1">{r.notifications.map((n, i) => (
                      <li key={i}>
                        <span className={n.state === "sent" ? "text-emerald-300" : n.state === "unconfirmed" ? "text-amber-300" : n.state === "failed" ? "text-red-300" : "text-slate-300"}>{n.state}</span>
                        {" · "}{n.audience === "responder" ? "To customer (in thread)" : "To requester (staff)"} · round {n.round} · {when(n.createdAt)}
                        <p className="text-slate-500">“{n.subject}”{n.state !== "sent" && n.detail ? ` · ${n.detail}` : ""}</p>
                      </li>
                    ))}</ul>
                  </details>
                )}
                {r.send.state === "sent" && <p className="text-[11px] text-slate-500">After answers stop changing for 2 minutes, the customer gets a confirmation in the same email thread and the requester gets a staff copy.</p>}

                {sendLabel && (
                  <div className="text-xs space-y-0.5">
                    <span className={`inline-block border rounded px-2 py-0.5 font-semibold ${sendLabel.cls}`}>{sendLabel.text}</span>
                    {r.send.delivery && DELIVERY_LABEL[r.send.delivery] && <span className={`inline-block border rounded px-2 py-0.5 font-semibold ml-1.5 ${DELIVERY_LABEL[r.send.delivery].cls}`}>{DELIVERY_LABEL[r.send.delivery].text}</span>}
                    {r.send.subject && <p className="text-slate-400">“{r.send.subject}” {r.send.from ? `from ${r.send.from} ` : ""}→ {r.send.to}{r.send.sentAt ? ` · ${when(r.send.sentAt)}` : ""}</p>}
                    {r.send.deliveryDetail && <p className="text-slate-500">{r.send.deliveryDetail}{r.send.deliveryCheckedAt ? ` (checked ${when(r.send.deliveryCheckedAt)})` : ""}</p>}
                    {r.send.state !== "sent" && r.send.detail && <p className="text-slate-500">{r.send.detail}</p>}
                  </div>
                )}

                {link && (
                  <div className="flex items-center gap-2 flex-wrap rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs">
                    <Link2 size={13} className="text-slate-500" />
                    <span className="text-slate-300 break-all flex-1 min-w-0">{link}</span>
                    <a href={link} target="_blank" rel="noreferrer" className="text-emerald-400 hover:underline inline-flex items-center gap-1">Open <ExternalLink size={11} /></a>
                  </div>
                )}

                <div className="flex gap-2 flex-wrap">
                  <Button size="sm" variant="outline" onClick={() => showPreview.mutate(r.id)} disabled={showPreview.isPending} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white">
                    <Mail size={14} className="mr-1.5" /> Preview email
                  </Button>
                  {r.send.state === "sent" && r.send.delivery !== "delivered" && (
                    <Button size="sm" variant="outline" onClick={() => delivery.mutate(r.id)} disabled={delivery.isPending} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white">
                      {delivery.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <RefreshCcw size={14} className="mr-1.5" />} Check delivery
                    </Button>
                  )}
                  {!r.send.state && (
                    <Button size="sm" variant="outline" onClick={() => rotate.mutate(r.id)} disabled={rotate.isPending} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white">
                      <Link2 size={14} className="mr-1.5" /> {link ? "Issue new link" : "Show a response link"}
                    </Button>
                  )}
                  {!r.send.state && !r.expired && (
                    <Button size="sm" onClick={() => setConfirmSend(r)} className="bg-emerald-600 hover:bg-emerald-700 text-white" data-testid={`button-send-${r.reference}`}>
                      <Send size={14} className="mr-1.5" /> Send test email…
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
      </div>

      <Dialog open={!!preview} onOpenChange={(o) => !o && setPreview(null)}>
        <DialogContent className="max-w-[680px] bg-slate-900 border-slate-700 p-0 overflow-hidden">
          <DialogHeader className="px-4 pt-4"><DialogTitle className="text-white text-sm">{preview?.subject}</DialogTitle></DialogHeader>
          {preview && <iframe title="Email preview" srcDoc={preview.html} sandbox="allow-popups allow-popups-to-escape-sandbox" className="w-full h-[70vh] bg-white" />}
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmSend} onOpenChange={(o) => !o && !send.isPending && setConfirmSend(null)}>
        <AlertDialogContent className="bg-slate-900 border-slate-700">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-white">Send one internal test email?</AlertDialogTitle>
            <AlertDialogDescription className="text-slate-400">
              Sends {confirmSend?.reference} through Missive from {q.data?.sender} to {q.data?.recipient} only, with a fresh response link.
              Each record can be sent once; a refused or unclear send is never retried automatically.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={send.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={send.isPending} onClick={(e) => { e.preventDefault(); if (confirmSend) send.mutate(confirmSend.id); }} className="bg-emerald-600 hover:bg-emerald-700 text-white">
              {send.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />} Send test email
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  );
}
