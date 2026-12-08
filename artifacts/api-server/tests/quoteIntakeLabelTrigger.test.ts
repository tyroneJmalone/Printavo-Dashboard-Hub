/**
 * TyroneQuote label routing — mocked, non-writing fixtures only.
 * No network, no database, no Printavo, no email.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createIntakeService } from "../src/lib/quoteIntake/service";
import { createSyntheticReference } from "../src/lib/quoteIntake/syntheticReference";
import { SYN_OWNER, SYN_TEAMMATE_ID, synComment } from "../src/lib/quoteIntake/syntheticDemo";
import {
  TYRONE_QUOTE_LABEL, evaluateVoiceConversation, processLabeledConversation, voiceRequestRef, type LabelSnapshot,
} from "../src/lib/quoteIntake/labelTrigger";
import { verifyAssistantComment } from "../src/lib/quoteIntake/missiveHandoff";
import { createMissiveReader } from "../src/lib/quoteIntake/missiveReader";
import { memoryIntakeStore } from "./quoteIntakeMemoryStore";

const NOW = new Date("2026-12-08T15:00:00Z");
const min = (n: number) => new Date(NOW.getTime() - n * 60_000);
const OTHER_LABEL = "label-00000000-0000-7000-8000-000000000001";
let seq = 0;
function setup() {
  const mem = memoryIntakeStore();
  const service = createIntakeService({
    store: mem.store, reference: createSyntheticReference(), now: () => NOW,
    newReference: () => `QI-${(0xb00000 + ++seq).toString(16).toUpperCase()}`,
  });
  return { mem, service };
}
const CONV = "syn-missive-conv-tyronequote-0001";
const snap = (over: Partial<LabelSnapshot> = {}): LabelSnapshot => ({
  conversationId: CONV, subject: null, labelIds: [TYRONE_QUOTE_LABEL.id], labelFirstSeenAt: min(30), posts: [], comments: [], ...over,
});
const REQUEST = ["Create a quote", "Customer: Harbor Light Running Co", "Contact: Riley Placeholder", "Style: BC3001", "Color: Heather Navy", "Qty: 40", "Decoration: Front, Screen print, 2 colors"].join("\n");

test("label constant is exactly TyroneQuote with Tyler's label id", () => {
  assert.deepEqual(TYRONE_QUOTE_LABEL, { name: "TyroneQuote", id: "01a2572e-f019-78f7-bbd9-11a9e9cb19da" });
});

test("live reader reads shared-label ids for one conversation only; mismatched or empty payloads count as unlabeled", async () => {
  const calls: string[] = [];
  const owner = { userId: SYN_OWNER.userId, email: SYN_OWNER.email, account: { label: "primary", token: "tok-t" } };
  const reader = (payload: unknown) => createMissiveReader({ accounts: () => [], get: async <T,>(p: string, tok?: string) => { calls.push(`${tok} ${p}`); return payload as T; } });
  const ok = await reader({ conversations: [{ id: CONV, shared_labels: [{ id: OTHER_LABEL }, { id: TYRONE_QUOTE_LABEL.id, name: "TyroneQuote" }] }] }).conversationLabelIds(CONV, owner);
  assert.deepEqual(ok, [OTHER_LABEL, TYRONE_QUOTE_LABEL.id]);
  assert.deepEqual(await reader({ conversations: [{ id: "someone-else", shared_labels: [{ id: TYRONE_QUOTE_LABEL.id }] }] }).conversationLabelIds(CONV, owner), []);
  assert.deepEqual(await reader({}).conversationLabelIds(CONV, owner), []);
  assert.ok(calls.every((c) => c === `tok-t /v1/conversations/${CONV}`), "one GET with the owner's token, nothing else");
});

test("voice path: label applied after the post links only to a request Tyrone's authenticated call already handed in", async () => {
  const handedIn = new Set<string>([voiceRequestRef(CONV)]);
  const deps = { voiceIntakeFromAuthenticatedAssistant: async (ref: string) => handedIn.has(ref) };
  const base = { subject: "Voice Quote: Harbor Light Running Co", posts: [{ id: "post-1", createdAt: min(40) }] };
  // Post exists, label not yet applied (Tyrone applies it last).
  assert.equal((await evaluateVoiceConversation(snap({ ...base, labelIds: [], labelFirstSeenAt: null }), deps)).kind, "waiting");
  // Label seen BEFORE the post: not the expected order, wait.
  assert.equal((await evaluateVoiceConversation(snap({ ...base, labelFirstSeenAt: min(50) }), deps)).kind, "waiting");
  // Label seen after the post, matching authenticated voice request → linked.
  const linked = await evaluateVoiceConversation(snap({ ...base, labelFirstSeenAt: min(30) }), deps);
  assert.deepEqual(linked, { kind: "linked", requestRef: voiceRequestRef(CONV), customerName: "Harbor Light Running Co" });
  // Same post + label, but no authenticated hand-in: the Missive post alone proves nothing.
  const forged = await evaluateVoiceConversation(snap({ ...base, conversationId: "syn-conv-forged" }), deps);
  assert.equal(forged.kind, "unverified");
  // Not a voice conversation, and a labeled voice subject with no post yet.
  assert.equal((await evaluateVoiceConversation(snap({ subject: "Re: shirts" }), deps)).kind, "not_voice");
  assert.equal((await evaluateVoiceConversation(snap({ subject: "Voice Quote: X" }), deps)).kind, "waiting");
});

test("comment path: a new owner comment on an already-labeled conversation starts exactly one intake; retries dedupe", async () => {
  const { mem, service } = setup();
  const run = (s: LabelSnapshot) => processLabeledConversation({ service, snapshot: s, owner: SYN_OWNER, verificationMethod: "synthetic_connector", actor: "test", now: NOW });
  // Labeled earlier; nothing yet.
  const empty = await run(snap());
  assert.equal(empty.results.length, 0);
  assert.equal(mem.intakes().size, 0, "the label alone is never an instruction");
  const comment = synComment(CONV, "syn-cmt-tq-0001", SYN_OWNER.userId, min(5), REQUEST);
  const first = await run(snap({ comments: [comment] }));
  assert.equal(first.results[0]!.outcome, "created");
  // Webhook/poll retries and concurrent duplicates.
  const [a, b] = await Promise.all([run(snap({ comments: [comment] })), run(snap({ comments: [comment] }))]);
  assert.deepEqual([a.results[0]!.outcome, b.results[0]!.outcome], ["duplicate", "duplicate"]);
  assert.equal(mem.intakes().size, 1);
  assert.equal(mem.events().get(first.results[0]!.intakeId!)!.filter((e) => e.kind === "duplicate_ignored").length, 0);
});

test("comment path: @Tyrone correspondence, unlabeled or differently-labeled conversations, teammates and lookalike names never trigger", async () => {
  const { mem, service } = setup();
  const run = (s: LabelSnapshot) => processLabeledConversation({ service, snapshot: s, owner: SYN_OWNER, verificationMethod: "synthetic_connector", actor: "test", now: NOW });
  const ordinary = await run(snap({ comments: [synComment(CONV, "c-ord-1", SYN_OWNER.userId, min(5), "@Tyrone can you check the art proof?")] }));
  assert.equal(ordinary.results[0]!.decision, "ignored");
  for (const labelIds of [[], [OTHER_LABEL]]) {
    const r = await run(snap({ labelIds, comments: [synComment(CONV, `c-unl-${labelIds.length}`, SYN_OWNER.userId, min(5), "@Tyrone create a quote\nQty: 10")] }));
    assert.match(r.results[0]!.reason!, /TyroneQuote label/);
  }
  const teammate = await run(snap({ comments: [synComment(CONV, "c-tm-1", SYN_TEAMMATE_ID, min(5), REQUEST, "Tyler")] }));
  assert.match(teammate.results[0]!.reason!, /Not written by the verified account owner/);
  assert.equal(mem.intakes().size, 0);
});

test("assistant-relayed comments: the Hub's own label sighting is required, never the assistant's word", async () => {
  const ev = { conversationId: CONV, commentId: "syn-cmt-tq-relay", authorUserId: SYN_OWNER.userId, createdAt: min(5).toISOString(), text: REQUEST };
  const deps = (seen: boolean) => ({ ownerUserId: async () => SYN_OWNER.userId, mirroredComment: async () => null, labelSeen: async () => seen, now: () => NOW });
  await assert.rejects(verifyAssistantComment(deps(false), ev, { kind: "request" }), /TyroneQuote label/);
  assert.equal((await verifyAssistantComment(deps(true), ev, { kind: "request" })).method, "assistant_attested");
  // A verifier without a label source (today's live one) fails closed.
  await assert.rejects(verifyAssistantComment({ ownerUserId: async () => SYN_OWNER.userId, mirroredComment: async () => null, now: () => NOW }, ev, { kind: "request" }), /TyroneQuote label/);
});
