import { pool } from "@workspace/db";
import { missiveGet } from "../missive/client";
import { parseChipplyEmail } from "./parseEmail";

/**
 * Automatic Sales → Chipply Stores creation from Chipply "Web Store Closed"
 * emails (Tyler, 2026-12-11).
 *
 * Source: Missive conversations carrying the organization label (and, since
 * 2026-12-15, every conversation the Missive account can see — see step 1)
 * "Merch Payouts", read with GET requests only through the shared, paced
 * Missive client. Each close email's "View in your browser" link points at
 * mintprintworks.chipply.com with the store's Sales ID (SID=643571). That
 * Sales ID is the same number staff put at the front of Printavo invoice
 * nicknames, i.e. chipply_stores.event_id.
 *
 * Rules:
 *  - A store is created only from ONE exact Sales ID found in a chipply.com
 *    link inside an email sent by chipply.com. Names are never matched.
 *  - Chipply often sends several close emails for one store (it was reopened
 *    and closed again, with higher totals). A store this feature created is
 *    refreshed from a NEWER close email only while nobody has touched it:
 *    no staff edit, no summary fill and no Sales Report import. Any store
 *    entered or edited by staff (archived or not) is never changed; the
 *    newer figures are only noted on the audit row.
 *  - The close email's fundraising figure is stored exactly as the manual
 *    paste import does; it is not a payout (checks still need the Sales
 *    Report and verified notes).
 *  - Stores with zero orders are recorded and skipped.
 *  - Every examined message is recorded once in chipply_close_email_imports,
 *    so its body is never downloaded twice.
 */

export const MERCH_PAYOUTS_LABEL = { name: "Merch Payouts", id: "eef8a163-0986-4e9b-94c6-d9a5dd9636d7" } as const;
/** Close emails delivered before this are ignored (manual entries cover earlier stores). */
export const AUTO_IMPORT_START = new Date("2026-10-01T04:00:00Z");

const CLOSE_SUBJECT_RE = /[-–—]\s*Web\s*Store\s*Closed\s*$/i;
const SALES_ID_RE = /^\d{5,7}$/;
const PAGE_LIMIT = 50;
const MAX_PAGES = 20;
/** The first all-mailbox scan reads about 135 pages for Oct–Dec 2026; later scans only the newest few. */
const MAX_ALL_PAGES = 400;
/** Later all-mailbox scans re-read this much before the last completed scan. */
const ALL_SCAN_OVERLAP_MS = 2 * 24 * 3600 * 1000;
export const ALL_SCAN_SETTING_KEY = "chipply_close_email_all_scan";

export type ImportOutcome =
  | "created"
  | "updated_from_newer_email"
  | "already_in_hub"
  | "no_orders"
  | "no_sales_id"
  | "multiple_sales_ids"
  | "not_from_chipply"
  | "unreadable";

/** Sales IDs from https links on chipply.com (or a subdomain) only. */
export function extractSalesIds(html: string): string[] {
  const ids = new Set<string>();
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const raw = m[1]!.replace(/&amp;/gi, "&").trim();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.protocol !== "https:") continue;
    const host = url.hostname.toLowerCase();
    if (host !== "chipply.com" && !host.endsWith(".chipply.com")) continue;
    for (const [key, value] of url.searchParams) {
      if (key.toLowerCase() === "sid" && SALES_ID_RE.test(value.trim())) ids.add(value.trim());
    }
  }
  return [...ids];
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&gt;/gi, ">")
    .replace(/&lt;/gi, "<")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** Calendar date of an instant in Eastern time (the shop's day). */
export function easternDate(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export interface CloseEmail {
  messageId: string;
  conversationId: string;
  subject: string;
  deliveredAt: Date;
  fromAddress: string;
  html: string;
}

export interface StoreDraft {
  eventId: string;
  storeName: string;
  orgContact: string | null;
  storeAdmin: string | null;
  closedAt: string;
  numOrders: number | null;
  numProducts: number | null;
  totalDollars: string | null;
  fundraising: string | null;
  rawSource: string;
}

export type Evaluation =
  | { outcome: "ready"; salesId: string; draft: StoreDraft }
  | { outcome: Exclude<ImportOutcome, "created" | "updated_from_newer_email" | "already_in_hub">; salesId: string | null; detail: string };

export function missiveWebUrl(conversationId: string): string {
  return `https://mail.missiveapp.com/#inbox/conversations/${encodeURIComponent(conversationId)}`;
}

/** Pure decision for one close email. */
export function evaluateCloseEmail(email: CloseEmail): Evaluation {
  if (!/@(?:[a-z0-9-]+\.)*chipply\.com$/i.test(email.fromAddress.trim())) {
    return { outcome: "not_from_chipply", salesId: null, detail: "Sender is not chipply.com (forwarded or copied emails are not used)." };
  }
  const ids = extractSalesIds(email.html);
  if (ids.length === 0) return { outcome: "no_sales_id", salesId: null, detail: "No chipply.com link with a Sales ID was found." };
  if (ids.length > 1) return { outcome: "multiple_sales_ids", salesId: null, detail: `Several Sales IDs found (${ids.join(", ")}); nothing was created.` };
  const salesId = ids[0]!;
  const text = htmlToText(email.html);
  const parsed = parseChipplyEmail(`${email.subject}\n${text}`);
  const storeName = (parsed.storeName ?? email.subject.replace(CLOSE_SUBJECT_RE, "")).replace(/\s+/g, " ").trim();
  if (!storeName) return { outcome: "unreadable", salesId, detail: "The store name could not be read." };
  if (parsed.numOrders === 0) return { outcome: "no_orders", salesId, detail: "The store closed with 0 orders." };
  const money = (n: number | null) => (n === null ? null : n.toFixed(2));
  return {
    outcome: "ready",
    salesId,
    draft: {
      eventId: salesId,
      storeName: storeName.slice(0, 200),
      orgContact: parsed.orgContact,
      storeAdmin: parsed.storeAdmin,
      closedAt: easternDate(email.deliveredAt),
      numOrders: parsed.numOrders,
      numProducts: parsed.numProducts,
      totalDollars: money(parsed.totalDollars),
      fundraising: money(parsed.fundraising),
      rawSource: [
        `Created automatically from the Chipply close email in Missive (${MERCH_PAYOUTS_LABEL.name}).`,
        missiveWebUrl(email.conversationId),
        "",
        email.subject,
        text,
      ].join("\n").slice(0, 20000),
    },
  };
}

// ── Runner ───────────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => typeof x === "object" && x !== null) : []);
const epochDate = (v: unknown): Date | null => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : null;
};

export interface RunDeps {
  get: <T>(path: string) => Promise<T>;
  processedIds: (messageIds: string[]) => Promise<Set<string>>;
  record: (email: Pick<CloseEmail, "messageId" | "conversationId" | "subject" | "deliveredAt">, result: { outcome: ImportOutcome; salesId: string | null; detail: string | null; storeId: string | null }) => Promise<void>;
  /**
   * Inserts the store, or refreshes an untouched auto-created one from a newer
   * email, or leaves it alone. Must record the audit row in the same transaction.
   */
  applyStore: (email: Pick<CloseEmail, "messageId" | "conversationId" | "subject" | "deliveredAt">, draft: StoreDraft) => Promise<{ result: "created" | "updated_from_newer_email" | "already_in_hub"; storeId: string | null }>;
  start?: Date;
  /** Also search every conversation the Missive account can see, not only the label. */
  allMailbox?: { completedThrough: () => Promise<Date | null>; markCompleted: (at: Date) => Promise<void> };
}

export interface RunSummary {
  conversationsChecked: number;
  messagesExamined: number;
  created: Array<{ salesId: string; storeName: string; storeId: string }>;
  updated: Array<{ salesId: string; storeName: string; storeId: string }>;
  outcomes: Record<string, number>;
  allMailboxSearched?: boolean;
}

export async function runCloseEmailImport(deps: RunDeps): Promise<RunSummary> {
  const start = deps.start ?? AUTO_IMPORT_START;
  const summary: RunSummary = { conversationsChecked: 0, messagesExamined: 0, created: [], updated: [], outcomes: {} };
  const bump = (o: string) => { summary.outcomes[o] = (summary.outcomes[o] ?? 0) + 1; };

  // 1) Close-email conversations, newest activity first. Two sources (Tyler, 2026-12-15:
  //    "so that we don't miss anything that wasn't tagged"):
  //    a) the Merch Payouts label, back to the start date (small);
  //    b) every conversation the Missive account can see ("All"), back to just before the
  //       last completed all-mailbox scan (the first scan goes back to the start date).
  //    The label/subject only choose which conversations to open; the sender, the exact
  //    Sales ID and the subject of each message still decide.
  const conversations: Array<{ id: string; subject: string }> = [];
  const listInto = async (filter: string, stopAt: Date): Promise<boolean> => {
    let until: number | undefined;
    for (let page = 0; page < (filter.startsWith("all") ? MAX_ALL_PAGES : MAX_PAGES); page++) {
      const qs = `${filter}&limit=${PAGE_LIMIT}${until !== undefined ? `&until=${until}` : ""}`;
      const items = arr((await deps.get<Json>(`/v1/conversations?${qs}`)).conversations);
      if (items.length === 0) return true;
      let oldest: number | undefined;
      for (const c of items) {
        const last = Number(c.last_activity_at);
        if (Number.isFinite(last)) oldest = oldest === undefined ? last : Math.min(oldest, last);
        const subject = str(c.latest_message_subject ?? c.subject);
        const id = str(c.id);
        const tooOld = Number.isFinite(last) && last * 1000 < start.getTime();
        if (id && !tooOld && CLOSE_SUBJECT_RE.test(subject) && !conversations.some((x) => x.id === id)) conversations.push({ id, subject });
      }
      if (items.length < PAGE_LIMIT || oldest === undefined || oldest * 1000 < stopAt.getTime()) return true;
      if (until !== undefined && oldest >= until) return true; // no progress
      until = oldest;
    }
    return false; // page cap reached before stopAt
  };
  await listInto(`shared_label=${MERCH_PAYOUTS_LABEL.id}`, start);
  if (deps.allMailbox) {
    const scanStartedAt = new Date();
    const last = await deps.allMailbox.completedThrough();
    const stopAt = last ? new Date(Math.max(start.getTime(), last.getTime() - ALL_SCAN_OVERLAP_MS)) : start;
    const complete = await listInto("all=true", stopAt);
    summary.allMailboxSearched = true;
    if (complete) await deps.allMailbox.markCompleted(scanStartedAt);
  }

  // 2) Message headers for every conversation, then bodies oldest-first, so a
  //    store's newest close email is always applied last.
  const pending: Array<{ messageId: string; conversationId: string; subject: string; deliveredAt: Date; fromAddress: string }> = [];
  for (const conv of conversations) {
    summary.conversationsChecked++;
    const msgs = arr((await deps.get<Json>(`/v1/conversations/${encodeURIComponent(conv.id)}/messages?limit=10`)).messages)
      .map((m) => ({
        messageId: str(m.id),
        conversationId: conv.id,
        subject: str(m.subject) || conv.subject,
        deliveredAt: epochDate(m.delivered_at ?? m.created_at),
        fromAddress: str((m.from_field as Json | undefined)?.address),
      }))
      .filter((m): m is typeof m & { deliveredAt: Date } => !!m.messageId && !!m.deliveredAt && m.deliveredAt >= start && CLOSE_SUBJECT_RE.test(m.subject))
      .sort((a, b) => a.deliveredAt.getTime() - b.deliveredAt.getTime());
    if (msgs.length === 0) continue;
    const done = await deps.processedIds(msgs.map((m) => m.messageId));
    pending.push(...msgs.filter((m) => !done.has(m.messageId)));
  }
  pending.sort((a, b) => a.deliveredAt.getTime() - b.deliveredAt.getTime());
  {
    for (const m of pending) {
      summary.messagesExamined++;
      let html = "";
      try {
        const payload = await deps.get<Json>(`/v1/messages/${encodeURIComponent(m.messageId)}`);
        const msg = (Array.isArray(payload.messages) ? arr(payload.messages)[0] : (payload.messages as Json | undefined)) ?? {};
        html = str(msg.body);
      } catch {
        html = "";
      }
      if (!html) {
        // Not recorded: a temporary read failure is retried on the next run.
        bump("unreadable");
        continue;
      }
      const ev = evaluateCloseEmail({ ...m, html });
      if (ev.outcome !== "ready") {
        await deps.record(m, { outcome: ev.outcome, salesId: ev.salesId, detail: ev.detail, storeId: null });
        bump(ev.outcome);
        continue;
      }
      const r = await deps.applyStore(m, ev.draft);
      const entry = { salesId: ev.salesId, storeName: ev.draft.storeName, storeId: r.storeId ?? "" };
      if (r.result === "created") summary.created.push(entry);
      if (r.result === "updated_from_newer_email") summary.updated.push(entry);
      bump(r.result);
    }
  }
  return summary;
}

// ── Postgres + Missive wiring ────────────────────────────────────────

async function pgRecord(
  client: { query: typeof pool.query },
  email: Pick<CloseEmail, "messageId" | "conversationId" | "subject" | "deliveredAt">,
  r: { outcome: ImportOutcome; salesId: string | null; detail: string | null; storeId: string | null },
) {
  await client.query(
    `INSERT INTO chipply_close_email_imports (message_id, conversation_id, subject, delivered_at, sales_id, outcome, detail, store_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (message_id) DO NOTHING`,
    [email.messageId, email.conversationId, email.subject.slice(0, 500), email.deliveredAt, r.salesId, r.outcome, r.detail, r.storeId],
  );
}

export const pgRunDeps: Omit<RunDeps, "start"> = {
  get: (path) => missiveGet(path),
  async processedIds(ids) {
    if (ids.length === 0) return new Set();
    const { rows } = await pool.query<{ message_id: string }>(
      "SELECT message_id FROM chipply_close_email_imports WHERE message_id = ANY($1::text[])", [ids],
    );
    return new Set(rows.map((r) => r.message_id));
  },
  record: (email, r) => pgRecord(pool, email, r),
  allMailbox: {
    async completedThrough() {
      const { rows } = await pool.query<{ at: string | null }>("SELECT value->>'completedThrough' AS at FROM app_settings WHERE key = $1", [ALL_SCAN_SETTING_KEY]);
      const at = rows[0]?.at ? new Date(rows[0].at) : null;
      return at && !Number.isNaN(at.getTime()) ? at : null;
    },
    async markCompleted(at) {
      await pool.query(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [ALL_SCAN_SETTING_KEY, JSON.stringify({ completedThrough: at.toISOString() })]);
    },
  },
  async applyStore(email, d) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Customer: only when every linked Printavo invoice (exact Sales ID prefix) has the same customer.
      const cust = await client.query<{ customer_id: string | null }>(
        `SELECT CASE WHEN count(DISTINCT customer_id) = 1 THEN min(customer_id) END AS customer_id
           FROM pv_orders WHERE nickname ~ ('^' || $1::text || '\\s')`,
        [d.eventId],
      );
      const customerId = cust.rows[0]?.customer_id ?? null;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO chipply_stores (event_id, store_name, org_contact, store_admin, closed_at, num_orders, num_products,
                                     total_dollars, fundraising, pv_customer_id, raw_source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [d.eventId, d.storeName, d.orgContact, d.storeAdmin, d.closedAt, d.numOrders, d.numProducts,
          d.totalDollars, d.fundraising, customerId, d.rawSource],
      );
      let result: "created" | "updated_from_newer_email" | "already_in_hub" = "created";
      let storeId = ins.rows[0]?.id ?? null;
      let detail: string | null = null;
      if (!storeId) {
        const ex = await client.query<{
          id: string; archived: boolean; has_report: boolean; num_orders: number | null; fundraising: string | null;
          touched: boolean; auto_email_at: Date | null;
        }>(
          `SELECT s.id, s.archived, s.order_total IS NOT NULL AS has_report, s.num_orders, s.fundraising::text AS fundraising,
                  (a.auto_at IS NULL OR s.updated_at > a.auto_at) AS touched, a.auto_email_at
             FROM chipply_stores s
             LEFT JOIN LATERAL (
               SELECT max(i.processed_at) AS auto_at, max(i.delivered_at) AS auto_email_at
                 FROM chipply_close_email_imports i
                WHERE i.store_id = s.id AND i.outcome IN ('created','updated_from_newer_email')
             ) a ON true
            WHERE s.event_id = $1
            FOR UPDATE OF s`,
          [d.eventId],
        );
        const s = ex.rows[0];
        storeId = s?.id ?? null;
        const newer = !!s?.auto_email_at && email.deliveredAt > new Date(s.auto_email_at);
        if (s && !s.touched && !s.archived && !s.has_report && newer) {
          await client.query(
            `UPDATE chipply_stores SET store_name=$2, org_contact=$3, store_admin=$4, closed_at=$5, num_orders=$6, num_products=$7,
                    total_dollars=$8, fundraising=$9, pv_customer_id=COALESCE(pv_customer_id,$10), raw_source=$11, updated_at=now()
              WHERE id=$1`,
            [s.id, d.storeName, d.orgContact, d.storeAdmin, d.closedAt, d.numOrders, d.numProducts,
              d.totalDollars, d.fundraising, customerId, d.rawSource],
          );
          result = "updated_from_newer_email";
          detail = `Refreshed from a newer close email (was ${s.num_orders ?? "?"} orders, $${s.fundraising ?? "?"} fundraising).`;
        } else {
          result = "already_in_hub";
          const differs = s && (s.num_orders !== d.numOrders || Number(s.fundraising) !== Number(d.fundraising));
          const why = !s ? "" : s.touched ? " Staff entered or edited this store." : s.has_report ? " Its Sales Report is already imported." : s.archived ? " The store is archived." : !newer ? " This email is older than the one already used." : "";
          detail = `A store with this Sales ID is already in the Hub and was left unchanged.${why}` +
            (differs ? ` This email shows ${d.numOrders ?? "?"} orders and $${d.fundraising ?? "?"} fundraising; the Hub has ${s!.num_orders ?? "?"} and $${s!.fundraising ?? "?"}.` : "");
          // A newer email with different figures for a store staff entered or edited is kept
          // as a pending update on the store page — never applied silently.
          if (s && differs && !s.archived) {
            const latest = await client.query<{ at: Date | null }>(
              `SELECT max(delivered_at) AS at FROM chipply_close_email_imports WHERE store_id = $1`, [s.id]);
            const prevAt = latest.rows[0]?.at ?? null;
            if (!prevAt || email.deliveredAt > new Date(prevAt)) {
              await client.query(
                `INSERT INTO chipply_store_pending_updates (store_id, message_id, delivered_at, figures)
                 VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (message_id) DO NOTHING`,
                [s.id, email.messageId, email.deliveredAt, JSON.stringify({
                  storeName: d.storeName, orgContact: d.orgContact, storeAdmin: d.storeAdmin, closedAt: d.closedAt,
                  numOrders: d.numOrders, numProducts: d.numProducts, totalDollars: d.totalDollars, fundraising: d.fundraising,
                  previous: { numOrders: s.num_orders, fundraising: s.fundraising },
                })]);
              detail += " The new figures are waiting for review on the store page.";
            }
          }
        }
      }
      await pgRecord(client, email, { outcome: result, salesId: d.eventId, detail, storeId });
      await client.query("COMMIT");
      return { result, storeId };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },
};

let running: Promise<RunSummary> | null = null;
let lastRun: { at: string; trigger: string; summary?: RunSummary; error?: string } | null = null;

export function closeEmailImportConfigured(): boolean {
  return !!process.env.MISSIVE_API_TOKEN?.trim();
}

/** One run at a time; a second caller joins the run already in progress. */
export function runCloseEmailImportOnce(trigger: "schedule" | "manual"): Promise<RunSummary> {
  if (!running) {
    running = runCloseEmailImport(pgRunDeps)
      .then((summary) => { lastRun = { at: new Date().toISOString(), trigger, summary }; return summary; })
      .catch((err: unknown) => {
        lastRun = { at: new Date().toISOString(), trigger, error: err instanceof Error ? err.message.slice(0, 300) : "Run failed" };
        throw err;
      })
      .finally(() => { running = null; });
  }
  return running;
}

export function closeEmailImportStatus() {
  return { configured: closeEmailImportConfigured(), running: running !== null, lastRun, scheduled: isScheduledEnvironment() };
}

function isScheduledEnvironment(): boolean {
  return process.env.NODE_ENV === "production" || !!process.env.REPLIT_DEPLOYMENT;
}

/** Published Hub only: every 30 minutes. Development uses the manual "Check now". */
export function startCloseEmailImportScheduler(log: { error: (o: object, m: string) => void; info: (o: object, m: string) => void }): void {
  if (!isScheduledEnvironment() || !closeEmailImportConfigured()) return;
  const tick = () => {
    runCloseEmailImportOnce("schedule")
      .then((s) => { if (s.created.length > 0) log.info({ created: s.created.length }, "Chipply close-email stores created"); })
      .catch((err) => log.error({ err }, "Chipply close-email import failed"));
  };
  setTimeout(tick, 2 * 60 * 1000).unref();
  setInterval(tick, 30 * 60 * 1000).unref();
}
