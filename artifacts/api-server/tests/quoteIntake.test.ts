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
  DEMO_VOICE_JERSEY, DEMO_VOICE_NEW, DEMO_VOICE_NEW_ANSWER, DEMO_VOICE_NEW_ANSWER_2, runSyntheticDemo,
  SYN_OWNER, SYN_TEAMMATE_ID, SYN_CONV_ISC, SYN_CONV_HARBOR, SYN_CONV_LABEL_ONLY, SYN_CONV_OTHER,
  iscOpening, iscAnswer1, mismatchedThreadAnswer, harborOpening, harborSizes, labelOnly, synComment,
} from "../src/lib/quoteIntake/syntheticDemo";
import { processConversation, type ConnectorComment } from "../src/lib/quoteIntake/missiveComments";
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
const NOW = new Date("2026-12-07T15:00:00Z");
type Svc = ReturnType<typeof setup>["service"];
const check = (service: Svc, conversationId: string, comments: ConnectorComment[], now = NOW) =>
  processConversation({ service, conversationId, comments, owner: SYN_OWNER, verificationMethod: "synthetic_connector", actor: ACTOR, now });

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

test("Missive: only the owner's explicit request comment creates an intake; teammate, quoted text and permission-like text do not act", async () => {
  const { mem, service } = setup();
  const res = await check(service, SYN_CONV_ISC, iscOpening(NOW));
  assert.deepEqual(res.results.map((r) => r.decision), ["ignored", "ignored", "request"]);
  assert.match(res.results[0]!.reason!, /Not written by the verified account owner/, "display name 'Tyler' on a teammate's comment does not count");
  assert.match(res.results[1]!.reason!, /without an explicit request/, "quoted customer text is never an instruction");
  assert.equal(JSON.stringify(res).includes("500 hoodies"), false, "ignored comment text is not echoed back");
  const r = res.results[2]!;
  assert.equal(r.outcome, "created");
  const intake = (await service.get(r.intakeId!))!.record;
  assert.equal(intake.sourceKind, "missive_comment");
  assert.equal(intake.sourceRef, SYN_CONV_ISC);
  assert.equal(intake.threadRef, SYN_CONV_ISC);
  assert.deepEqual(codes(intake), ["prior_job_ambiguous"]);
  assert.equal(intake.request.contact.email, "jordan.example@isc-futsal.invalid");
  assert.equal(intake.clarificationPreview!.subject, "New quote request | ISC futsal shirts reorder");
  assert.equal(intake.clarificationPreview!.delivery, "preview_only");
  assert.match(intake.clarificationPreview!.body, /internal comment in the same Missive conversation/);
  const events = mem.events().get(intake.id)!;
  assert.equal((events[0]!.detail as { verification: { method: string; commentId: string } }).verification.method, "synthetic_connector");
  assert.ok(events.some((e) => e.kind === "reference_only_notice"), "'approved / go ahead / send the quote' only noted");
  assert.equal(mem.drafts().size, 0);
});

test("Missive: replaying the same conversation, and concurrent checks, never duplicate", async () => {
  const { mem, service } = setup();
  const [a, b] = await Promise.all([check(service, SYN_CONV_ISC, iscOpening(NOW)), check(service, SYN_CONV_ISC, iscOpening(NOW))]);
  assert.deepEqual([a.results[2]!.outcome, b.results[2]!.outcome].sort(), ["created", "duplicate"]);
  const replay = await check(service, SYN_CONV_ISC, iscOpening(NOW));
  assert.equal(replay.results[2]!.outcome, "duplicate");
  const id = a.results[2]!.intakeId!;
  assert.equal(mem.intakes().size, 1);
  assert.equal(mem.events().get(id)!.filter((e) => e.kind === "duplicate_ignored").length, 0, "same comment replays add no events");
  // A second explicit request in the same conversation points back to the open request instead of creating another.
  const second = synComment(SYN_CONV_ISC, "syn-cmt-isc-0009", SYN_OWNER.userId, new Date(NOW.getTime() - 60_000), "Tyrone, make a quote\nQty: 12");
  const again = await check(service, SYN_CONV_ISC, [...iscOpening(NOW), second]);
  assert.equal(again.results[3]!.outcome, "duplicate");
  assert.match(again.results[3]!.message!, /already has QI-/);
  assert.equal(mem.intakes().size, 1);
});

test("Missive: later same-thread size breakdown completes the request into exactly one draft; replays are ignored", async () => {
  const { mem, service } = setup();
  const first = await check(service, SYN_CONV_HARBOR, harborOpening(NOW));
  const ref = first.results[0]!.intakeReference!;
  const intake0 = (await service.get(first.results[0]!.intakeId!))!.record;
  assert.deepEqual(codes(intake0), ["size_breakdown"]);
  assert.equal(intake0.request.garments[0]!.totalQuantity, 40);
  assert.deepEqual(intake0.request.decorations[0], { location: "Front", method: "Screen print", colorCount: 2, details: null });
  assert.equal(intake0.request.dueDate, "2026-12-30");
  const second = await check(service, SYN_CONV_HARBOR, [...harborOpening(NOW), harborSizes(NOW, ref)]);
  assert.deepEqual(second.results.map((r) => r.outcome), ["duplicate", "answer_applied"]);
  assert.equal(second.results[1]!.draftAction, "created");
  assert.equal(mem.drafts().size, 1);
  const draft = [...mem.drafts().values()][0]!;
  assert.equal(draft.draft.garments[0]!.sizes.reduce((n, s) => n + s.quantity, 0), 40);
  assert.equal(draft.draft.selectedCustomer, null);
  const replay = await check(service, SYN_CONV_HARBOR, [...harborOpening(NOW), harborSizes(NOW, ref)]);
  assert.deepEqual(replay.results.map((r) => r.outcome), ["duplicate", "answer_duplicate"]);
  assert.equal(draft.revision, 1);
});

test("Missive: a label alone, a third-party comment, an old comment or a stray mention never triggers", async () => {
  const { mem, service } = setup();
  const label = await check(service, SYN_CONV_LABEL_ONLY, labelOnly(NOW));
  assert.equal(label.results[0]!.decision, "ignored");
  const day = 86_400_000;
  const comments = [
    synComment(SYN_CONV_LABEL_ONLY, "syn-cmt-old-0001", SYN_OWNER.userId, new Date(NOW.getTime() - 8 * day), "Tyrone, create a quote\nQty: 10"),
    synComment(SYN_CONV_LABEL_ONLY, "syn-cmt-old-0002", SYN_OWNER.userId, new Date("2026-12-01T12:00:00Z"), "Tyrone, create a quote\nQty: 10"),
    synComment(SYN_CONV_LABEL_ONLY, "syn-cmt-mention-01", SYN_OWNER.userId, NOW, "Did Tyrone create a quote for this yet?"),
    synComment(SYN_CONV_LABEL_ONLY, "syn-cmt-noauth-001", null, NOW, "Tyrone, create a quote"),
    synComment(SYN_CONV_LABEL_ONLY, "syn-cmt-teammate-1", SYN_TEAMMATE_ID, NOW, "Tyrone, create a quote", "Tyler"),
    synComment(SYN_CONV_OTHER, "syn-cmt-wrongconv-1", SYN_OWNER.userId, NOW, "Tyrone, create a quote"),
  ];
  const res = await check(service, SYN_CONV_LABEL_ONLY, comments);
  assert.ok(res.results.every((r) => r.decision === "ignored"));
  assert.equal(res.results.filter((r) => /Older than/.test(r.reason!)).length, 2);
  assert.equal(res.results.filter((r) => /Not written by the verified/.test(r.reason!)).length, 2);
  assert.equal(res.results.filter((r) => /does not belong to the selected/.test(r.reason!)).length, 1);
  assert.equal(mem.intakes().size, 0);
});

test("Missive: answers must come from the same conversation, carry exactly one reference, and need verification", async () => {
  const { mem, service } = setup();
  const res = await check(service, SYN_CONV_ISC, iscOpening(NOW));
  const ref = res.results[2]!.intakeReference!;
  const mismatch = await check(service, SYN_CONV_OTHER, [mismatchedThreadAnswer(NOW, ref)]);
  assert.equal(mismatch.results[0]!.outcome, "rejected");
  assert.match(mismatch.results[0]!.message!, /different conversation/);
  const ambiguous = await check(service, SYN_CONV_ISC, [synComment(SYN_CONV_ISC, "syn-cmt-isc-amb-01", SYN_OWNER.userId, NOW, `${ref} and QI-ABCDEF\nDue: 2027-02-01`)]);
  assert.match(ambiguous.results[0]!.reason!, /more than one intake reference/);
  const noRef = await check(service, SYN_CONV_ISC, [synComment(SYN_CONV_ISC, "syn-cmt-isc-noref-1", SYN_OWNER.userId, NOW, "Due: 2027-02-01")]);
  assert.equal(noRef.results[0]!.decision, "ignored");
  const teammate = await check(service, SYN_CONV_ISC, [synComment(SYN_CONV_ISC, "syn-cmt-isc-tm-0001", SYN_TEAMMATE_ID, NOW, `${ref}\nDue: 2027-02-01`)]);
  assert.equal(teammate.results[0]!.decision, "ignored");
  // Directly calling the core without verification is refused.
  await assert.rejects(service.answer({ synthetic: true, intakeReference: ref, answerRef: "syn-cmt-unverified", threadRef: SYN_CONV_ISC, dueDate: "2027-02-01" }, ACTOR),
    (e: unknown) => e instanceof IntakeError && e.code === "invalid");
  await assert.rejects(service.submit({ synthetic: true, source: { kind: "missive_comment", conversationId: SYN_CONV_OTHER, commentId: "syn-cmt-unverified" } }, ACTOR),
    (e: unknown) => e instanceof IntakeError && e.code === "invalid");
  const intake = (await service.get(res.results[2]!.intakeId!))!.record;
  assert.equal(intake.request.dueDate, null, "nothing above changed the request");
  assert.equal(mem.intakes().size, 1);
});

test("Missive reorder: owner answer picks the prior job and changes, then waits for an exact Hub approval", async () => {
  const { mem, service } = setup();
  const res = await check(service, SYN_CONV_ISC, iscOpening(NOW));
  const ref = res.results[2]!.intakeReference!;
  const id = res.results[2]!.intakeId!;
  const a1 = await check(service, SYN_CONV_ISC, [...iscOpening(NOW), iscAnswer1(NOW, ref)]);
  assert.equal(a1.results[3]!.outcome, "answer_applied");
  const cur = (await service.get(id))!.record;
  assert.equal(cur.status, "awaiting_approval");
  assert.deepEqual(codes(cur), ["approval"]);
  assert.equal(cur.reorder!.selected!.jobId, "SYN-9101");
  assert.deepEqual(cur.reorder!.changes, ["Color: True Navy → True Royal", "Size M: 10 → 16", "Total quantity: 28 → 34"]);
  assert.equal(mem.drafts().size, 0, "no draft before the Hub approval");
  await assert.rejects(
    service.approveReorder(id, { revision: cur.revision, customerId: "syn-cust-isc-futsal", priorJobId: "SYN-9102", fingerprint: cur.reorder!.fingerprint! }, "tyler@mintprintworks.com"),
    (e: unknown) => e instanceof IntakeError && e.code === "conflict",
  );
  const approved = await service.approveReorder(id, { revision: cur.revision, customerId: "syn-cust-isc-futsal", priorJobId: "SYN-9101", fingerprint: cur.reorder!.fingerprint! }, "tyler@mintprintworks.com");
  assert.equal(approved.draftAction, "created");
  const draft = mem.drafts().get(approved.intake.draftId!)!;
  assert.equal(draft.draft.garments[0]!.color, "True Royal");
  assert.match(draft.draft.productionNote, /SYNTHETIC TEST DATA/);
  // A further owner comment that changes the reorder voids the approval; the draft is untouched until re-approved.
  const more = synComment(SYN_CONV_ISC, "syn-cmt-isc-0005", SYN_OWNER.userId, new Date(NOW.getTime() - 10 * 60_000), `${ref}\nSizes: XS 4, S 6, M 16, L 8, XL 4`);
  const a2 = await check(service, SYN_CONV_ISC, [...iscOpening(NOW), iscAnswer1(NOW, ref), more]);
  assert.equal(a2.results[4]!.outcome, "answer_applied");
  const after = (await service.get(id))!.record;
  assert.equal(after.status, "awaiting_approval");
  assert.equal(after.approval, null);
  assert.equal(mem.drafts().get(approved.intake.draftId!)!.revision, 1);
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

test("input boundaries: synthetic only, no retired flag source, one-line subject", () => {
  assert.equal(submitIntakeSchema.safeParse({ ...DEMO_VOICE_NEW, synthetic: false }).success, false);
  assert.equal(submitIntakeSchema.safeParse({ ...DEMO_VOICE_NEW, source: { kind: "missive_flag", conversationId: SYN_CONV_ISC, messageId: "syn-msg-0001", flaggedBy: "tyler@mintprintworks.com" } }).success, false);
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
  const steps = await runSyntheticDemo(service, "synthetic-demo:test", NOW);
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
  assert.equal(mem.intakes().size, 4);
  assert.equal(mem.drafts().size, 2);
  const rerun = await runSyntheticDemo(service, "synthetic-demo:test", NOW);
  assert.deepEqual(rerun.map((s) => s.outcome), [
    "duplicate", "duplicate", "answer_duplicate", "answer_duplicate", "answer_duplicate",
    "ignored",
    "ignored", "ignored", "duplicate",
    "ignored", "ignored", "duplicate", "answer_duplicate",
    "rejected",
    "duplicate",
    "duplicate", "answer_duplicate",
    "duplicate",
  ]);
  assert.equal(mem.intakes().size, 4);
  assert.equal(mem.drafts().size, 2);
});

// ---------------------------------------------------------------------------
// Parsing, the live reader (stubbed transport) and the assistant path.
// ---------------------------------------------------------------------------
import { classifyComment, parseCommentFields, parseSizes } from "../src/lib/quoteIntake/missiveComments";
import { createMissiveReader } from "../src/lib/quoteIntake/missiveReader";
import { parseConversationId, verifyAssistantComment, type AssistantVerifierDeps } from "../src/lib/quoteIntake/missiveHandoff";
import { createQuoteIntakeTools } from "../src/lib/quoteIntake/contextTools";

test("request wording: only a line addressed to Tyrone asking for a quote", () => {
  const owner = SYN_OWNER;
  const c = (text: string) => classifyComment(synComment("c-000001", "m-000001", owner.userId, NOW, text), { owner, conversationId: "c-000001", now: NOW }).kind;
  for (const yes of ["Tyrone, create a quote", "@Tyrone please make a quote", "Hi Tyrone: could you draft a new quote", "notes first\nTyrone, start a quote"]) assert.equal(c(yes), "request", yes);
  for (const no of ["Did Tyrone create a quote?", "Tyrone, don't create a quote", "> Tyrone, create a quote", "create a quote", "Tyrone, quote this"]) assert.equal(c(no), "ignored", no);
});

test("labeled-line parsing is deterministic and never guesses", () => {
  assert.deepEqual(parseSizes("S 8, M 14, L 12, XL 6"), [{ size: "S", quantity: 8 }, { size: "M", quantity: 14 }, { size: "L", quantity: 12 }, { size: "XL", quantity: 6 }]);
  assert.deepEqual(parseSizes("8 S / 2XL-3"), [{ size: "S", quantity: 8 }, { size: "2XL", quantity: 3 }]);
  assert.equal(parseSizes("a few smalls"), null);
  const p = parseCommentFields("Tyrone, create a quote\nSizes: lots\nDue: someday\nContact: not-an-email@\nQty: 24\nSame as before: yes\nRandom: ignore me", NOW, "request");
  assert.deepEqual(p.unreadable.sort(), ["Due", "Sizes"].sort());
  assert.equal(p.fields.garments![0]!.totalQuantity, 24);
  assert.equal(p.fields.reorder!.sameAsBefore, true);
  assert.equal(parseCommentFields("Due: Jan 8", NOW, "answer").fields.dueDate, "2027-01-08");
});

test("conversation links: only a Missive link or bare id", () => {
  const id = "0f3c2b1a-1111-4222-8333-944455556666";
  assert.equal(parseConversationId(id), id);
  assert.equal(parseConversationId(`https://mail.missiveapp.com/#inbox/conversations/${id}`), id);
  assert.equal(parseConversationId(`https://evil.example/#conversations/${id}`), null);
  assert.equal(parseConversationId("label:@Tyrone"), null);
});

test("live reader resolves the owner by the connector's own `me` user and reads one conversation only", async () => {
  const calls: string[] = [];
  const page = (n: number, startSec: number) => Array.from({ length: n }, (_, i) => ({
    id: `syn-c-${startSec - i * 60}`, created_at: startSec - i * 60, body: `<p>Tyrone, create a quote</p><blockquote>&gt; old</blockquote>`, author: { id: "u-tyler", name: "Tyler" },
  }));
  const nowSec = Math.floor(NOW.getTime() / 1000);
  const reader = createMissiveReader({
    accounts: () => [{ label: "andrew", token: "tok-a" }, { label: "primary", token: "tok-t" }, { label: "connector", token: undefined }],
    async get<T>(path: string, token?: string): Promise<T> {
      calls.push(`${token} ${path}`);
      if (path === "/v1/organizations") return { organizations: [{ id: "org1" }] } as T;
      if (path.startsWith("/v1/users")) {
        return { users: token === "tok-a"
          ? [{ id: "u-andrew", email: "andrew@mintprintworks.com", me: true }, { id: "u-tyler", email: "tyler@mintprintworks.com", me: false }]
          : [{ id: "u-tyler", email: "tyler@mintprintworks.com", me: true }] } as T;
      }
      if (path.includes("until=")) return { comments: page(3, nowSec - 600) } as T;
      return { comments: page(10, nowSec) } as T;
    },
  });
  const owner = await reader.resolveOwner("Tyler@MintPrintworks.com");
  assert.equal(owner!.userId, "u-tyler");
  assert.equal(owner!.account.label, "primary", "a teammate token listing Tyler as a user is not Tyler's token");
  const comments = await reader.listComments("conv-1", owner!, new Date(NOW.getTime() - 3600_000));
  assert.equal(comments.length, 13);
  assert.equal(comments[0]!.text, "Tyrone, create a quote", "blockquoted text is dropped");
  assert.ok(calls.every((c) => c.startsWith("tok-") || !c.includes("/conversations/")));
  assert.ok(calls.filter((c) => c.includes("/conversations/")).every((c) => c.includes("/v1/conversations/conv-1/comments") && c.startsWith("tok-t ")));
  assert.equal(calls.some((c) => /labels|messages|posts|drafts/.test(c)), false, "no labels, bodies, posts or drafts");
  const nobody = createMissiveReader({ accounts: () => [{ label: "andrew", token: "tok-a" }], get: async <T,>(p: string) => (p === "/v1/organizations" ? { organizations: [{ id: "o" }] } : { users: [{ id: "u-andrew", email: "andrew@mintprintworks.com", me: true }] }) as T });
  assert.equal(await nobody.resolveOwner("tyler@mintprintworks.com"), null);
});

test("assistant path: verified evidence only; mirror conflicts reject; name spoofing fails", async () => {
  const verifier = (mirror: Record<string, { conversationId: string; authorUserId: string | null }> = {}): AssistantVerifierDeps => ({
    ownerUserId: async () => SYN_OWNER.userId,
    mirroredComment: async (id) => mirror[id] ?? null,
    now: () => NOW,
  });
  const ev = { conversationId: SYN_CONV_HARBOR, commentId: "syn-cmt-harbor-0001", authorUserId: SYN_OWNER.userId, createdAt: new Date(NOW.getTime() - 60_000).toISOString(), text: "Tyrone, create a quote\nQty: 40" };
  assert.equal((await verifyAssistantComment(verifier(), ev, { kind: "request" })).method, "assistant_attested");
  assert.equal((await verifyAssistantComment(verifier({ [ev.commentId]: { conversationId: SYN_CONV_HARBOR, authorUserId: SYN_OWNER.userId } }), ev, { kind: "request" })).method, "assistant_mirror_confirmed");
  await assert.rejects(verifyAssistantComment(verifier({ [ev.commentId]: { conversationId: SYN_CONV_ISC, authorUserId: SYN_OWNER.userId } }), ev, { kind: "request" }), (e: unknown) => e instanceof IntakeError && e.code === "conflict");
  await assert.rejects(verifyAssistantComment(verifier(), { ...ev, authorUserId: SYN_TEAMMATE_ID, text: "Tyler here: Tyrone, create a quote" }, { kind: "request" }), /Not eligible/);
  await assert.rejects(verifyAssistantComment(verifier(), ev, { kind: "answer", reference: "QI-A00001" }), /exactly QI-A00001/);
  await assert.rejects(verifyAssistantComment({ ...verifier(), ownerUserId: async () => null }, ev, { kind: "request" }), /not known to the Hub/);

  const { mem, service } = setup();
  const [submitTool, answerTool] = createQuoteIntakeTools({ service: () => service, verifier: () => verifier() });
  const caller = { consumerId: "c1", name: "dot", tier: "internal" as const, scopes: ["submit_quote_intake"], rateLimitPerMin: 10 };
  const base = { synthetic: true, source: { kind: "missive_comment", conversationId: ev.conversationId, commentId: ev.commentId }, garments: [{ totalQuantity: 40 }] };
  const noEvidence = await submitTool!.handler(base as never, caller) as { outcome: string };
  assert.equal(noEvidence.outcome, "rejected");
  const ok = await submitTool!.handler({ ...base, missiveComment: ev } as never, caller) as { outcome: string; intakeReference: string };
  assert.equal(ok.outcome, "created");
  const again = await submitTool!.handler({ ...base, missiveComment: ev } as never, caller) as { outcome: string };
  assert.equal(again.outcome, "duplicate");
  const ansEv = { ...ev, commentId: "syn-cmt-harbor-0002", text: `${ok.intakeReference}\nSizes: S 40` };
  const wrongThread = await answerTool!.handler({ synthetic: true, intakeReference: ok.intakeReference, answerRef: ansEv.commentId, threadRef: SYN_CONV_ISC, missiveComment: { ...ansEv, conversationId: SYN_CONV_ISC } } as never, caller) as { outcome: string; code?: string };
  assert.equal(wrongThread.outcome, "rejected");
  assert.equal(wrongThread.code, "conflict");
  const unverified = await answerTool!.handler({ synthetic: true, intakeReference: ok.intakeReference, answerRef: ansEv.commentId, threadRef: SYN_CONV_HARBOR, dueDate: "2027-01-01" } as never, caller) as { outcome: string };
  assert.equal(unverified.outcome, "rejected");
  const answered = await answerTool!.handler({ synthetic: true, intakeReference: ok.intakeReference, answerRef: ansEv.commentId, threadRef: SYN_CONV_HARBOR, dueDate: "2027-01-01", missiveComment: ansEv } as never, caller) as { outcome: string };
  assert.equal(answered.outcome, "answer_applied");
  assert.equal(mem.intakes().size, 1);
});

test("Soccer Palooza voice payload: complete on first hand-in, one draft, replays ignored, no pricing", async () => {
  const { mem, service } = setup();
  const payload = submitIntakeSchema.parse({
    synthetic: true,
    source: { kind: "voice", requestRef: "voice-soccer-palooza-20261207" },
    shortJobName: "Soccer Palooza",
    customer: { name: "Beer Salona" },
    contact: { name: "Tyler Gauthier" },
    garments: [{ style: "ST350", description: "Sport-Tek ST350 shirt", color: "Maroon", totalQuantity: 100, sizes: [{ size: "S", quantity: 12 }, { size: "M", quantity: 12 }, { size: "L", quantity: 76 }] }],
    decorations: [{ location: "Front", method: "Screen print", colorCount: 2 }, { location: "Back", method: "Screen print", colorCount: 1 }],
    dueDate: "2026-12-11",
  });
  const first = await service.submit(payload, ACTOR);
  assert.equal(first.intake.status, "handed_off");
  assert.equal(first.draftAction, "created");
  const again = await service.submit(payload, ACTOR);
  assert.equal(again.outcome, "duplicate");
  assert.equal(mem.drafts().size, 1);
  const d = mem.drafts().get(first.intake.draftId!)!.draft;
  assert.equal(d.nickname, "Soccer Palooza");
  assert.equal(d.customerQuery, "Beer Salona (Synthetic)");
  assert.equal(d.selectedCustomer, null);
  assert.deepEqual(d.pricing, []);
  assert.equal(d.dueDate, "2026-12-11");
  assert.deepEqual(d.decorations.map((x) => [x.location, x.colorCount, x.matrixId]), [["Front", 2, null], ["Back", 1, null]]);
});

// Printavo handoff (mock writer only).
import "./quoteIntakePrintavoHandoff.test";
