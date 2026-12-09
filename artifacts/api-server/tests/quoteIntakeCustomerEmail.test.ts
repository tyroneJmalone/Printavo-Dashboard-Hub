/**
 * Exact customer lookup by the original customer email (mock only: no
 * database, no Printavo, no Missive, no email).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  decideEmailLookup, forwardedFrom, lookupCustomerByEmail, originalSender, CUSTOMER_MIRROR_MAX_AGE_MS,
  type CustomerEmailPort, type EmailLookupRow,
} from "../src/lib/quoteIntake/customerEmailLookup";
import { createIntakeService } from "../src/lib/quoteIntake/service";
import { createSyntheticReference } from "../src/lib/quoteIntake/syntheticReference";
import { processConversation, type ConnectorComment } from "../src/lib/quoteIntake/missiveComments";
import type { EmailFacts, EmailSource, ThreadEmail } from "../src/lib/quoteIntake/emailFacts";
import type { IntakeRecord, SubmitIntakeInput } from "../src/lib/quoteIntake/types";
import { SYN_OWNER } from "../src/lib/quoteIntake/syntheticDemo";
import { memoryIntakeStore } from "./quoteIntakeMemoryStore";

const NOW = new Date("2026-12-09T15:00:00Z");
const FRESH = new Date(NOW.getTime() - 3_600_000);
const STALE = new Date(NOW.getTime() - CUSTOMER_MIRROR_MAX_AGE_MS - 60_000);

/** Synthetic Printavo mirror (dev-style data; ids are fake). */
const ROWS: EmailLookupRow[] = [
  { customerId: "700001", customerName: "Harbor Light Running Co", contactId: "600001", contactName: "Riley Primary", contactEmail: "riley@harborlight.invalid", isPrimary: true, current: true },
  { customerId: "700001", customerName: "Harbor Light Running Co", contactId: "600002", contactName: "Sam Second", contactEmail: "  Sam.Second@HarborLight.invalid ", isPrimary: false, current: true },
  // Same address on two different customers (duplicate / ambiguous).
  { customerId: "700002", customerName: "Acme Soccer Club", contactId: "600003", contactName: "Pat Rivera", contactEmail: "pat@shared.invalid", isPrimary: true, current: true },
  { customerId: "700003", customerName: "Acme Soccer Booster Club", contactId: "600004", contactName: "Pat Rivera", contactEmail: "PAT@shared.invalid", isPrimary: false, current: true },
  // Only on a contact that was not in the latest refresh (removed/merged upstream).
  { customerId: "700004", customerName: "Old Gym LLC", contactId: "600005", contactName: "Gone Person", contactEmail: "gone@oldgym.invalid", isPrimary: true, current: false },
  // One current and one removed: the removed one is ignored.
  { customerId: "700005", customerName: "Bayside FC", contactId: "600006", contactName: "Jo Bay", contactEmail: "jo@bayside.invalid", isPrimary: true, current: true },
  { customerId: "700006", customerName: "Bayside FC (old)", contactId: "600007", contactName: "Jo Bay", contactEmail: "jo@bayside.invalid", isPrimary: true, current: false },
];

/** Port that mimics the SQL: exact trimmed case-insensitive equality. */
function port(o: { refreshedAt?: Date | null; throws?: boolean; loose?: boolean; teammates?: string[] } = {}) {
  const calls: string[] = [];
  const p: CustomerEmailPort = {
    async rowsFor(email) {
      calls.push(email);
      if (o.throws) throw new Error("connection refused");
      // "loose" simulates a buggy port that returns substring hits: the decision must still drop them.
      return ROWS.filter((r) => (o.loose ? r.contactEmail.toLowerCase().includes(email.split("@")[0]!) : r.contactEmail.trim().toLowerCase() === email));
    },
    async refreshedAt() { return o.refreshedAt === undefined ? FRESH : o.refreshedAt; },
    async teammateAddresses() { return o.teammates ?? ["dot@outsideshop.invalid"]; },
  };
  return { p, calls };
}
const look = (email: string | null, o: Parameters<typeof port>[0] = {}) => lookupCustomerByEmail(port(o).p, email, NOW);

test("email lookup: unique primary and unique secondary contact match; trimmed and case-insensitive", async () => {
  const primary = await look("  RILEY@HarborLight.Invalid ");
  assert.equal(primary.status, "matched");
  if (primary.status !== "matched") return;
  assert.deepEqual([primary.choice.customerId, primary.choice.contactId, primary.choice.role], ["700001", "600001", "primary"]);
  const secondary = await look("sam.second@harborlight.invalid");
  assert.equal(secondary.status, "matched");
  if (secondary.status !== "matched") return;
  assert.deepEqual([secondary.choice.customerId, secondary.choice.contactName, secondary.choice.role], ["700001", "Sam Second", "secondary"]);
});

test("email lookup: exact only — substrings, other addresses at the same domain and partial local parts never match", async () => {
  for (const near of ["riley@harborlight.invali", "iley@harborlight.invalid", "riley@harborlight.invalid.com", "other@harborlight.invalid"]) {
    const r = await look(near);
    assert.equal(r.status, "none", `${near} must not match`);
  }
  // Even a port that wrongly returns substring hits cannot widen the match.
  const r = await look("riley@nowhere.invalid", { loose: true });
  assert.equal(r.status, "none");
});

test("email lookup: same address on two customers → choices, never a pick", async () => {
  const r = await look("pat@shared.invalid");
  assert.equal(r.status, "choices");
  if (r.status !== "choices") return;
  assert.deepEqual(r.choices.map((c) => c.customerId).sort(), ["700002", "700003"]);
  assert.match(r.message, /more than one Printavo customer/);
});

test("email lookup: verified zero only on a fresh refresh; stale or never-refreshed is unverified", async () => {
  const none = await look("new.person@brandnew.invalid");
  assert.equal(none.status, "none");
  const stale = await look("new.person@brandnew.invalid", { refreshedAt: STALE });
  assert.deepEqual([stale.status, stale.status === "unverified" && stale.reason], ["unverified", "stale"]);
  assert.match(stale.message, /not a confirmed no-match/);
  const never = await look("new.person@brandnew.invalid", { refreshedAt: null });
  assert.deepEqual([never.status, never.status === "unverified" && never.reason], ["unverified", "unavailable"]);
  // A stale mirror can still find a match, flagged as possibly out of date.
  const staleHit = await look("riley@harborlight.invalid", { refreshedAt: STALE });
  assert.equal(staleHit.status, "matched");
  assert.equal(staleHit.status === "matched" && staleHit.mirrorFresh, false);
});

test("email lookup: unavailable lookup, removed-only contacts, missing sender and shop addresses are never a verified no-match", async () => {
  const down = await look("riley@harborlight.invalid", { throws: true });
  assert.deepEqual([down.status, down.status === "unverified" && down.reason], ["unverified", "unavailable"]);
  const inactive = await look("gone@oldgym.invalid");
  assert.deepEqual([inactive.status, inactive.status === "unverified" && inactive.reason], ["unverified", "inactive_only"]);
  const mixed = await look("jo@bayside.invalid");
  assert.equal(mixed.status, "matched", "a removed duplicate does not block the current contact");
  assert.equal(mixed.status === "matched" && mixed.choice.customerId, "700005");
  for (const missing of [null, "", "   ", "not-an-email"]) {
    const r = await look(missing);
    assert.deepEqual([r.status, r.status === "unverified" && r.reason], ["unverified", "missing_sender"], String(missing));
  }
  const { p, calls } = port();
  for (const shop of ["tyler@mintprintworks.com", "Info@MintPrintworks.com", "dot@outsideshop.invalid"]) {
    const r = await lookupCustomerByEmail(p, shop, NOW);
    assert.deepEqual([r.status, r.status === "unverified" && r.reason], ["unverified", "shop_address"], shop);
  }
  assert.deepEqual(calls, [], "shop/forwarder addresses are never looked up");
});

test("decideEmailLookup is pure: same rows, same answer", () => {
  const a = decideEmailLookup({ email: "riley@harborlight.invalid", rows: ROWS.slice(0, 1), refreshedAt: FRESH, now: NOW });
  const b = decideEmailLookup({ email: "riley@harborlight.invalid", rows: ROWS.slice(0, 1), refreshedAt: FRESH, now: NOW });
  assert.deepEqual(a, b);
});

// ── Original sender (forwarding aware) ─────────────────────────────────────

const msg = (fromAddress: string, bodyText = "Hi", at = "2026-12-09T13:00:00Z"): ThreadEmail => ({ messageId: `m-${fromAddress}-${at}`, fromAddress, bodyText, deliveredAt: new Date(at) });
const GMAIL_FWD = "FYI see below\n\n---------- Forwarded message ---------\nFrom: Riley Primary <Riley@HarborLight.invalid>\nDate: Tue, Dec 8, 2026\nSubject: Shirts\nTo: <tyler@mintprintworks.com>\n\nWe need 40 shirts.";
const OUTLOOK_FWD = "-----Original Message-----\nFrom: pat@shared.invalid\nSent: Monday\nSubject: Quote\n\nNeed hats.";
const APPLE_FWD = "Begin forwarded message:\n\n*From:* \"Sam\" <sam.second@harborlight.invalid>\n*Subject:* tees";

test("original sender: direct customer, Gmail/Outlook/Apple forwards, never the forwarding teammate", () => {
  assert.deepEqual(originalSender([msg("riley@harborlight.invalid"), msg("info@mintprintworks.com")]), { email: "riley@harborlight.invalid", via: "direct" });
  assert.deepEqual(originalSender([msg("tyler@mintprintworks.com", GMAIL_FWD)]), { email: "riley@harborlight.invalid", via: "forwarded" });
  assert.equal(forwardedFrom(OUTLOOK_FWD), "pat@shared.invalid");
  assert.equal(forwardedFrom(APPLE_FWD), "sam.second@harborlight.invalid");
  // A forward of a shop email (internal → internal) has no customer sender.
  const internalFwd = GMAIL_FWD.replace("Riley Primary <Riley@HarborLight.invalid>", "Info <info@mintprintworks.com>");
  const none = originalSender([msg("tyler@mintprintworks.com", internalFwd)]);
  assert.ok("problem" in none && none.problem === "missing_sender");
  // A teammate on another domain (e.g. a forwarder's personal account) is never the customer.
  const viaTeammate = originalSender([msg("dot@outsideshop.invalid", GMAIL_FWD)], ["dot@outsideshop.invalid"]);
  assert.deepEqual(viaTeammate, { email: "riley@harborlight.invalid", via: "forwarded" });
  // Plain internal note with an address in the body but no forward header: not a sender.
  const plain = originalSender([msg("tyler@mintprintworks.com", "From: riley@harborlight.invalid wants shirts")]);
  assert.ok("problem" in plain && plain.problem === "missing_sender");
});

test("original sender: two outside senders or two different forwarded senders are ambiguous", () => {
  const two = originalSender([msg("riley@harborlight.invalid"), msg("pat@shared.invalid")]);
  assert.ok("problem" in two && two.problem === "multiple_senders");
  const twoFwd = originalSender([msg("tyler@mintprintworks.com", GMAIL_FWD), msg("tyler@mintprintworks.com", OUTLOOK_FWD)]);
  assert.ok("problem" in twoFwd && twoFwd.problem === "multiple_senders");
  const empty = originalSender([]);
  assert.ok("problem" in empty && empty.problem === "missing_sender");
});

// ── Intake service: voice ──────────────────────────────────────────────────

let seq = 0;
function setup(o: Parameters<typeof port>[0] = {}) {
  const mem = memoryIntakeStore();
  const { p, calls } = port(o);
  const service = createIntakeService({
    store: mem.store, reference: createSyntheticReference(), now: () => NOW,
    newReference: () => `QI-${(0xc00000 + ++seq).toString(16).toUpperCase()}`,
    customerEmail: (email, now) => lookupCustomerByEmail(p, email, now),
  });
  return { mem, service, calls };
}
const voice = (email: string | undefined, extra: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput => ({
  synthetic: true, source: { kind: "voice", requestRef: `syn-voice-email-${++seq}` },
  contact: email ? { email } : {},
  garments: [{ style: "BC3001", description: null, color: "Heather Navy", totalQuantity: 40, sizes: [{ size: "M", quantity: 40 }] }],
  decorations: [{ location: "Front", method: "Screen print", colorCount: 2 }],
  dueDate: "2026-12-30", ...extra,
} as SubmitIntakeInput);
const codes = (r: IntakeRecord) => r.missing.map((m) => m.code);
const customerQ = (r: IntakeRecord) => r.missing.find((m) => m.code === "customer" || m.code === "customer_ambiguous");

test("voice: a unique email fills the customer and contact and skips the customer question", async () => {
  const { mem, service } = setup();
  const out = await service.submit(voice("Sam.Second@harborlight.invalid"), "ai:test");
  const r = out.intake;
  assert.equal(customerQ(r), undefined, JSON.stringify(r.missing));
  assert.deepEqual(r.request.customer, { name: "Harbor Light Running Co", customerId: "700001" });
  assert.equal(r.request.contact.name, "Sam Second");
  assert.equal(r.request.customerLookup?.status, "matched");
  assert.equal(r.request.customerLookup?.resolvedCustomerId, "700001");
  const ev = mem.events().get(r.id)!.filter((e) => e.kind === "customer_email_lookup");
  assert.equal(ev.length, 1, "lookup recorded once");
});

test("voice: ambiguous email shows choices; answering with an exact listed name resolves it", async () => {
  const { service } = setup();
  const out = await service.submit(voice("pat@shared.invalid"), "ai:test");
  assert.ok(codes(out.intake).includes("customer_ambiguous"));
  assert.match(customerQ(out.intake)!.message, /Acme Soccer Club.*Acme Soccer Booster Club|Acme Soccer Booster Club.*Acme Soccer Club/);
  assert.equal(out.intake.request.customer.customerId, null);
  const answered = await service.answer({ synthetic: true, intakeReference: out.intake.reference, answerRef: "syn-ans-1", customer: { name: "acme soccer booster club" } } as never, "ai:test");
  assert.equal(answered.intake.request.customer.customerId, "700003");
  assert.equal(customerQ(answered.intake), undefined);
});

test("voice: verified zero asks for another address or permission to create a profile — and creates nothing", async () => {
  const { service, mem } = setup();
  const out = await service.submit(voice("new.person@brandnew.invalid"), "ai:test");
  const q = customerQ(out.intake)!;
  assert.equal(q.code, "customer");
  assert.match(q.message, /No Printavo customer has a primary or secondary contact/);
  assert.match(q.message, /different email address.*new Printavo customer profile.*Nothing is created/);
  assert.equal(out.intake.request.customerLookup?.status, "none");
  assert.equal(out.intake.draftId, null);
  assert.equal(mem.drafts().size, 0);
});

test("voice: stale, unavailable and removed-only lookups ask the normal question and say why, never 'no match'", async () => {
  for (const [o, email, reason] of [
    [{ refreshedAt: STALE }, "new.person@brandnew.invalid", "stale"],
    [{ throws: true }, "riley@harborlight.invalid", "unavailable"],
    [{}, "gone@oldgym.invalid", "inactive_only"],
  ] as const) {
    const { service } = setup(o);
    const out = await service.submit(voice(email), "ai:test");
    const q = customerQ(out.intake)!;
    assert.equal(out.intake.request.customerLookup?.reason, reason);
    assert.doesNotMatch(q.message, /No Printavo customer has/);
    assert.match(q.message, /Which customer \(company or organization\) is this for\?/);
  }
});

test("voice: no email = unchanged behavior; a named customer is never overridden by the email", async () => {
  const { service, calls } = setup();
  const plain = await service.submit(voice(undefined), "ai:test");
  assert.equal(calls.length, 0, "no email, no lookup");
  assert.match(customerQ(plain.intake)!.message, /^Which customer/);
  const named = await service.submit(voice("riley@harborlight.invalid", { customer: { name: "Some Other Co" } }), "ai:test");
  assert.equal(named.intake.request.customer.name, "Some Other Co");
  assert.equal(named.intake.request.customer.customerId, null, "email belongs to another customer: not applied");
  const same = await service.submit(voice("riley@harborlight.invalid", { customer: { name: "harbor light running co" } }), "ai:test");
  assert.equal(same.intake.request.customer.customerId, "700001", "same exact name: id added");
});

// ── Email-led (Missive) ────────────────────────────────────────────────────

const CONV = "syn-missive-conv-email-lookup-0001";
const FACTS_NO_CUSTOMER: EmailFacts = {
  customerName: null, contactName: null, jobName: "Team shirts", dueDate: "2027-01-01",
  garments: [{ style: "Gildan 2000", description: null, color: "Red", sizes: [{ size: "M", quantity: 40 }], totalQuantity: 40 }],
  decorations: [{ location: "Front", method: "Screen print", inks: [], colorCount: 1 }],
  ambiguities: [],
};
function source(messages: ThreadEmail[], facts: EmailFacts = FACTS_NO_CUSTOMER): EmailSource {
  return {
    internalDomains: ["mintprintworks.com"],
    async alreadyApplied() { return false; },
    async loadMessages() { return messages; },
    async extract() { return structuredClone(facts); },
    async teammateAddresses() { return ["dot@outsideshop.invalid"]; },
  };
}
const comment = (id: string): ConnectorComment => ({ id, conversationId: CONV, authorUserId: SYN_OWNER.userId, authorName: null, createdAt: new Date("2026-12-09T14:00:00Z"), text: "@tyrone please create a quote in printavo for this request. see email for details." } as ConnectorComment);
const run = (service: ReturnType<typeof setup>["service"], s: EmailSource) =>
  processConversation({ service, conversationId: CONV, comments: [comment("syn-cmt-1")], owner: SYN_OWNER, verificationMethod: "synthetic_connector", actor: "ai:test", now: NOW, emailSource: s, labeled: true });

test("email-led: direct customer sender is looked up before the customer question", async () => {
  const { service, calls } = setup();
  const res = await run(service, source([msg("riley@harborlight.invalid", "Need 40 red tees"), msg("info@mintprintworks.com", "thanks")]));
  const r = res.results[0]!;
  assert.equal(r.customerLookup?.status, "matched", JSON.stringify(r));
  assert.deepEqual(calls, ["riley@harborlight.invalid"]);
});

test("email-led: a forwarded email uses the original From, never the forwarding teammate", async () => {
  const { service, calls } = setup();
  const res = await run(service, source([msg("tyler@mintprintworks.com", GMAIL_FWD)]));
  const r = res.results[0]!;
  assert.equal(r.customerLookup?.status, "matched");
  assert.equal(r.customerLookup?.resolvedCustomerId, "700001");
  assert.deepEqual(calls, ["riley@harborlight.invalid"]);
  assert.ok(!calls.includes("tyler@mintprintworks.com"));
});

test("email-led: missing or ambiguous original sender is unverified, not a no-match", async () => {
  const { service, calls } = setup();
  const res = await run(service, source([msg("tyler@mintprintworks.com", "Please quote 40 tees")]));
  assert.equal(res.results[0]!.customerLookup?.status, "unverified");
  assert.equal(res.results[0]!.customerLookup?.reason, "missing_sender");
  assert.deepEqual(calls, []);
  const s2 = setup();
  const two = await run(s2.service, source([msg("riley@harborlight.invalid"), msg("pat@shared.invalid")]));
  assert.equal(two.results[0]!.customerLookup?.reason, "multiple_senders");
  assert.deepEqual(s2.calls, []);
});

test("email-led: a customer named in the email is kept; the lookup only adds a matching id", async () => {
  const { service } = setup();
  const res = await run(service, source([msg("riley@harborlight.invalid")], { ...FACTS_NO_CUSTOMER, customerName: "Harbor Light Running Co" }));
  const r = res.results[0]!;
  assert.equal(r.customerLookup?.resolvedCustomerId, "700001");
});
