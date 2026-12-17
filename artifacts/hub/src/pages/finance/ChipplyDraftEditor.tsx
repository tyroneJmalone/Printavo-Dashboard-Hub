import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Pencil, RotateCcw, StickyNote, X } from "lucide-react";
import { fmtMoney } from "../ChipplyStores";

/**
 * Edits to ONE Chipply Checks review draft (payee, printed name, address,
 * amount, memo) plus INTERNAL notes. The server keeps the source values,
 * records every save as an immutable audit entry, clears any approval for
 * changed check details and re-runs every check. Nothing is written anywhere
 * else. Internal notes are shown only here, to check reviewers; they are never
 * printed, sent to QuickBooks or included in the memo.
 */
export type EditAddress = { line1: string; line2?: string | null; city: string; state: string; postalCode: string };
export type EditableField = "payeeName" | "printOnCheckName" | "mailingAddress" | "amount" | "memo";
export type DraftOverride = { field: EditableField; value: string | EditAddress; sourceValue: string | EditAddress; noteId: string | null; auditId: string; by: string; at: string };
export type InternalNote = { id: string; at: string; by: string; text: string; auditId: string | null; correctsNoteId: string | null };
export type AuditEntry = {
  id: string; at: string; by: string; noteId: string | null; clearedApproval: boolean;
  changes: { field: EditableField; action: "edited" | "reverted"; before: string | EditAddress; after: string | EditAddress }[];
};
type EditableDraft = { payeeName: string; printOnCheckName: string; mailingAddress: EditAddress; amount: string; memo: string; fundraisingTotal: string };

export const FIELD_LABEL: Record<EditableField, string> = {
  payeeName: "Payee", printOnCheckName: "Printed on check", mailingAddress: "Mailing address", amount: "Check amount", memo: "Memo",
};
const FIELDS: EditableField[] = ["payeeName", "printOnCheckName", "mailingAddress", "amount", "memo"];

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" });
export const showValue = (f: EditableField, v: string | EditAddress) =>
  f === "mailingAddress" && typeof v !== "string" ? [(v as EditAddress).line1, (v as EditAddress).line2, `${(v as EditAddress).city}, ${(v as EditAddress).state} ${(v as EditAddress).postalCode}`].filter(Boolean).join(" · ")
    : f === "amount" ? fmtMoney(v as string) : (v as string);

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const sameAddr = (a: EditAddress, b: EditAddress) =>
  norm(a.line1) === norm(b.line1) && norm(a.line2) === norm(b.line2) && norm(a.city) === norm(b.city) &&
  norm(a.state).toUpperCase() === norm(b.state).toUpperCase() && norm(a.postalCode) === norm(b.postalCode);
const cents = (s: string) => { const m = s.replace(/[$,\s]/g, ""); return /^\d+(\.\d{1,2})?$/.test(m) ? Math.round(Number(m) * 100) : NaN; };

const label = "text-[11px] font-semibold text-slate-500";
const inputCls = "bg-slate-950 border-slate-700 text-slate-100 h-9";

/** Original vs edited values, with who/when/why, shown above the draft. */
export function DraftEditsSummary({ overrides, notes, onRevert, canEdit, busy }: {
  overrides: Partial<Record<EditableField, DraftOverride>>; notes: InternalNote[]; onRevert: (f: EditableField, note: string) => void; canEdit: boolean; busy: boolean;
}) {
  const [reverting, setReverting] = useState<EditableField | null>(null);
  const [why, setWhy] = useState("");
  const noteText = (id: string | null) => id ? notes.find(n => n.id === id)?.text ?? null : null;
  const list = FIELDS.map(f => overrides[f]).filter((o): o is DraftOverride => !!o);
  if (!list.length) return null;
  return (
    <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2.5 space-y-2" data-testid="list-draft-edits">
      <p className="text-xs font-semibold text-sky-300 flex items-center gap-1.5"><Pencil size={12} /> Edited for this draft only — source report, vendor and store unchanged</p>
      {list.map(o => (
        <div key={o.field} className="text-sm grid grid-cols-1 sm:grid-cols-[140px_1fr_auto] gap-x-3 gap-y-0.5 border-t border-sky-500/10 pt-2 first:border-0 first:pt-0" data-testid={`edit-${o.field}`}>
          <span className="font-semibold text-slate-300">{FIELD_LABEL[o.field]}</span>
          <div className="min-w-0">
            <div className="text-slate-500 line-through decoration-slate-600">{showValue(o.field, o.sourceValue)}</div>
            <div className="text-slate-100">{showValue(o.field, o.value)}</div>
            <div className="text-xs text-slate-500 mt-0.5">{o.by} · {when(o.at)}{noteText(o.noteId) ? <span className="text-amber-200/80"> · Internal note: “{noteText(o.noteId)}”</span> : ""}</div>
          </div>
          {canEdit && reverting !== o.field && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setReverting(o.field); setWhy(""); }} className="text-slate-400 hover:text-white hover:bg-slate-800 h-8 self-start" data-testid={`button-revert-${o.field}`}>
              <RotateCcw size={13} className="mr-1" /> Use original
            </Button>
          )}
          {canEdit && reverting === o.field && (
            <div className="sm:col-span-3 flex items-center gap-2 flex-wrap pt-1">
              <Input value={why} onChange={e => setWhy(e.target.value)} maxLength={1000} placeholder="Internal reason (required, never printed)"
                className={`${inputCls} flex-1 min-w-[220px]`} data-testid={`input-revert-note-${o.field}`} />
              <Button size="sm" disabled={busy || norm(why).length < 3} onClick={() => { onRevert(o.field, why); setReverting(null); }}
                className="bg-[#059669] hover:bg-[#047857] text-white h-8" data-testid={`button-confirm-revert-${o.field}`}>Restore original</Button>
              <Button size="sm" variant="ghost" onClick={() => setReverting(null)} className="text-slate-400 hover:text-white hover:bg-slate-800 h-8">Cancel</Button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** Internal notes + immutable audit, visible only to check reviewers. Append-only. */
export function InternalNotesPanel({ storeId, notes, audit, invalidateKey }: {
  storeId: string; notes: InternalNote[]; audit: AuditEntry[]; invalidateKey: readonly unknown[];
}) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const [text, setText] = useState("");
  const [correcting, setCorrecting] = useState<InternalNote | null>(null);
  const add = useMutation({
    mutationFn: () => customFetch(`${import.meta.env.BASE_URL}api/finance/chipply-checks/${storeId}/notes`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, ...(correcting ? { correctsNoteId: correcting.id } : {}) }),
    }),
    onSuccess: () => { setText(""); setCorrecting(null); toast({ title: "Internal note added" }); cache.invalidateQueries({ queryKey: invalidateKey }); },
    onError: (e: unknown) => {
      const body = (e as { data?: { error?: string } })?.data;
      toast({ title: "Note not saved", description: body?.error ?? "Request failed", variant: "destructive" });
    },
  });
  const byId = new Map(notes.map(n => [n.id, n]));
  const auditById = new Map(audit.map(a => [a.id, a]));
  const correctedBy = new Map<string, InternalNote[]>();
  for (const n of notes) if (n.correctsNoteId) correctedBy.set(n.correctsNoteId, [...(correctedBy.get(n.correctsNoteId) ?? []), n]);
  const ok = norm(text).length >= 3;

  return (
    <div className="rounded-lg border border-amber-500/25 bg-amber-500/[0.03] p-3 space-y-3" data-testid="panel-internal-notes">
      <div>
        <p className="text-xs font-semibold text-amber-200 flex items-center gap-1.5"><StickyNote size={13} /> Internal notes <span className="font-normal text-slate-500">· reviewers only</span></p>
        <p className="text-xs text-slate-400 mt-0.5">Never printed, never in the memo, never sent to QuickBooks or by email. Adding a note does not change the check or its approval. Notes can't be edited; add a correction instead.</p>
      </div>
      {notes.length > 0 && (
        <ul className="space-y-2" data-testid="list-internal-notes">
          {[...notes].reverse().map(n => {
            const a = n.auditId ? auditById.get(n.auditId) : null;
            const corrects = n.correctsNoteId ? byId.get(n.correctsNoteId) : null;
            const corrections = correctedBy.get(n.id) ?? [];
            return (
              <li key={n.id} className="text-sm border-t border-slate-800 pt-2 first:border-0 first:pt-0" data-testid={`note-${n.id}`}>
                <div className="text-xs text-slate-500 flex items-center gap-2 flex-wrap">
                  <span>{n.by} · {when(n.at)}</span>
                  {corrects && <span className="text-sky-300">Correction to note from {when(corrects.at)}</span>}
                  {corrections.length > 0 && <span className="text-amber-300">Corrected later</span>}
                  <button type="button" onClick={() => setCorrecting(n)} className="text-[#34d399] hover:underline" data-testid={`button-correct-${n.id}`}>Add correction</button>
                </div>
                <p className="text-slate-200 whitespace-pre-wrap">{n.text}</p>
                {a && (
                  <ul className="mt-1 text-xs text-slate-400 space-y-0.5">
                    {a.changes.map((c, i) => (
                      <li key={i}>{c.action === "reverted" ? "Restored" : "Changed"} {FIELD_LABEL[c.field].toLowerCase()}: {showValue(c.field, c.before)} → {showValue(c.field, c.after)}</li>
                    ))}
                    {a.clearedApproval && <li className="text-amber-300">Approval was cleared by this change</li>}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="space-y-2">
        {correcting && (
          <div className="text-xs text-sky-300 flex items-center gap-2">Correcting the note from {when(correcting.at)} — the original stays as written.
            <button type="button" onClick={() => setCorrecting(null)} className="text-slate-400 hover:text-white"><X size={12} /></button></div>
        )}
        <Textarea value={text} onChange={e => setText(e.target.value)} maxLength={1000} rows={2} placeholder="Example: Customer called Dec 1 with a new mailing address."
          className="bg-slate-950 border-slate-700 text-slate-100" data-testid="input-internal-note" />
        <Button size="sm" disabled={!ok || add.isPending} onClick={() => add.mutate()} variant="outline" className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-add-note">
          {add.isPending && <Loader2 size={13} className="mr-1.5 animate-spin" />} {correcting ? "Add correction" : "Add internal note"}
        </Button>
      </div>
      {audit.length > 0 && (
        <details className="text-xs text-slate-400">
          <summary className="cursor-pointer text-slate-300 font-semibold">Change audit ({audit.length})</summary>
          <ul className="mt-2 space-y-1.5">
            {[...audit].reverse().map(a => (
              <li key={a.id}>
                {when(a.at)} · {a.by}{a.clearedApproval ? " · approval cleared" : ""}
                {a.changes.map((c, i) => <div key={i} className="pl-3">{FIELD_LABEL[c.field]}: {showValue(c.field, c.before)} → {showValue(c.field, c.after)}</div>)}
                {a.noteId && byId.get(a.noteId) && <div className="pl-3 text-amber-200/80">Note: “{byId.get(a.noteId)!.text}”</div>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function useDraftEdit(storeId: string, revision: number, invalidateKey: readonly unknown[], onDone?: () => void) {
  const cache = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: (body: { changes?: Record<string, unknown>; revert?: EditableField[]; note?: string }) =>
      customFetch<{ state: string; holds: unknown[] }>(`${import.meta.env.BASE_URL}api/finance/chipply-checks/${storeId}/edit`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedRevision: revision, ...body }),
      }),
    onSuccess: (r) => {
      toast({ title: "Draft updated", description: r.holds.length ? `${r.holds.length} hold(s) — review before approving.` : "Approval is needed again for the edited values." });
      cache.invalidateQueries({ queryKey: invalidateKey });
      onDone?.();
    },
    onError: (e: unknown) => {
      const body = (e as { data?: { error?: string } })?.data;
      toast({ title: "Edit not saved", description: body?.error ?? (e instanceof Error ? e.message : "Request failed"), variant: "destructive" });
      cache.invalidateQueries({ queryKey: invalidateKey });
    },
  });
}

/** Inline editor shown in the review panel. Sends only the fields that changed. */
export function DraftEditForm({ draft, storeId, revision, invalidateKey, onClose, checkOnly }: {
  checkOnly?: boolean; draft: EditableDraft; storeId: string; revision: number; invalidateKey: readonly unknown[]; onClose: () => void;
}) {
  const [payeeName, setPayee] = useState(draft.payeeName);
  const [printOnCheckName, setPrinted] = useState(draft.printOnCheckName);
  const [addr, setAddr] = useState<EditAddress>({ ...draft.mailingAddress, line2: draft.mailingAddress.line2 ?? "" });
  const [amount, setAmount] = useState(draft.amount);
  const [memo, setMemo] = useState(draft.memo);
  const [note, setNote] = useState("");
  const save = useDraftEdit(storeId, revision, invalidateKey, onClose);

  const changes: Partial<Record<EditableField, unknown>> = {};
  if (norm(payeeName) !== norm(draft.payeeName)) changes.payeeName = payeeName;
  if (norm(printOnCheckName) !== norm(draft.printOnCheckName)) changes.printOnCheckName = printOnCheckName;
  if (!sameAddr(addr, draft.mailingAddress)) changes.mailingAddress = { ...addr, line2: norm(addr.line2) || null };
  if (cents(amount) !== cents(draft.amount)) changes.amount = amount;
  if (norm(memo) !== norm(draft.memo)) changes.memo = memo;
  const changed = Object.keys(changes) as EditableField[];
  const needsNote = changed.length > 0;
  const amountCents = cents(amount);
  const amountError = Number.isNaN(amountCents) || amountCents <= 0 ? "Enter a positive amount with up to two decimals."
    : amountCents > cents(draft.fundraisingTotal) ? `Cannot exceed the report's fundraising total (${fmtMoney(draft.fundraisingTotal)}).` : null;
  const noteOk = norm(note).length >= 3;
  const canSave = changed.length > 0 && !amountError && noteOk && !save.isPending;
  const setA = (k: keyof EditAddress) => (e: React.ChangeEvent<HTMLInputElement>) => setAddr(a => ({ ...a, [k]: e.target.value }));
  const mark = (f: EditableField) => changed.includes(f) ? "border-sky-500/60" : "";

  return (
    <div className="rounded-lg border border-slate-700 bg-[#0f172a] p-3 space-y-3" data-testid="form-edit-draft">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-slate-300">Edit this draft</p>
        <Button variant="ghost" size="sm" onClick={onClose} className="h-7 text-slate-400 hover:text-white hover:bg-slate-800"><X size={14} /></Button>
      </div>
      <p className="text-xs text-slate-400">Changes apply to this draft only. Saving changed check details (memo included) clears any approval and re-runs vendor, duplicate, open-bill and payment checks.</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {checkOnly ? <p className="text-xs text-sky-300 sm:col-span-2">Use Edit check-only address above to change the destination. Undo the pick to change the payee.</p> : <>
        <label className="space-y-1"><span className={label}>Payee</span>
          <Input value={payeeName} onChange={e => setPayee(e.target.value)} maxLength={100} className={`${inputCls} ${mark("payeeName")}`} data-testid="input-edit-payee" /></label>
        <label className="space-y-1"><span className={label}>Printed on check</span>
          <Input value={printOnCheckName} onChange={e => setPrinted(e.target.value)} maxLength={100} className={`${inputCls} ${mark("printOnCheckName")}`} data-testid="input-edit-printed" /></label>
        <label className="space-y-1 sm:col-span-2"><span className={label}>Street</span>
          <Input value={addr.line1} onChange={setA("line1")} maxLength={100} className={`${inputCls} ${mark("mailingAddress")}`} data-testid="input-edit-line1" /></label>
        <label className="space-y-1 sm:col-span-2"><span className={label}>Street line 2 (optional)</span>
          <Input value={addr.line2 ?? ""} onChange={setA("line2")} maxLength={100} className={`${inputCls} ${mark("mailingAddress")}`} data-testid="input-edit-line2" /></label>
        <div className="grid grid-cols-[1fr_64px_96px] gap-2 sm:col-span-2">
          <label className="space-y-1"><span className={label}>City</span><Input value={addr.city} onChange={setA("city")} maxLength={60} className={`${inputCls} ${mark("mailingAddress")}`} data-testid="input-edit-city" /></label>
          <label className="space-y-1"><span className={label}>State</span><Input value={addr.state} onChange={setA("state")} maxLength={2} className={`${inputCls} uppercase ${mark("mailingAddress")}`} data-testid="input-edit-state" /></label>
          <label className="space-y-1"><span className={label}>ZIP</span><Input value={addr.postalCode} onChange={setA("postalCode")} maxLength={10} className={`${inputCls} ${mark("mailingAddress")}`} data-testid="input-edit-zip" /></label>
        </div>
        </>}
        <label className="space-y-1"><span className={label}>Check amount</span>
          <Input value={amount} onChange={e => setAmount(e.target.value)} inputMode="decimal" className={`${inputCls} ${mark("amount")}`} data-testid="input-edit-amount" />
          {amountError && <span className="text-xs text-red-300">{amountError}</span>}</label>
        <label className="space-y-1"><span className={label}>Printed memo (goes to QuickBooks)</span>
          <Input value={memo} onChange={e => setMemo(e.target.value)} maxLength={500} className={`${inputCls} ${mark("memo")}`} data-testid="input-edit-memo" /></label>
      </div>
      <label className="block space-y-1">
        <span className={label}>Internal reason (required for any change) · reviewers only — never printed, never in the memo or QuickBooks</span>
        <Textarea value={note} onChange={e => setNote(e.target.value)} maxLength={1000} rows={2} placeholder="Example: Adjusted for an overlooked $75 league fee."
          className="bg-slate-950 border-slate-700 text-slate-100" data-testid="input-edit-note" />
      </label>
      <div className="flex items-center gap-2 flex-wrap">
        <Button disabled={!canSave} onClick={() => save.mutate({ changes, ...(norm(note) ? { note } : {}) })} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-save-edit">
          {save.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />} Save {changed.length ? `${changed.length} change${changed.length > 1 ? "s" : ""}` : "changes"}
        </Button>
        <Button variant="outline" onClick={onClose} className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white">Cancel</Button>
        {needsNote && !noteOk && <span className="text-xs text-amber-300">Add a brief internal reason to save.</span>}
      </div>
    </div>
  );
}
