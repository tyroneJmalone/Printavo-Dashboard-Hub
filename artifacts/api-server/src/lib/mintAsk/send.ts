import { db, mintAskRequestsTable } from "@workspace/db";
import { and, eq, isNull } from "drizzle-orm";
import { MissiveApiError, missivePost } from "../missive/client";
import { publicBaseUrl } from "../publicUrl";
import { buildEmail } from "./emailHtml";
import { MintAskError, getRequest } from "./service";
import { LINK_TTL_DAYS, newToken, type SampleOrder } from "./questions";

/**
 * One internal test send per Mint Ask record through Missive.
 * Hard limits: development only, fixed internal recipient, fixed IT sender,
 * atomic claim before the provider call, and no automatic retry — an
 * ambiguous provider result is recorded as `unconfirmed` for a human to check.
 */
export const TEST_RECIPIENT = "tyler@mintprintworks.com";
export const TEST_SENDER = { address: "it@mintprintworks.com", name: "Mint Printworks" };

export function responseUrl(token: string): string {
  return `${publicBaseUrl()}/api/mint-ask/r/${token}`;
}

export interface SendResult { state: "sent" | "failed" | "unconfirmed"; subject: string; to: string; from: string; responseUrl: string; detail: string; missiveDraftId: string | null }

export async function sendTestEmail(id: string): Promise<SendResult> {
  if (process.env.REPLIT_DEPLOYMENT === "1") throw new MintAskError("invalid", "Mint Ask is development-only");
  const existing = await getRequest(id);
  if (!existing) throw new MintAskError("not_found", "Test record not found");
  // Fresh link at send time (only the hash is stored), claimed atomically with the send slot.
  const { token, hash } = newToken();
  const expiresAt = new Date(Date.now() + LINK_TTL_DAYS * 86_400_000);
  const { subject, html } = buildEmail({ link: responseUrl(token), sample: existing.sample as SampleOrder, reference: existing.reference, expiresAt });
  const [claimed] = await db.update(mintAskRequestsTable)
    .set({ tokenHash: hash, expiresAt, sendState: "claimed", sendTo: TEST_RECIPIENT, sendSubject: subject })
    .where(and(eq(mintAskRequestsTable.id, id), isNull(mintAskRequestsTable.sendState)))
    .returning();
  if (!claimed) throw new MintAskError("conflict", "A test email was already sent (or attempted) for this record.");

  const url = responseUrl(token);
  const finish = async (state: SendResult["state"], detail: string, draftId: string | null): Promise<SendResult> => {
    await db.update(mintAskRequestsTable)
      .set({ sendState: state, sendDetail: detail, missiveDraftId: draftId, sentAt: state === "sent" ? new Date() : null })
      .where(eq(mintAskRequestsTable.id, id));
    return { state, subject, to: TEST_RECIPIENT, from: TEST_SENDER.address, responseUrl: url, detail, missiveDraftId: draftId };
  };

  try {
    const res = await missivePost<{ drafts?: { id?: string } }>("/v1/drafts", {
      drafts: {
        subject,
        body: html,
        from_field: TEST_SENDER,
        to_fields: [{ address: TEST_RECIPIENT, name: "Tyler" }],
        send: true,
      },
    });
    return await finish("sent", "Missive accepted the message for sending.", res?.drafts?.id ?? null);
  } catch (err) {
    // A 4xx validation error means Missive refused it: nothing was sent.
    if (err instanceof MissiveApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
      return finish("failed", err.message, null);
    }
    return finish("unconfirmed", err instanceof Error ? err.message : String(err), null);
  }
}
