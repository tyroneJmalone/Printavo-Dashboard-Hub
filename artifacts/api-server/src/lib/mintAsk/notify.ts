import { db, mintAskAnswersTable, mintAskNotificationsTable, mintAskRepliesTable, mintAskRequestsTable } from "@workspace/db";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { MissiveApiError, missivePost } from "../missive/client";
import { logger } from "../logger";
import { publicBaseUrl } from "../publicUrl";
import { QUESTION_KEYS, type QuestionKey, type SampleOrder } from "./questions";
import { requesterEmail, responderEmail, type CurrentAnswers } from "./notifyEmail";
import { TEST_RECIPIENT } from "./send";
import { getMintAskSender, type Sender } from "./sender";
import { checkDueReplies } from "./replies";

/**
 * After answers arrive, email both parties once the answers have settled:
 * the customer (in the original thread) and the staff requester.
 *
 * - Debounced: a round goes out QUIET_MS after the last newly recorded answer,
 *   so three quick taps produce one pair of emails, not three.
 * - One claim per round (compare-and-set on notified_through), one claimed
 *   row per audience, never retried; ambiguous provider results are recorded
 *   as `unconfirmed`.
 * - Pilot limits: development only; both emails go to the internal test
 *   inbox. The intended requester address is recorded in the row detail.
 *
 * The watcher only runs while there are sent, unexpired Mint Ask records. It
 * starts lazily (on send, on an answer, or when an admin opens the page), not
 * at boot, and stops itself when nothing is left to watch.
 */
export const QUIET_MS = 2 * 60_000;
const TICK_MS = 30_000;
/** Hard cap on confirmation rounds per record (a safety stop, not a normal limit). */
const MAX_ROUNDS = 12;
let timer: NodeJS.Timeout | null = null;
let ticking = false;

export function ensureMintAskWatcher(): void {
  if (timer || process.env.REPLIT_DEPLOYMENT === "1") return;
  timer = setInterval(() => { void tick(); }, TICK_MS);
  timer.unref();
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(mintAskRequestsTable)
      .where(and(eq(mintAskRequestsTable.sendState, "sent"), gt(mintAskRequestsTable.expiresAt, new Date())))) as [{ n: number }];
    if (!n) { if (timer) clearInterval(timer); timer = null; return; }
    await checkDueReplies().catch((err) => logger.warn({ err }, "mint ask reply check failed"));
    await sendDueConfirmations();
  } catch (err) {
    logger.warn({ err }, "mint ask watcher tick failed");
  } finally {
    ticking = false;
  }
}

async function sendDueConfirmations(): Promise<void> {
  const due = await db.execute<{ id: string; notified_through: Date | null; notify_round: number }>(sql`
    SELECT r.id, r.notified_through, r.notify_round
    FROM mint_ask_requests r JOIN mint_ask_answers a ON a.request_id = r.id
    WHERE r.send_state = 'sent' AND r.expires_at > now() AND r.notify_round < ${MAX_ROUNDS}
    GROUP BY r.id
    HAVING max(a.recorded_at) > coalesce(r.notified_through, 'epoch'::timestamptz)
       AND max(a.recorded_at) < now() - ${`${QUIET_MS} milliseconds`}::interval`);
  for (const row of due.rows) {
    try { await sendRound(row.id, row.notified_through ? new Date(row.notified_through) : null, Number(row.notify_round)); }
    catch (err) { logger.error({ err, id: row.id }, "mint ask confirmation round failed"); }
  }
}

async function sendRound(requestId: string, prevThrough: Date | null, prevRound: number): Promise<void> {
  // Claim this round atomically (compare-and-set on the round number; a
  // concurrent tick loses). notified_through is copied inside the database so
  // it keeps full microsecond precision — round-tripping it through a JS Date
  // truncates to milliseconds and made the same answers look new every tick.
  const [claimed] = await db.update(mintAskRequestsTable)
    .set({
      notifiedThrough: sql`(SELECT max(recorded_at) FROM mint_ask_answers WHERE request_id = ${requestId})`,
      notifyRound: sql`${mintAskRequestsTable.notifyRound} + 1`,
    })
    .where(and(eq(mintAskRequestsTable.id, requestId), eq(mintAskRequestsTable.notifyRound, prevRound)))
    .returning();
  if (!claimed) return;

  const rows = await db.select().from(mintAskAnswersTable)
    .where(and(eq(mintAskAnswersTable.requestId, requestId), isNull(mintAskAnswersTable.supersededAt)));
  const current: CurrentAnswers = {};
  for (const r of rows) {
    current[r.questionKey as QuestionKey] = {
      value: r.value, source: r.source, at: r.confirmedAt,
      changedThisRound: prevThrough ? r.recordedAt.getTime() > prevThrough.getTime() : true,
    };
  }
  const [{ pending }] = (await db.select({ pending: sql<number>`count(*)::int` }).from(mintAskRepliesTable)
    .where(and(eq(mintAskRepliesTable.requestId, requestId), eq(mintAskRepliesTable.state, "needs_review")))) as [{ pending: number }];
  const sample = claimed.sample as SampleOrder;
  // Stay on the address the original email came from, so the thread is consistent.
  const current0 = await getMintAskSender();
  const sender: Sender = claimed.sendFrom ? { address: claimed.sendFrom, name: current0.address === claimed.sendFrom ? current0.name : "Mint Printworks" } : current0;

  const responder = responderEmail({ sample, reference: claimed.reference, current, originalSubject: claimed.sendSubject ?? "Your order" });
  await sendOne(requestId, claimed.notifyRound, "responder", responder.subject, responder.html, claimed.missiveConversationId, sender, `Customer confirmation (pilot: sent to ${TEST_RECIPIENT})`);

  const requester = requesterEmail({ sample, reference: claimed.reference, current, hubUrl: `${publicBaseUrl()}/mint-ask`, pendingReview: pending });
  await sendOne(requestId, claimed.notifyRound, "requester", requester.subject, requester.html, null, sender, `Staff copy for ${claimed.createdBy} (pilot: sent to ${TEST_RECIPIENT})`);
  logger.info({ requestId, round: claimed.notifyRound, answered: QUESTION_KEYS.filter((k) => current[k]).length }, "mint ask confirmations sent");
}

async function sendOne(requestId: string, round: number, audience: "responder" | "requester", subject: string, html: string, conversationId: string | null, sender: Sender, note: string): Promise<void> {
  const [row] = await db.insert(mintAskNotificationsTable).values({ requestId, round, audience, state: "claimed", sendTo: TEST_RECIPIENT, subject, detail: note })
    .onConflictDoNothing().returning();
  if (!row) return;
  const finish = (state: string, detail: string, draftId: string | null) => db.update(mintAskNotificationsTable)
    .set({ state, detail: `${note}. ${detail}`, missiveDraftId: draftId }).where(eq(mintAskNotificationsTable.id, row.id));
  try {
    const res = await missivePost<{ drafts?: { id?: string } }>("/v1/drafts", {
      drafts: {
        subject,
        body: html,
        from_field: sender,
        to_fields: [{ address: TEST_RECIPIENT, name: "Tyler" }],
        // The customer copy replies in the original thread; the staff copy starts its own.
        ...(conversationId ? { conversation: conversationId } : {}),
        add_to_inbox: true,
        send: true,
      },
    });
    await finish("sent", "Missive accepted the message for sending.", res?.drafts?.id ?? null);
  } catch (err) {
    if (err instanceof MissiveApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
      await finish("failed", err.message, null);
      return;
    }
    await finish("unconfirmed", err instanceof Error ? err.message : String(err), null);
  }
}

/** For the admin page. */
export async function notificationsFor(requestIds: string[]) {
  if (!requestIds.length) return [];
  return db.select().from(mintAskNotificationsTable).where(inArray(mintAskNotificationsTable.requestId, requestIds)).orderBy(desc(mintAskNotificationsTable.createdAt));
}
