import { pool } from "@workspace/db";
import { missiveGet } from "../missive/client";
import { evaluateCloseEmail, MERCH_PAYOUTS_LABEL, type StoreDraft } from "./closeEmailAutoImport";

/**
 * Store page "Fetch close email" (Tyler, 2026-12-15): on demand, find this one
 * store's newest Chipply "Web Store Closed" email in Missive and fill the store
 * details from it, instead of pasting the email by hand.
 *
 * Rules (same trust rules as the automatic import):
 *  - Only emails sent by chipply.com are used (GET only). The "Merch Payouts" label is searched
 *    first, then (Tyler, 2026-12-15) every inbox the Missive account can see, newest first,
 *    within a time budget, so untagged close emails are found too.
 *  - The email must carry exactly this store's Sales ID in its chipply.com link.
 *    The subject name only narrows which conversations are opened; it never decides.
 *  - Empty store fields are filled. A filled field whose value differs is never
 *    overwritten: the email's figures wait as a pending update on the store page.
 *  - Works for any store, including ones that closed before the automatic import's
 *    start date, because a person asked for this specific store.
 */

const CLOSE_SUBJECT_RE = /\s*[-–—]\s*Web\s*Store\s*Closed\s*$/i;
const PAGE_LIMIT = 50;
const MAX_PAGES = 30;
const MAX_CONVERSATIONS = 12;
const MAX_ALL_PAGES = 60;
/** The store-page request must answer before the ~48 s proxy limit. */
const SEARCH_BUDGET_MS = 30_000;

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => typeof x === "object" && x !== null) : []);
const epochDate = (v: unknown): Date | null => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : null;
};
/** Lowercase letters and digits only, for loose subject matching. */
export const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** True when the email subject's store name plausibly names this Hub store (narrowing only). */
export function subjectMatchesStore(subject: string, storeName: string): boolean {
  if (!CLOSE_SUBJECT_RE.test(subject)) return false;
  const a = nameKey(subject.replace(CLOSE_SUBJECT_RE, "")), b = nameKey(storeName);
  if (a.length < 3 || b.length < 3) return false;
  return a === b || b.startsWith(a) || a.startsWith(b);
}

export interface FoundEmail {
  messageId: string; conversationId: string; subject: string; deliveredAt: Date; draft: StoreDraft;
}
export interface FindResult {
  found: FoundEmail | null;
  /** Close emails for this store that were read but not usable, with the reason. */
  skipped: Array<{ subject: string; deliveredAt: string | null; reason: string }>;
  conversationsChecked: number;
}

/**
 * Newest usable close email for one Sales ID. `knownMessageIds` are messages the
 * automatic import already tied to this Sales ID (read directly, no name needed).
 */
export async function findStoreCloseEmail(
  get: <T>(path: string) => Promise<T>,
  store: { eventId: string; storeName: string },
  knownMessages: Array<{ messageId: string; conversationId: string }> = [],
  opts: { deadline?: number; allMailbox?: boolean } = {},
): Promise<FindResult & { searchedAllMailboxesBackTo?: string | null }> {
  const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
  const opened = new Set<string>();
  const skipped: FindResult["skipped"] = [];

  /** Conversation ids from one Missive list, newest activity first, whose subject names this store. */
  const scan = async (filter: string, maxPages: number) => {
    const ids: string[] = [];
    let until: number | undefined, oldestSeen: number | undefined;
    for (let page = 0; page < maxPages && ids.length < MAX_CONVERSATIONS && Date.now() < deadline; page++) {
      const qs = `${filter}&limit=${PAGE_LIMIT}${until !== undefined ? `&until=${until}` : ""}`;
      const items = arr((await get<Json>(`/v1/conversations?${qs}`)).conversations);
      if (!items.length) break;
      let oldest: number | undefined;
      for (const c of items) {
        const last = Number(c.last_activity_at);
        if (Number.isFinite(last)) oldest = oldest === undefined ? last : Math.min(oldest, last);
        const id = str(c.id);
        if (id && !opened.has(id) && !ids.includes(id) && subjectMatchesStore(str(c.latest_message_subject ?? c.subject), store.storeName)) ids.push(id);
      }
      oldestSeen = oldest;
      if (items.length < PAGE_LIMIT || oldest === undefined || (until !== undefined && oldest >= until)) { oldestSeen = undefined; break; }
      until = oldest;
    }
    return { ids, oldestSeen };
  };

  /** Newest usable message for this Sales ID among these conversations. */
  const check = async (convIds: string[]): Promise<FoundEmail | null> => {
    const candidates: Array<{ messageId: string; conversationId: string; subject: string; deliveredAt: Date; fromAddress: string }> = [];
    for (const convId of convIds) {
      if (opened.has(convId) || opened.size >= MAX_CONVERSATIONS * 2) continue;
      opened.add(convId);
      const msgs = arr((await get<Json>(`/v1/conversations/${encodeURIComponent(convId)}/messages?limit=10`)).messages);
      for (const m of msgs) {
        const deliveredAt = epochDate(m.delivered_at ?? m.created_at);
        const subject = str(m.subject);
        if (!str(m.id) || !deliveredAt || !CLOSE_SUBJECT_RE.test(subject)) continue;
        candidates.push({ messageId: str(m.id), conversationId: convId, subject, deliveredAt, fromAddress: str((m.from_field as Json | undefined)?.address) });
      }
    }
    candidates.sort((a, b) => b.deliveredAt.getTime() - a.deliveredAt.getTime());
    for (const m of candidates) {
      const payload = await get<Json>(`/v1/messages/${encodeURIComponent(m.messageId)}`);
      const msg = (Array.isArray(payload.messages) ? arr(payload.messages)[0] : (payload.messages as Json | undefined)) ?? {};
      const ev = evaluateCloseEmail({ ...m, html: str(msg.body) });
      if (ev.outcome === "ready" && ev.salesId === store.eventId) return { ...m, draft: ev.draft };
      // Emails for a different Sales ID (another store with a similar name) are simply not this store's.
      if (ev.salesId && ev.salesId !== store.eventId) continue;
      skipped.push({ subject: m.subject, deliveredAt: m.deliveredAt.toISOString(), reason: ev.outcome === "ready" ? "Different Sales ID" : ev.detail });
    }
    return null;
  };

  // 1) Conversations the automatic import already tied to this Sales ID, plus the Merch Payouts label.
  const labeled = await scan(`shared_label=${MERCH_PAYOUTS_LABEL.id}`, MAX_PAGES);
  let found = await check([...new Set([...knownMessages.map(k => k.conversationId), ...labeled.ids])]);
  if (found) return { found, skipped, conversationsChecked: opened.size };
  // 2) Untagged emails: every conversation the Missive account can see, newest first, until the time budget runs out.
  if (opts.allMailbox === false) return { found: null, skipped, conversationsChecked: opened.size };
  const all = await scan("all=true", MAX_ALL_PAGES);
  found = await check(all.ids);
  return {
    found, skipped, conversationsChecked: opened.size,
    searchedAllMailboxesBackTo: all.oldestSeen === undefined ? null : new Date(all.oldestSeen * 1000).toISOString(),
  };
}

const FIELDS = [
  ["org_contact", "orgContact"], ["store_admin", "storeAdmin"], ["closed_at", "closedAt"], ["num_orders", "numOrders"],
  ["num_products", "numProducts"], ["total_dollars", "totalDollars"], ["fundraising", "fundraising"],
] as const;
const same = (a: unknown, b: unknown) => (a === null || a === undefined || a === "") ? (b === null || b === undefined || b === "")
  : typeof b === "number" || /^-?\d+(\.\d+)?$/.test(String(b)) ? Number(a) === Number(b) : String(a).trim() === String(b ?? "").trim();

export type FetchOutcome = "filled" | "pending_review" | "already_up_to_date" | "not_found";

export async function fetchCloseEmailForStore(storeId: string, by: string, expectedSalesId?: string) {
  const s = await pool.query<{ event_id: string | null; store_name: string }>("SELECT event_id, store_name FROM chipply_stores WHERE id = $1", [storeId]);
  const store = s.rows[0];
  if (!store) throw Object.assign(new Error("Store not found"), { status: 404 });
  if (expectedSalesId && expectedSalesId !== store.event_id) throw new Error("Sales ID changed");
  if (!store.event_id) throw Object.assign(new Error("This store has no Chipply Sales ID, so its close email cannot be matched."), { status: 409 });
  const known = await pool.query<{ message_id: string; conversation_id: string }>(
    "SELECT message_id, conversation_id FROM chipply_close_email_imports WHERE sales_id = $1", [store.event_id]);
  const r = await findStoreCloseEmail(<T,>(path: string) => missiveGet<T>(path), { eventId: store.event_id, storeName: store.store_name },
    known.rows.map(k => ({ messageId: k.message_id, conversationId: k.conversation_id })), { deadline: Date.now() + SEARCH_BUDGET_MS });
  if (!r.found) return { outcome: "not_found" as FetchOutcome, filled: [] as string[], differing: [] as string[], email: null, skipped: r.skipped, conversationsChecked: r.conversationsChecked, searchedAllMailboxesBackTo: r.searchedAllMailboxesBackTo ?? null };
  return applyFoundEmail(storeId, r.found, by, r);
}

async function applyFoundEmail(storeId: string, f: FoundEmail, by: string, r: FindResult) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cur = (await client.query(
      `SELECT org_contact, store_admin, closed_at::text AS closed_at, num_orders, num_products, total_dollars::text AS total_dollars,
              fundraising::text AS fundraising, event_id FROM chipply_stores WHERE id = $1 FOR UPDATE`, [storeId])).rows[0];
    if (!cur || cur.event_id !== f.draft.eventId) throw Object.assign(new Error("The store's Sales ID changed; try again."), { status: 409 });
    const filled: string[] = [], differing: string[] = [];
    const sets: string[] = [], vals: unknown[] = [storeId];
    for (const [col, key] of FIELDS) {
      const next = f.draft[key];
      if (next === null || next === undefined || next === "") continue;
      const have = cur[col];
      if (have === null || have === undefined || have === "") { vals.push(next); sets.push(`${col} = $${vals.length}`); filled.push(key); }
      else if (!same(have, next)) differing.push(key);
    }
    if (sets.length) {
      await client.query(`UPDATE chipply_stores SET ${sets.join(", ")}, raw_source = COALESCE(raw_source, $${vals.length + 1}), updated_at = now() WHERE id = $1`,
        [...vals, f.draft.rawSource.replace("Created automatically from", "Filled on request from")]);
    }
    let outcome: FetchOutcome = filled.length ? "filled" : "already_up_to_date";
    if (differing.length) {
      const ins = await client.query(
        `INSERT INTO chipply_store_pending_updates (store_id, message_id, delivered_at, figures)
         VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (message_id) DO NOTHING RETURNING id`,
        [storeId, f.messageId, f.deliveredAt, JSON.stringify({
          storeName: f.draft.storeName, orgContact: f.draft.orgContact, storeAdmin: f.draft.storeAdmin, closedAt: f.draft.closedAt,
          numOrders: f.draft.numOrders, numProducts: f.draft.numProducts, totalDollars: f.draft.totalDollars, fundraising: f.draft.fundraising,
          previous: { numOrders: cur.num_orders, fundraising: cur.fundraising },
        })]);
      if (ins.rowCount || !filled.length) outcome = "pending_review";
    }
    await client.query(
      `INSERT INTO chipply_close_email_imports (message_id, conversation_id, subject, delivered_at, sales_id, outcome, detail, store_id)
       VALUES ($1,$2,$3,$4,$5,'manual_fetch',$6,$7) ON CONFLICT (message_id) DO NOTHING`,
      [f.messageId, f.conversationId, f.subject.slice(0, 500), f.deliveredAt, f.draft.eventId,
        `Fetched on request by ${by}. Filled: ${filled.join(", ") || "nothing"}${differing.length ? `; differing (for review): ${differing.join(", ")}` : ""}.`, storeId]);
    // The import ledger is unique per message, so it cannot timestamp repeat fetches.
    await client.query(`INSERT INTO app_settings (key,value) VALUES ($1,jsonb_build_object('at',now()))
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [`chipply_email_success:${storeId}:${f.draft.eventId}`]);
    await client.query("COMMIT");
    return { outcome, filled, differing, email: { subject: f.subject, deliveredAt: f.deliveredAt.toISOString() }, skipped: r.skipped, conversationsChecked: r.conversationsChecked };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally { client.release(); }
}
