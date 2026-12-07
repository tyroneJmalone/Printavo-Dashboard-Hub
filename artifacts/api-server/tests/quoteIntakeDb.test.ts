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
import { buildPrintavoQuoteMutation } from "../src/lib/quoteDrafts/service";
import type { AiQuoteDraftData } from "@workspace/db";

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
});

test("non-synthetic intake drafts are held from CONFIRM QUOTE, and only one live handoff row can ever exist (rolled back)", async () => {
  const before = await db.execute(sql`select (select count(*) from quote_intake_requests)::int as i, (select count(*) from quote_intake_printavo_handoffs)::int as h`);
  try {
    await db.transaction(async (tx) => {
      const ids: string[] = [];
      for (const ref of ["db-test-live-a", "db-test-live-b"]) {
        const [d] = (await tx.execute(sql`insert into ai_quote_drafts (prompt, draft) values ('db test', '{}'::jsonb) returning id`)).rows as Array<{ id: string }>;
        const [r] = (await tx.execute(sql`insert into quote_intake_requests (reference, source_kind, source_ref, synthetic, status, short_job_name, request, missing, draft_id, submitted_by)
          values (${`QI-${ref.slice(-1).toUpperCase()}0000A`.slice(0, 9)}, 'hub_pilot', ${ref}, false, 'handed_off', 'Soccer Palooza', '{}'::jsonb, '[]'::jsonb, ${d!.id}, 'db-test') returning id`)).rows as Array<{ id: string }>;
        ids.push(r!.id);
        assert.match((await intakeHoldForDraft(d!.id, tx as unknown as typeof db))!, /Create it only through that request's gated Printavo handoff/);
      }
      await tx.execute(sql`insert into quote_intake_printavo_handoffs (intake_id, draft_id, draft_revision, mode, status, request_digest, request_preview, actor)
        values (${ids[0]}, gen_random_uuid(), 1, 'live', 'claimed', 'x', 'x', 'db-test')`);
      await tx.execute(sql`savepoint second_live`);
      await assert.rejects(tx.execute(sql`insert into quote_intake_printavo_handoffs (intake_id, draft_id, draft_revision, mode, status, request_digest, request_preview, actor)
        values (${ids[1]}, gen_random_uuid(), 1, 'live', 'claimed', 'x', 'x', 'db-test')`),
        (e: unknown) => /quote_intake_printavo_handoffs_live_once/.test(String((e as { cause?: unknown }).cause ?? e)));
      await tx.execute(sql`rollback to savepoint second_live`);
      // Mock rows stay per intake.
      await tx.execute(sql`insert into quote_intake_printavo_handoffs (intake_id, draft_id, draft_revision, mode, status, request_digest, request_preview, actor)
        values (${ids[1]}, gen_random_uuid(), 1, 'mock', 'claimed', 'x', 'x', 'db-test')`);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  const after = await db.execute(sql`select (select count(*) from quote_intake_requests)::int as i, (select count(*) from quote_intake_printavo_handoffs)::int as h`);
  assert.deepEqual(after.rows[0], before.rows[0], "rolled back: no rows left behind");
});

test("quote builder: CONFIRM QUOTE output is unchanged; intake options only unset goods status and use the reviewed production time", () => {
  const draft = {
    selectedCustomer: { customerId: "c", companyName: "X", contactId: "k", contactName: "Y", contactEmail: null, matchType: "exact" },
    nickname: "Job", dueDate: "2026-12-11", markup: 1.75, customerNote: "", productionNote: "",
    garments: [{ id: "g1", sizes: [{ size: "L", quantity: 2 }], description: null,
      selectedProduct: { styleName: "ST350", title: "Tee", color: "Maroon" } }],
    decorations: [{ id: "d1", location: "Front", method: "Screen print", colorCount: 1, details: null }],
    pricing: [{ garmentId: "g1", unitPrice: 10, total: 20 }],
  } as unknown as AiQuoteDraftData;
  const cols = [{ decorationId: "d1", pricingMatrixColumnId: "col" }] as never;
  const normal = buildPrintavoQuoteMutation(draft, "draft-1", cols, ["p1"]);
  assert.match(normal, /productStatus: need_ordering/);
  assert.match(normal, /dueAt: "2026-12-11T17:00:00-05:00"/, "CONFIRM QUOTE keeps its existing derived production time");
  const intake = buildPrintavoQuoteMutation(draft, "draft-1", cols, ["p1"], { goodsStatus: "unset", productionDueAt: "2026-12-10T12:00:00-05:00" });
  assert.match(intake, /productStatus: null/);
  assert.doesNotMatch(intake, /need_ordering/);
  assert.match(intake, /dueAt: "2026-12-10T12:00:00-05:00"/);
  assert.equal(intake.replace("productStatus: null", "productStatus: need_ordering").replace("2026-12-10T12:00:00-05:00", "2026-12-11T17:00:00-05:00"), normal, "nothing else differs");
});

test.after(async () => { await pool.end(); });
