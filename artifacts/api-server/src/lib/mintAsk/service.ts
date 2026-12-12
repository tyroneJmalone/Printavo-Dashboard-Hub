import { db, mintAskRequestsTable, mintAskAnswersTable } from "@workspace/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { LINK_TTL_DAYS, QUESTION_KEYS, hashToken, newToken, plausibleToken, syntheticSample, type QuestionKey, type SampleOrder } from "./questions";

export type MintAskRequest = typeof mintAskRequestsTable.$inferSelect;
export type MintAskAnswer = typeof mintAskAnswersTable.$inferSelect;

export class MintAskError extends Error {
  constructor(public readonly code: "not_found" | "expired" | "conflict" | "invalid", message: string) {
    super(message);
  }
}

function reference(): string {
  return `MA-${Math.floor(1000 + Math.random() * 9000)}`;
}

/** Create a synthetic test record. The raw token is returned ONCE. */
export async function createTestRequest(createdBy: string): Promise<{ request: MintAskRequest; token: string }> {
  const { token, hash } = newToken();
  const [request] = await db.insert(mintAskRequestsTable).values({
    reference: reference(),
    tokenHash: hash,
    expiresAt: new Date(Date.now() + LINK_TTL_DAYS * 86_400_000),
    sample: syntheticSample(),
    createdBy,
  }).returning();
  return { request: request!, token };
}

/** Issue a fresh link (old link stops working). Refused once a send has been attempted. */
export async function rotateLink(id: string): Promise<{ request: MintAskRequest; token: string }> {
  const { token, hash } = newToken();
  const [request] = await db.update(mintAskRequestsTable)
    .set({ tokenHash: hash, expiresAt: new Date(Date.now() + LINK_TTL_DAYS * 86_400_000) })
    .where(and(eq(mintAskRequestsTable.id, id), isNull(mintAskRequestsTable.sendState)))
    .returning();
  if (!request) throw new MintAskError("conflict", "A test email was already sent for this record; its link can no longer be replaced.");
  return { request, token };
}

/** Resolve a link token. Expired links throw `expired`; unknown ones `not_found`. */
export async function findByToken(token: string): Promise<MintAskRequest> {
  if (!plausibleToken(token)) throw new MintAskError("not_found", "Link not found");
  const [request] = await db.select().from(mintAskRequestsTable).where(eq(mintAskRequestsTable.tokenHash, hashToken(token)));
  if (!request) throw new MintAskError("not_found", "Link not found");
  if (request.expiresAt.getTime() <= Date.now()) throw new MintAskError("expired", "This link has expired");
  return request;
}

export async function currentAnswers(requestId: string): Promise<Partial<Record<QuestionKey, MintAskAnswer>>> {
  const rows = await db.select().from(mintAskAnswersTable)
    .where(and(eq(mintAskAnswersTable.requestId, requestId), isNull(mintAskAnswersTable.supersededAt)));
  const out: Partial<Record<QuestionKey, MintAskAnswer>> = {};
  for (const r of rows) out[r.questionKey as QuestionKey] = r;
  return out;
}

/**
 * Store explicitly confirmed answers. Each question is its own row; an
 * unchanged answer is left alone, a changed one supersedes the previous row.
 * Returns the keys that were actually saved.
 */
export async function confirmAnswers(token: string, answers: Partial<Record<QuestionKey, string>>): Promise<{ request: MintAskRequest; saved: QuestionKey[] }> {
  const request = await findByToken(token);
  const keys = QUESTION_KEYS.filter((k) => answers[k]);
  if (!keys.length) throw new MintAskError("invalid", "Choose at least one answer before confirming.");
  const saved: QuestionKey[] = [];
  await db.transaction(async (tx) => {
    // Serialize confirmations for one record so the "current answer" index never races.
    await tx.execute(sql`SELECT id FROM mint_ask_requests WHERE id = ${request.id} FOR UPDATE`);
    const existing = await tx.select().from(mintAskAnswersTable)
      .where(and(eq(mintAskAnswersTable.requestId, request.id), isNull(mintAskAnswersTable.supersededAt), inArray(mintAskAnswersTable.questionKey, keys)));
    const now = new Date();
    for (const key of keys) {
      const value = answers[key]!;
      const prev = existing.find((e) => e.questionKey === key);
      if (prev?.value === value) continue;
      if (prev) await tx.update(mintAskAnswersTable).set({ supersededAt: now }).where(eq(mintAskAnswersTable.id, prev.id));
      await tx.insert(mintAskAnswersTable).values({ requestId: request.id, questionKey: key, value, confirmedAt: now });
      saved.push(key);
    }
  });
  return { request, saved };
}

export interface AdminRecord {
  id: string; reference: string; createdBy: string; createdAt: string; expiresAt: string; expired: boolean;
  sample: SampleOrder;
  send: { state: string | null; to: string | null; subject: string | null; detail: string | null; sentAt: string | null };
  answers: Array<{ questionKey: string; value: string; confirmedAt: string; current: boolean }>;
}

export async function listForAdmin(limit = 25): Promise<AdminRecord[]> {
  const requests = await db.select().from(mintAskRequestsTable).orderBy(desc(mintAskRequestsTable.createdAt)).limit(limit);
  if (!requests.length) return [];
  const answers = await db.select().from(mintAskAnswersTable)
    .where(inArray(mintAskAnswersTable.requestId, requests.map((r) => r.id)))
    .orderBy(desc(mintAskAnswersTable.confirmedAt));
  return requests.map((r) => ({
    id: r.id, reference: r.reference, createdBy: r.createdBy, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(),
    expired: r.expiresAt.getTime() <= Date.now(),
    sample: r.sample as SampleOrder,
    send: { state: r.sendState, to: r.sendTo, subject: r.sendSubject, detail: r.sendDetail, sentAt: r.sentAt?.toISOString() ?? null },
    answers: answers.filter((a) => a.requestId === r.id).map((a) => ({ questionKey: a.questionKey, value: a.value, confirmedAt: a.confirmedAt.toISOString(), current: !a.supersededAt })),
  }));
}

export async function getRequest(id: string): Promise<MintAskRequest | null> {
  const [r] = await db.select().from(mintAskRequestsTable).where(eq(mintAskRequestsTable.id, id));
  return r ?? null;
}
