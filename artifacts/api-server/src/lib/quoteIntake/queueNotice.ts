import { createHash } from "node:crypto";
import { ReplitConnectors } from "@replit/connectors-sdk";
import { pool } from "@workspace/db";
import { ownWords } from "./missiveComments";
import type { QueueNotice } from "./quoteQueue";

/**
 * Result email for every processed quote-queue request (Tyler, 2026-12-10):
 * sent to the person who submitted it, titled "Breezy Quote- <customer>",
 * with the Missive thread link, a summary, the success/fail result and, on
 * success, the Printavo admin link. One email per request (idempotency key =
 * comment id); a failed send is logged on the queue row and never changes
 * the quote outcome or causes reprocessing.
 */

export const missiveThreadUrl = (conversationId: string) => `https://mail.missiveapp.com/#inbox/conversations/${encodeURIComponent(conversationId)}`;
export const printavoAdminUrl = (visualId: number) => `https://www.printavo.com/invoices/${visualId}`;

const RESULT_LABEL: Record<string, string> = {
  created: "Success: unsent quote created in Printavo",
  held: "Not created: held",
  duplicate: "Not created: possible duplicate",
  failed: "Failed: needs a manual check",
};

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function buildQueueNoticeEmail(n: QueueNotice, from: string) {
  const o = n.outcome;
  const success = o.status === "created";
  const customer = (o.customerLabel ?? "").trim() || "Unknown customer";
  const subject = `Breezy Quote- ${customer}`.slice(0, 200);
  const thread = missiveThreadUrl(n.conversationId);
  const printavo = success && o.visualId ? printavoAdminUrl(o.visualId) : null;
  const request = ownWords(n.commentText).trim().slice(0, 3000) || "(empty request)";
  const result = RESULT_LABEL[o.status] ?? o.status;
  const facts: Array<[string, string]> = [
    ["Result", result],
    ["Customer", customer],
    ...(o.visualId ? [["Printavo quote", `#${o.visualId}`] as [string, string]] : []),
    ...(o.intakeReference ? [["Hub reference", o.intakeReference] as [string, string]] : []),
    ...(o.total ? [["Total", `$${o.total}`] as [string, string]] : []),
    ...(o.reason ? [[success ? "Notes" : "Reason", o.reason] as [string, string]] : []),
  ];
  const text = [
    `${n.queueSubject}: ${result}`,
    "",
    ...facts.map(([k, v]) => `${k}: ${v}`),
    "",
    `Missive thread: ${thread}`,
    ...(printavo ? [`Printavo: ${printavo}`] : []),
    "",
    "Request:",
    request,
  ].join("\n");
  const html = [
    `<p><strong>${esc(n.queueSubject)}: ${esc(result)}</strong></p>`,
    `<table cellpadding="4" style="border-collapse:collapse">${facts.map(([k, v]) => `<tr><td style="vertical-align:top;color:#555">${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>`,
    `<p><a href="${esc(thread)}">Open the Missive thread</a>${printavo ? ` &middot; <a href="${esc(printavo)}">Open quote #${o.visualId} in Printavo</a>` : ""}</p>`,
    `<p style="color:#555;margin-bottom:4px">Request:</p>`,
    `<pre style="white-space:pre-wrap;font-family:inherit;background:#f6f6f6;padding:8px">${esc(request)}</pre>`,
  ].join("\n");
  return { from, to: [n.to], subject, text, html };
}

/** Live sender: Resend through the installed connector; outcome recorded on the queue row. */
export function createResendQueueNotifier(log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void }) {
  return async (n: QueueNotice): Promise<void> => {
    const body = buildQueueNoticeEmail(n, `Mint Printworks Hub <${process.env.FROM_EMAIL ?? "noreply@mintprintworks.com"}>`);
    let record: Record<string, unknown>;
    try {
      const response = await Promise.race([
        new ReplitConnectors().proxy("resend", "/emails", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": createHash("sha256").update(`quote-queue-notice:${n.commentId}`).digest("hex") },
          body: JSON.stringify(body),
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Resend acknowledgement timed out")), 20_000).unref()),
      ]);
      if (!response.ok) throw new Error(`Resend returned HTTP ${response.status}`);
      const result = (await response.json()) as { id?: string };
      if (!result.id) throw new Error("Resend did not confirm a message ID");
      record = { state: "sent", to: n.to, subject: body.subject, providerId: result.id, at: new Date().toISOString() };
      log.info({ commentId: n.commentId, providerId: result.id }, "Quote queue result email sent");
    } catch (err) {
      record = { state: "failed", to: n.to, subject: body.subject, error: err instanceof Error ? err.message.slice(0, 300) : "unknown", at: new Date().toISOString() };
      log.error({ err, commentId: n.commentId }, "Quote queue result email not sent");
    }
    await pool.query(
      "UPDATE quote_queue_comments SET detail = coalesce(detail, '{}'::jsonb) || jsonb_build_object('resultEmail', $2::jsonb) WHERE comment_id = $1",
      [n.commentId, JSON.stringify(record)],
    ).catch((err: unknown) => log.error({ err, commentId: n.commentId }, "Could not record the quote queue result email"));
  };
}
