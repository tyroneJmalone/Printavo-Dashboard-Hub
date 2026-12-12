import { BODY, FONT, INK, LINE, MUTED, button, emailDocument, eyebrow } from "./emailHtml";
import { BRAND } from "./brand";
import { QUESTION_KEYS, QUESTION_TITLE, answerLabel, escapeHtml as e, type QuestionKey, type SampleOrder } from "./questions";

/**
 * Confirmation emails sent after a customer answers:
 *  - responder: the customer, as a reply in the original email thread
 *  - requester: the staff member who asked, as a separate summary
 */

export interface AnswerSummary { value: string; source: string; at: Date; changedThisRound: boolean }
export type CurrentAnswers = Partial<Record<QuestionKey, AnswerSummary>>;

const SOURCE_TEXT: Record<string, string> = { page: "on the answer page", tap: "one tap in the email", reply: "email reply", reply_reviewed: "email reply, confirmed by staff" };

function answerRows(current: CurrentAnswers, opts: { showSource: boolean }): string {
  return QUESTION_KEYS.map((k) => {
    const a = current[k];
    const value = a ? e(answerLabel(k, a.value)) : `<span style="color:${MUTED};font-weight:400;">Still needed</span>`;
    const badge = a?.changedThisRound ? `<span style="display:inline-block;margin-left:8px;padding:1px 8px;border-radius:9px;background:${BRAND.green};color:${INK};font-size:11px;font-weight:700;vertical-align:2px;">NEW</span>` : "";
    const src = opts.showSource && a ? `<div style="font-size:12px;color:${MUTED};margin-top:2px;">via ${e(SOURCE_TEXT[a.source] ?? a.source)}</div>` : "";
    return `<tr><td style="padding:12px 16px;border-top:1px solid ${LINE};font-family:${FONT};">
<div style="font-size:12px;line-height:16px;color:${MUTED};">${e(QUESTION_TITLE[k])}</div>
<div style="font-size:16px;line-height:22px;font-weight:700;color:${INK};margin-top:2px;">${value}${badge}</div>${src}
</td></tr>`;
  }).join("\n");
}

function answersTable(current: CurrentAnswers, opts: { showSource: boolean }): string {
  return `<tr><td style="padding:0 28px 20px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border:1px solid ${LINE};border-radius:14px;border-top:0;overflow:hidden;">
${answerRows(current, opts)}
</table></td></tr>`;
}

function intro(title: string, body: string, label?: string): string {
  return `<tr><td style="padding:28px 28px 16px 28px;font-family:${FONT};" class="px">
${label ? `${eyebrow(label)}<div style="height:6px;line-height:6px;font-size:0;">&nbsp;</div>` : ""}<div class="h1" style="font-size:26px;line-height:32px;font-weight:800;color:${INK};">${title}</div>
<div style="font-size:15px;line-height:23px;color:${BODY};margin-top:10px;">${body}</div>
</td></tr>`;
}

export function responderEmail(p: { sample: SampleOrder; reference: string; current: CurrentAnswers; originalSubject: string }): { subject: string; html: string } {
  const answered = QUESTION_KEYS.filter((k) => p.current[k]).length;
  const missing = QUESTION_KEYS.filter((k) => !p.current[k]);
  const subject = /^re:/i.test(p.originalSubject) ? p.originalSubject : `Re: ${p.originalSubject}`;
  const title = answered === 3 ? `Thanks ${e(p.sample.contactFirstName)}, you&rsquo;re all set!` : `Thanks ${e(p.sample.contactFirstName)}, we got your answers`;
  const body = answered === 3
    ? `Here&rsquo;s what we have for your <strong>${e(p.sample.orderTitle)}</strong>. We&rsquo;ll take it from here.`
    : `Here&rsquo;s what we have so far for your <strong>${e(p.sample.orderTitle)}</strong>. We still need ${missing.length === 1 ? "one more answer" : `${missing.length} more answers`}: ${missing.map((k) => e(QUESTION_TITLE[k].toLowerCase())).join(" and ")}.`;
  const content = `${intro(title, body, answered === 3 ? "All set" : `${answered} of 3 answered`)}
${answersTable(p.current, { showSource: false })}
<tr><td style="padding:0 28px 26px 28px;font-family:${FONT};font-size:14px;line-height:21px;color:${BODY};" class="px">
Need to change something? Tap a different answer in our earlier email, or just reply to this one.
</td></tr>`;
  return {
    subject,
    html: emailDocument({ subject, preheader: answered === 3 ? "All three answers received. Here's what we have." : `${answered} of 3 answers received. Here&rsquo;s what we have so far.`, reference: p.reference, content, footer: "You're receiving this because you answered questions about your order." }),
  };
}

export function requesterEmail(p: { sample: SampleOrder; reference: string; current: CurrentAnswers; hubUrl: string; pendingReview: number }): { subject: string; html: string } {
  const answered = QUESTION_KEYS.filter((k) => p.current[k]).length;
  const who = p.sample.contactName.replace(/\s*\(sample\)$/, "");
  const subject = `[INTERNAL TEST] Mint Ask ${p.reference}: ${who} answered ${answered} of 3`;
  const review = p.pendingReview > 0
    ? `<tr><td style="padding:0 28px 16px 28px;font-family:${FONT};font-size:14px;line-height:21px;color:${INK};" class="px"><div style="background:${BRAND.lavenderTint};border:1px solid ${BRAND.lavender};border-radius:10px;padding:10px 14px;"><strong>${p.pendingReview} unclear ${p.pendingReview === 1 ? "answer" : "answers"} from an email reply</strong> ${p.pendingReview === 1 ? "needs" : "need"} your review in the Hub.</div></td></tr>`
    : "";
  const content = `${intro(`${e(who)} answered ${answered} of 3`, `${e(p.sample.organization.replace(/\s*\(sample\)$/, ""))} · <strong>${e(p.sample.orderTitle)}</strong> · ${p.sample.quantity} × ${e(p.sample.garment)}`, "Staff update")}
${review}
${answersTable(p.current, { showSource: true })}
<tr><td style="padding:0 28px 26px 28px;" class="px">${button(p.hubUrl, "Open in the Hub", { primary: true })}</td></tr>`;
  return {
    subject,
    html: emailDocument({ subject, preheader: `${answered} of 3 answered for ${p.sample.orderTitle}.`, reference: p.reference, content, footer: "Staff copy. The customer received their own confirmation in the original email thread.", staff: true }),
  };
}
