/**
 * Quote intake — synthetic fixtures only. No network, no database, no email,
 * no Printavo: storage is in memory and the reference data is synthetic.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createIntakeService } from "../src/lib/quoteIntake/service";
import { createSyntheticReference } from "../src/lib/quoteIntake/syntheticReference";
import { answerIntakeSchema, submitIntakeSchema, IntakeError, CLARIFICATION_RECIPIENT, type IntakeRecord } from "../src/lib/quoteIntake/types";
import { buildClarificationPreview, sanitizeSubjectPart } from "../src/lib/quoteIntake/evaluate";
import { isQuoteIntakeEnabled } from "../src/lib/quoteIntake/index";
import { QUOTE_INTAKE_TOOLS } from "../src/lib/quoteIntake/contextTools";
import { hasToolScope } from "../src/lib/contextCore/scope";
import {
  DEMO_EMAIL_ANSWER_1, DEMO_EMAIL_ANSWER_2, DEMO_EMAIL_ANSWER_WRONG_THREAD, DEMO_EMAIL_REORDER,
  DEMO_VOICE_JERSEY, DEMO_VOICE_NEW, DEMO_VOICE_NEW_ANSWER, DEMO_VOICE_NEW_ANSWER_2, runSyntheticDemo,
} from "../src/lib/quoteIntake/syntheticDemo";
import { memoryIntakeStore } from "./quoteIntakeMemoryStore";

const ACTOR = "ai:test-assistant";
let refSeq = 0;
function setup() {
  const mem = memoryIntakeStore();
  const service = createIntakeService({
    store: mem.store,
    reference: createSyntheticReference(),
    now: () => new Date("2026-12-07T15:00:00Z"),
    newReference: () => `QI-${(0xa00000 + ++refSeq).toString(16).toUpperCase()}`,
  });
  return { mem, service };
}
const codes = (r: IntakeRecord) => r.missing.map((m) => m.code);

test("spoken request with a missing size breakdown stays one open request with an email preview to Tyler only", async () => {
  const { mem, service } = setup();
  const first = await service.submit(submitIntakeSchema.parse(DEMO_VOICE_NEW), ACTOR);
  assert.equal(first.outcome, "created");
  assert.equal(first.intake.status, "needs_info");
  assert.deepEqual(codes(first.intake), ["size_breakdown"]);
  assert.equal(first.intake.draftId, null);
  const preview = first.intake.clarificationPreview!;
  assert.equal(preview.delivery, "preview_only");
  assert.equal(preview.to, "tyler@mintprintworks.com");
  assert.equal(preview.subject, "New quote request | Harbor Light Running Co Bella+Canvas 3001 tee");
  assert.match(preview.body, /40 pieces — what is the size breakdown\?/);
  assert.match(preview.body, new RegExp(first.intake.reference));
  assert.match(preview.body, /never approve a reorder, create a Printavo quote, or contact the customer/);

  const again = await service.submit(submitIntakeSchema.parse(DEMO_VOICE_NEW), ACTOR);
  assert.equal(again.outcome, "duplicate");
  assert.equal(again.intake.id, first.intake.id);
  assert.equal(mem.intakes().size, 1);
  assert.equal(mem.drafts().size, 0);
});

test("an answer completes the same request into exactly one AI Quote Draft; replays and later answers never duplicate", async () => {
  const { mem, service } = setup();
  const { intake } = await service.submit(DEMO_VOICE_NEW, ACTOR);
  const answered = await service.answer(answerIntakeSchema.parse(DEMO_VOICE_NEW_ANSWER(intake.reference)), ACTOR);
  assert.equal(answered.outcome, "answer_applied");
  assert.equal(answered.draftAction, "created");
  assert.equal(answered.intake.status, "handed_off");
  assert.equal(answered.intake.clarificationPreview, null);
  assert.equal(answered.intake.threadRef, "syn-missive-conv-harbor-clarify");
  assert.equal(mem.drafts().size, 1);
  const draft = mem.drafts().get(answered.intake.draftId!)!;
  assert.equal(draft.status, "draft");
  assert.equal(draft.draft.selectedCustomer, null, "customer is never pre-selected; a human verifies it");
  assert.deepEqual(draft.draft.pricing, []);
  assert.ok(draft.draft.warnings.includes("Select a verified Printavo customer."), "existing review warnings keep CONFIRM QUOTE blocked");
  assert.equal(draft.draft.garments[0]!.sizes.reduce((n, s) => n + s.quantity, 0), 40);
  assert.match(draft.draft.productionNote, /SYNTHETIC TEST DATA — do not confirm/);
  assert.equal(draft.draft.nickname, intake.shortJobName);

  const replay = await service.answer(DEMO_VOICE_NEW_ANSWER(intake.reference), ACTOR);
  assert.equal(replay.outcome, "answer_duplicate");
  assert.equal(mem.drafts().get(answered.intake.draftId!)!.revision, 1);

  const second = await service.answer(DEMO_VOICE_NEW_ANSWER_2(intake.reference), ACTOR);
  assert.equal(second.draftAction, "updated");
  assert.equal(second.intake.draftId, answered.intake.draftId, "same draft");
  assert.equal(mem.drafts().size, 1);
  const updated = mem.drafts().get(second.intake.draftId!)!;
  assert.equal(updated.revision, 2);
  assert.equal(updated.draft.dueDate, "2027-01-08");
  assert.equal(updated.draft.garments[0]!.id, draft.draft.garments[0]!.id, "line ids are stable across updates");
  const notices = mem.events().get(intake.id)!.filter((e) => e.kind === "reference_only_notice");
  assert.equal(notices.length, 1, "permission-like reply text is recorded as reference only");
  assert.deepEqual((notices[0]!.detail as { phrases: string[] }).phrases.sort(), ["approved", "go ahead", "send it"].sort());
  assert.equal(updated.status, "draft", "nothing was confirmed or created because of the reply");
});

test("concurrent duplicate submissions and answers are applied once", async () => {
  const { mem, service } = setup();
  const [a, b] = await Promise.all([service.submit(DEMO_VOICE_NEW, ACTOR), service.submit(DEMO_VOICE_NEW, ACTOR)]);
  assert.deepEqual([a.outcome, b.outcome].sort(), ["created", "duplicate"]);
  const ref = a.intake.reference;
  const [x, y] = await Promise.all([service.answer(DEMO_VOICE_NEW_ANSWER(ref), ACTOR), service.answer(DEMO_VOICE_NEW_ANSWER(ref), ACTOR)]);
  assert.deepEqual([x.outcome, y.outcome].sort(), ["answer_applied", "answer_duplicate"]);
  assert.equal(mem.intakes().size, 1);
  assert.equal(mem.drafts().size, 1);
});

test("a later answer never overwrites a draft a human already edited", async () => {
  const { mem, service } = setup();
  const { intake } = await service.submit(DEMO_VOICE_NEW, ACTOR);
  const done = await service.answer(DEMO_VOICE_NEW_ANSWER(intake.reference), ACTOR);
  const draft = mem.drafts().get(done.intake.draftId!)!;
  draft.revision = 2; draft.draft.customerNote = "Edited by a human in the Hub";
  const late = await service.answer(DEMO_VOICE_NEW_ANSWER_2(intake.reference), ACTOR);
  assert.equal(late.outcome, "answer_not_merged");
  assert.equal(late.draftAction, "not_merged_human_edited");
  assert.equal(mem.drafts().get(done.intake.draftId!)!.draft.customerNote, "Edited by a human in the Hub");
  assert.equal(mem.drafts().get(done.intake.draftId!)!.draft.dueDate, "2026-12-30");
  assert.equal(late.intake.request.dueDate, "2027-01-08", "the answer is kept on the intake for manual merge");

  mem.drafts().get(done.intake.draftId!)!.status = "created";
  const locked = await service.answer({ ...DEMO_VOICE_NEW_ANSWER_2(intake.reference), answerRef: "syn-voice-harbor-0001-a3" }, ACTOR);
  assert.equal(locked.draftAction, "not_merged_locked");
});

test("flagged-email reorder: ambiguous ISC futsal prior job is listed, permission-like text is reference only", async () => {
  const { mem, service } = setup();
  const r = await service.submit(submitIntakeSchema.parse(DEMO_EMAIL_REORDER), ACTOR);
  assert.equal(r.intake.sourceKind, "missive_flag");
  assert.equal(r.intake.sourceRef, "syn-missive-conv-isc-0001");
  assert.equal(r.intake.threadRef, "syn-missive-conv-isc-0001");
  assert.deepEqual(codes(r.intake), ["prior_job_ambiguous"]);
  assert.match(r.intake.missing[0]!.message, /SYN-9101 \(ISC Futsal training shirt\) or SYN-9102 \(ISC Futsal game jersey\)/);
  assert.deepEqual(r.intake.reorder!.candidates.map((c) => c.jobId), ["SYN-9101", "SYN-9102"]);
  assert.equal(r.intake.approval, null);
  assert.equal(r.intake.clarificationPreview!.subject, "New quote request | ISC futsal shirts reorder");
  assert.match(r.intake.clarificationPreview!.thread, /syn-missive-conv-isc-0001/);
  const notice = mem.events().get(r.intake.id)!.find((e) => e.kind === "reference_only_notice");
  assert.ok(notice, "‘go ahead / approved / send the quote’ in the email did not act");
  assert.equal(mem.drafts().size, 0);

  const dup = await service.submit(DEMO_EMAIL_REORDER, ACTOR);
  assert.equal(dup.outcome, "duplicate");
  assert.equal(mem.intakes().size, 1);
});

test("reorder answer identifies what changes, then waits for a Hub approval bound to the exact customer, job and changes", async () => {
  const { mem, service } = setup();
  const { intake } = await service.submit(DEMO_EMAIL_REORDER, ACTOR);
  const a1 = await service.answer(DEMO_EMAIL_ANSWER_1(intake.reference), ACTOR);
  assert.equal(a1.intake.status, "awaiting_approval");
  assert.deepEqual(codes(a1.intake), ["approval"]);
  assert.equal(a1.intake.reorder!.selected!.jobId, "SYN-9101");
  assert.deepEqual(a1.intake.reorder!.changes, ["Color: True Navy → True Royal", "Size M: 10 → 16", "Total quantity: 28 → 34"]);
  assert.equal(a1.intake.missing[0]!.answerableByEmail, false);
  assert.match(a1.intake.clarificationPreview!.body, /Needs action in the Hub \(a reply cannot do this\)/);
  assert.equal(mem.drafts().size, 0, "no draft before the Hub approval");

  await assert.rejects(service.answer(DEMO_EMAIL_ANSWER_WRONG_THREAD(intake.reference), ACTOR), (e: unknown) => e instanceof IntakeError && e.code === "conflict");
  assert.equal((await service.get(intake.id))!.record.request.dueDate, null, "the unrelated-thread reply changed nothing");

  const cur = (await service.get(intake.id))!.record;
  await assert.rejects(
    service.approveReorder(intake.id, { revision: cur.revision, customerId: "syn-cust-isc-futsal", priorJobId: "SYN-9102", fingerprint: cur.reorder!.fingerprint! }, "tyler@mintprintworks.com"),
    (e: unknown) => e instanceof IntakeError && e.code === "conflict",
  );
  const approved = await service.approveReorder(intake.id, { revision: cur.revision, customerId: "syn-cust-isc-futsal", priorJobId: "SYN-9101", fingerprint: cur.reorder!.fingerprint! }, "tyler@mintprintworks.com");
  assert.equal(approved.intake.status, "handed_off");
  assert.equal(approved.draftAction, "created");
  const draftId = approved.intake.draftId!;
  assert.match(mem.drafts().get(draftId)!.draft.productionNote, /Reorder of SYN-9101 \(ISC Futsal training shirt\)\.\nChange: Color: True Navy → True Royal/);
  assert.equal(mem.drafts().get(draftId)!.draft.garments[0]!.color, "True Royal");
  assert.equal(mem.drafts().get(draftId)!.draft.decorations[0]!.location, "Front", "unchanged decoration inherited from the prior job");

  // A further reply changes the reorder, which voids the approval: the draft is NOT touched until re-approved.
  const a2 = await service.answer(DEMO_EMAIL_ANSWER_2(intake.reference), ACTOR);
  assert.equal(a2.intake.status, "awaiting_approval");
  assert.equal(a2.intake.approval, null);
  assert.ok(a2.intake.reorder!.changes.includes("Added size XS: 4"));
  assert.equal(a2.draftAction, "none");
  assert.equal(mem.drafts().get(draftId)!.revision, 1);
  assert.equal((await service.answer(DEMO_EMAIL_ANSWER_2(intake.reference), ACTOR)).outcome, "answer_duplicate");

  const again = await service.approveReorder(intake.id, { revision: a2.intake.revision, customerId: "syn-cust-isc-futsal", priorJobId: "SYN-9101", fingerprint: a2.intake.reorder!.fingerprint! }, "tyler@mintprintworks.com");
  assert.equal(again.draftAction, "updated");
  assert.equal(again.intake.draftId, draftId);
  assert.equal(mem.drafts().size, 1);
  assert.equal(mem.drafts().get(draftId)!.draft.dueDate, "2027-01-15");
  assert.equal(mem.drafts().get(draftId)!.draft.garments[0]!.sizes.reduce((n, s) => n + s.quantity, 0), 38);
});

test("game jersey reorder resolves to SYN-9102 and records 'no changes' explicitly", async () => {
  const { service } = setup();
  const r = await service.submit(DEMO_VOICE_JERSEY, ACTOR);
  assert.equal(r.intake.reorder!.selected!.jobId, "SYN-9102");
  assert.deepEqual(r.intake.reorder!.changes, ["No changes — identical to SYN-9102"]);
  assert.equal(r.intake.status, "awaiting_approval");
});

test("reorder without stated changes or 'identical' asks what is changing", async () => {
  const { service } = setup();
  const r = await service.submit({ ...DEMO_VOICE_JERSEY, source: { kind: "voice", requestRef: "syn-voice-isc-jersey-0002" }, reorder: { isReorder: true, priorJobRef: "game jerseys" } }, ACTOR);
  assert.deepEqual(codes(r.intake), ["changes"]);
});

test("each missing field is named exactly", async () => {
  const { service } = setup();
  const empty = await service.submit({ synthetic: true, source: { kind: "voice", requestRef: "syn-voice-empty-0001" } }, ACTOR);
  assert.deepEqual(codes(empty.intake), ["customer", "contact", "garment", "decoration"]);
  const qty = await service.submit({
    synthetic: true, source: { kind: "voice", requestRef: "syn-voice-qty-0001" },
    customer: { name: "Harbor Light Running Co" }, contact: { email: "riley@harborlight.invalid" },
    garments: [{ style: "BC3001", color: "White" }], decorations: [{ location: "Front" }],
  }, ACTOR);
  assert.deepEqual(codes(qty.intake), ["quantity", "decoration"]);
  assert.match(qty.intake.missing[1]!.message, /Decoration 1: what method\?/);
  const mismatch = await service.submit({
    synthetic: true, source: { kind: "voice", requestRef: "syn-voice-mismatch-01" },
    customer: { name: "Harbor Light Running Co" }, contact: { name: "Riley" },
    garments: [{ style: "BC3001", totalQuantity: 30, sizes: [{ size: "M", quantity: 12 }] }], decorations: [{ location: "Front", method: "Embroidery" }],
  }, ACTOR);
  assert.match(mismatch.intake.missing[0]!.message, /sizes add up to 12 but the total given was 30/);
  const ambiguous = await service.submit({
    synthetic: true, source: { kind: "voice", requestRef: "syn-voice-ambig-0001" },
    customer: { name: "ISC" }, contact: { name: "Jordan" }, reorder: { isReorder: true, priorJobRef: "SYN-9101", sameAsBefore: true },
  }, ACTOR);
  assert.equal(codes(ambiguous.intake)[0], "customer_ambiguous");
  assert.match(ambiguous.intake.missing[0]!.message, /ISC Futsal Club \(Synthetic\); ISC Academy Boosters \(Synthetic\)/);
  assert.equal(ambiguous.intake.reorder!.selected, null, "no prior job is chosen without an exact customer");
});

test("input boundaries: synthetic only, Tyler's own flag only, one-line subject", () => {
  assert.equal(submitIntakeSchema.safeParse({ ...DEMO_VOICE_NEW, synthetic: false }).success, false);
  assert.equal(submitIntakeSchema.safeParse({ ...DEMO_EMAIL_REORDER, source: { ...DEMO_EMAIL_REORDER.source, flaggedBy: "someone@mintprintworks.com" } }).success, false);
  assert.equal(answerIntakeSchema.safeParse({ ...DEMO_VOICE_NEW_ANSWER("QI-A00001"), intakeReference: "QI-123" }).success, false);
  assert.equal(sanitizeSubjectPart("Bad | name\r\nBcc: x@y.z"), "Bad name Bcc: x@y.z");
  const preview = buildClarificationPreview({ reference: "QI-A00001", shortJobName: "x\nBcc: evil", sourceKind: "voice", threadRef: null, request: {} as never, missing: [{ code: "contact", message: "Who?", answerableByEmail: true }] }, new Date());
  assert.equal(preview!.to, CLARIFICATION_RECIPIENT);
  assert.equal(preview!.subject.includes("\n"), false);
});

test("assistant tools need an explicit token scope and a token-authenticated caller", async () => {
  for (const tool of QUOTE_INTAKE_TOOLS) {
    assert.equal(tool.requiresExplicitScope, true);
    assert.deepEqual(tool.allowedTiers, ["internal"]);
    assert.equal(hasToolScope({ scopes: ["*"] }, tool), false, "wildcard tokens do not get intake tools");
    assert.equal(hasToolScope({ scopes: [tool.name] }, tool), true);
  }
  assert.equal(hasToolScope({ scopes: ["*"] }, { name: "lookup_customer" }), true, "existing tools unchanged");
  const result = await QUOTE_INTAKE_TOOLS[0]!.handler(DEMO_VOICE_NEW as never, { consumerId: null, name: "hub-internal", tier: "internal", scopes: ["*"], rateLimitPerMin: 10 });
  assert.deepEqual(result, { outcome: "rejected", code: "invalid", message: "Quote intake accepts calls only from a token-authenticated assistant." });
});

test("development-only switch", () => {
  assert.equal(isQuoteIntakeEnabled({ NODE_ENV: "development" }), true);
  assert.equal(isQuoteIntakeEnabled({ NODE_ENV: "development", REPLIT_DEPLOYMENT: "1" }), false);
  assert.equal(isQuoteIntakeEnabled({ NODE_ENV: "production" }), false);
});

test("scripted synthetic demo end to end; re-running changes nothing", async () => {
  const { mem, service } = setup();
  const steps = await runSyntheticDemo(service, "synthetic-demo:test");
  assert.deepEqual(steps.map((s) => s.outcome), [
    "created", "duplicate", "answer_applied", "answer_duplicate", "answer_applied",
    "created", "duplicate", "answer_applied", "rejected", "created",
  ]);
  assert.equal(mem.intakes().size, 3);
  assert.equal(mem.drafts().size, 1);
  const rerun = await runSyntheticDemo(service, "synthetic-demo:test");
  assert.deepEqual(rerun.map((s) => s.outcome), [
    "duplicate", "duplicate", "answer_duplicate", "answer_duplicate", "answer_duplicate",
    "duplicate", "duplicate", "answer_duplicate", "rejected", "duplicate",
  ]);
  assert.equal(mem.intakes().size, 3);
  assert.equal(mem.drafts().size, 1);
});
