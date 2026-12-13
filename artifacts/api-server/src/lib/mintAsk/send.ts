import { db, mintAskRequestsTable } from "@workspace/db";
import { and, eq, isNull } from "drizzle-orm";
import { MissiveApiError, missiveGet, missivePost } from "../missive/client";
import { logger } from "../logger";
import { publicBaseUrl } from "../publicUrl";
import { buildEmail } from "./emailHtml";
import { MintAskError, getRequest } from "./service";
import { LINK_TTL_DAYS, newToken, type SampleOrder } from "./questions";
import { getMintAskSender } from "./sender";

/**
 * One internal test send per Mint Ask record through Missive.
 * Hard limits: development only, fixed internal recipient, sender chosen in
 * Mint Ask settings (recorded per record),
 * atomic claim before the provider call, and no automatic retry — an
 * ambiguous provider result is recorded as `unconfirmed` for a human to check.
 */
export const TEST_RECIPIENT = "tyler@mintprintworks.com";

export function responseUrl(token: string): string {
  return `${publicBaseUrl()}/api/mint-ask/r/${token}`;
}

export interface SendResult { state: "sent" | "failed" | "unconfirmed"; subject: string; to: string; from: string; responseUrl: string; detail: string; missiveDraftId: string | null; delivery?: string | null }

export async function sendTestEmail(id: string): Promise<SendResult> {
  if (process.env.REPLIT_DEPLOYMENT === "1") throw new MintAskError("invalid", "Mint Ask is development-only");
  const existing = await getRequest(id);
  if (!existing) throw new MintAskError("not_found", "Test record not found");
  // Fresh link at send time (only the hash is stored), claimed atomically with the send slot.
  const { token, hash } = newToken();
  const expiresAt = new Date(Date.now() + LINK_TTL_DAYS * 86_400_000);
  const sender = await getMintAskSender();
  const { subject, html } = buildEmail({ link: responseUrl(token), sample: existing.sample as SampleOrder, reference: existing.reference, expiresAt });
  const [claimed] = await db.update(mintAskRequestsTable)
    .set({ tokenHash: hash, expiresAt, sendState: "claimed", sendTo: TEST_RECIPIENT, sendSubject: subject, sendFrom: sender.address })
    .where(and(eq(mintAskRequestsTable.id, id), isNull(mintAskRequestsTable.sendState)))
    .returning();
  if (!claimed) throw new MintAskError("conflict", "A test email was already sent (or attempted) for this record.");

  const url = responseUrl(token);
  const finish = async (state: SendResult["state"], detail: string, draftId: string | null): Promise<SendResult> => {
    await db.update(mintAskRequestsTable)
      .set({ sendState: state, sendDetail: detail, missiveDraftId: draftId, sentAt: state === "sent" ? new Date() : null })
      .where(eq(mintAskRequestsTable.id, id));
    return { state, subject, to: TEST_RECIPIENT, from: sender.address, responseUrl: url, detail, missiveDraftId: draftId };
  };

  try {
    const res = await missivePost<{ drafts?: { id?: string } }>("/v1/drafts", {
      drafts: {
        subject,
        body: html,
        from_field: sender,
        to_fields: [{ address: TEST_RECIPIENT, name: "Tyler" }],
        send: true,
      },
    });
    const draftId = res?.drafts?.id ?? null;
    const result = await finish("sent", "Missive accepted the message for sending.", draftId);
    await afterSend(id, draftId);
    // Give Missive a moment, then record whether it actually sent the message.
    await new Promise((r) => setTimeout(r, 8_000));
    const delivery = await checkDelivery(id).catch(() => null);
    return { ...result, delivery: delivery?.state ?? null };
  } catch (err) {
    // A 4xx validation error means Missive refused it: nothing was sent.
    if (err instanceof MissiveApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
      return finish("failed", err.message, null);
    }
    return finish("unconfirmed", err instanceof Error ? err.message : String(err), null);
  }
}

/**
 * Best effort after a confirmed send: remember the Missive conversation (where
 * replies arrive) and put it in the recipient's Missive inbox. Sending from
 * the recipient's own Missive connection otherwise files it straight into the
 * archive as "sent by me". Failures here never affect the send result.
 */
async function afterSend(id: string, messageId: string | null): Promise<void> {
  if (!messageId) return;
  try {
    const m = await missiveGet<{ messages: { conversation?: { id?: string } } }>(`/v1/messages/${encodeURIComponent(messageId)}`);
    const conversationId = m.messages?.conversation?.id;
    if (!conversationId) return;
    await db.update(mintAskRequestsTable).set({ missiveConversationId: conversationId }).where(eq(mintAskRequestsTable.id, id));
    await missivePost("/v1/posts", {
      posts: {
        conversation: conversationId,
        username: "Mint Ask (test)",
        markdown: "Internal Mint Ask test email. Moved to the Inbox so it shows up like a customer email. Replies in this thread are read by the Hub.",
        notification: { title: "Mint Ask test", body: "Internal test email moved to Inbox" },
        add_to_inbox: true,
      },
    });
  } catch (err) {
    logger.warn({ err, id }, "mint ask after-send step failed (email itself was sent)");
  }
}

type MissiveMessageStatus = { messages?: { id?: string; delivered_at?: number | null; email_message_id?: string | null; conversation?: { id?: string; drafts_count?: number; send_later_messages_count?: number } } };

/**
 * Ask Missive what happened to the sent message. "delivered" means Missive
 * shows a sent email with a Message-ID and no draft left waiting in the
 * conversation. A draft still waiting means Missive is retrying (the failure
 * seen when it@ routed to the disconnected account). This confirms that
 * Missive sent it, not that it landed in the recipient's inbox.
 */
export async function checkDelivery(id: string): Promise<{ state: "delivered" | "pending" | "unknown"; detail: string }> {
  const r = await getRequest(id);
  if (!r) throw new MintAskError("not_found", "Test record not found");
  if (!r.missiveDraftId || r.sendState !== "sent") throw new MintAskError("invalid", "This record has no accepted send to check.");
  let state: "delivered" | "pending" | "unknown";
  let detail: string;
  try {
    const m = (await missiveGet<MissiveMessageStatus>(`/v1/messages/${encodeURIComponent(r.missiveDraftId)}`)).messages;
    const waiting = (m?.conversation?.drafts_count ?? 0) + (m?.conversation?.send_later_messages_count ?? 0);
    if (m?.email_message_id && m.delivered_at && waiting === 0) {
      state = "delivered"; detail = `Missive sent it from ${r.sendFrom ?? "the sender"} at ${new Date(m.delivered_at * 1000).toISOString()}.`;
    } else if (waiting > 0) {
      state = "pending"; detail = "Missive still has it waiting as a draft (not sent yet; it may be retrying). Check the sending account in Missive.";
    } else {
      state = "unknown"; detail = "Missive did not report a sent email for this message.";
    }
  } catch (err) {
    state = err instanceof MissiveApiError && err.status === 404 ? "pending" : "unknown";
    detail = state === "pending" ? "Missive has no sent message for this draft yet." : `Could not check: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`;
  }
  await db.update(mintAskRequestsTable).set({ deliveryState: state, deliveryDetail: detail, deliveryCheckedAt: new Date() }).where(eq(mintAskRequestsTable.id, id));
  return { state, detail };
}
