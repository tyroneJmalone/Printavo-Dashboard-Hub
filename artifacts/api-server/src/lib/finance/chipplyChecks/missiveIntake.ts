import { pool, type StaffUser } from "@workspace/db";
import { authorizedMailboxIds } from "../../emailAccess/authorization";
import { parseChipplyEmail } from "../../chipply/parseEmail";

/**
 * Finance → Chipply Checks: READ-ONLY intake of Chipply "Web Store Closed"
 * emails from the Hub's existing Missive mirror (correspondence tables, filled
 * by the existing Missive sync). No Missive API call is made here and nothing
 * is written anywhere.
 *
 * Intake is a discovery + source-link channel only. The closing email's
 * fundraising figure is shown as "reported in close email" and is NEVER a
 * payout amount: staging still requires a verified finalized report/notes.
 *
 * Store link: close emails carry no Chipply event id and no Hub store id, so
 * no stable key exists to link a message to Sales → Chipply Stores. We do not
 * infer a match from the store name.
 */
export interface IntakeRow {
  message_id: string;
  thread_id: string;
  subject: string;
  body_text: string;
  delivered_at: Date | string;
  web_url: string | null;
}

export interface CloseEmailIntake {
  messageId: string;
  threadId: string;
  subject: string;
  deliveredAt: string;
  storeNameInEmail: string | null;
  closedAtInEmail: string | null;
  /** Reported in the close email — NOT a finalized payout. */
  fundraisingReportedInEmail: string | null;
  missiveUrl: string | null;
  payoutStatus: "not_finalized_email_only";
  hubStoreLink: { status: "no_stable_key"; reason: string };
}

const SAFE_MISSIVE = /^https:\/\/mail\.missiveapp\.com\//;
const NO_KEY_REASON = "Close emails carry no Chipply event ID or Hub store ID; linking by store name is not allowed (phase two).";

export function toIntake(row: IntakeRow): CloseEmailIntake {
  const parsed = parseChipplyEmail(`${row.subject}\n${row.body_text}`);
  return {
    messageId: row.message_id,
    threadId: row.thread_id,
    subject: row.subject,
    deliveredAt: new Date(row.delivered_at).toISOString(),
    storeNameInEmail: parsed.storeName,
    closedAtInEmail: parsed.closedAt,
    fundraisingReportedInEmail: parsed.fundraising === null ? null : parsed.fundraising.toFixed(2),
    missiveUrl: row.web_url && SAFE_MISSIVE.test(row.web_url) ? row.web_url : null,
    payoutStatus: "not_finalized_email_only",
    hubStoreLink: { status: "no_stable_key", reason: NO_KEY_REASON },
  };
}

/** Newest Chipply close emails in mailboxes this staff member may read. */
export async function listChipplyCloseEmails(staff: StaffUser, limit = 50): Promise<CloseEmailIntake[]> {
  const mailboxes = await authorizedMailboxIds(staff);
  if (mailboxes.length === 0) return [];
  const { rows } = await pool.query<IntakeRow>(
    `SELECT m.id AS message_id, m.thread_id, m.subject, m.body_text, m.delivered_at, t.web_url
       FROM correspondence_messages m
       JOIN correspondence_threads t ON t.id = m.thread_id
      WHERE m.mailbox_id = ANY($1::uuid[])
        AND m.subject ILIKE '%web store closed%'
      ORDER BY m.delivered_at DESC
      LIMIT $2`,
    [mailboxes, Math.min(Math.max(limit, 1), 200)],
  );
  return rows.map(toIntake);
}

/** Exact-ID lookup into Sales → Chipply Stores (never by name). */
export async function hubStoresById(ids: string[]): Promise<Array<{ id: string; storeName: string }>> {
  const valid = ids.filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
  if (valid.length === 0) return [];
  const { rows } = await pool.query<{ id: string; store_name: string }>(
    "SELECT id, store_name FROM chipply_stores WHERE id = ANY($1::uuid[])", [valid],
  );
  return rows.map(r => ({ id: r.id, storeName: r.store_name }));
}
