/**
 * Postgres check for quote intake: the real store, unique indexes and
 * advisory locks, with synthetic data only. Everything runs inside one
 * transaction that is always rolled back, so nothing is left in the database.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { db, pool } from "@workspace/db";
import { createPgIntakeStore, intakeHoldForDraft } from "../src/lib/quoteIntake/pgStore";
import { createIntakeService } from "../src/lib/quoteIntake/service";
import { createSyntheticReference } from "../src/lib/quoteIntake/syntheticReference";
import { runSyntheticDemo } from "../src/lib/quoteIntake/syntheticDemo";
import { sql } from "drizzle-orm";

class Rollback extends Error {}

test("synthetic demo against Postgres: one intake per source, one draft, replays ignored, CONFIRM held (rolled back)", async () => {
  const before = await db.execute(sql`select (select count(*) from quote_intake_requests)::int as i, (select count(*) from ai_quote_drafts)::int as d`);
  try {
    await db.transaction(async (outer) => {
      const store = createPgIntakeStore(outer as unknown as typeof db);
      const service = createIntakeService({ store, reference: createSyntheticReference() });
      const steps = await runSyntheticDemo(service, "synthetic-demo:db-test");
      assert.deepEqual(steps.map((s) => s.outcome), [
        "created", "duplicate", "answer_applied", "answer_duplicate", "answer_applied",
        "ignored",
        "ignored", "ignored", "created",
        "ignored", "ignored", "duplicate", "answer_applied",
        "rejected",
        "created",
        "duplicate", "answer_applied",
        "created",
      ]);
      const rerun = await runSyntheticDemo(service, "synthetic-demo:db-test");
      assert.ok(rerun.every((s) => s.outcome !== "created" && s.outcome !== "answer_applied"));
      const counts = await outer.execute(sql`select
        (select count(*) from quote_intake_requests where synthetic)::int as intakes,
        (select count(*) from quote_intake_requests where draft_id is not null)::int as with_draft,
        (select count(*) from quote_intake_events where kind = 'duplicate_ignored')::int as dups,
        (select count(*) from quote_intake_events where kind = 'reference_only_notice')::int as notices,
        (select count(*) from quote_intake_requests where source_kind = 'missive_comment' and thread_ref = source_ref)::int as missive,
        (select count(*) from quote_intake_events where detail->'verification'->>'method' = 'synthetic_connector')::int as verified`);
      const c = counts.rows[0] as { intakes: number; with_draft: number; dups: number; notices: number; missive: number; verified: number };
      assert.equal(c.intakes - (before.rows[0] as { i: number }).i >= 4, true);
      assert.equal(c.with_draft >= 2, true);
      assert.ok(c.missive >= 2, "Missive intakes are bound to their own conversation");
      assert.ok(c.verified >= 4, "two requests + two answers carry their verification");
      assert.equal(c.dups, 0, "exact replays add no events");
      assert.ok(c.notices >= 2);
      const draftId = steps.find((s) => s.draftId)!.draftId!;
      const draft = await outer.execute(sql`select status, revision, draft->>'nickname' as nickname, draft->'selectedCustomer' as sel from ai_quote_drafts where id = ${draftId}`);
      const row = draft.rows[0] as { status: string; revision: number; sel: unknown };
      assert.equal(row.status, "draft");
      assert.equal(row.revision, 2, "the second answer updated the same draft");
      assert.equal(row.sel, null);
      assert.match((await intakeHoldForDraft(draftId, outer as unknown as typeof db))!, /synthetic quote intake .* can never be created in Printavo/);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  const after = await db.execute(sql`select (select count(*) from quote_intake_requests)::int as i, (select count(*) from ai_quote_drafts)::int as d`);
  assert.deepEqual(after.rows[0], before.rows[0], "rolled back: no rows left behind");
  await pool.end();
});
