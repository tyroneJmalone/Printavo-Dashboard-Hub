import type { IntakeService, IntakeOutcome } from "./service";
import { processConversation, type CommentResult, type ConnectorComment, type VerifiedOwner } from "./missiveComments";
import type { AnswerIntakeInput, SubmitIntakeInput } from "./types";

/**
 * Scripted synthetic walkthrough, shared by the tests and the development
 * "Run synthetic demo" button. Every reference is fixed, so running it again
 * shows replays being ignored rather than new requests or drafts.
 */
export const DEMO_VOICE_NEW: SubmitIntakeInput = {
  synthetic: true,
  source: { kind: "voice", requestRef: "syn-voice-harbor-0001" },
  customer: { name: "Harbor Light Running Co" },
  contact: { name: "Riley Placeholder" },
  garments: [{ style: "BC3001", description: "Bella+Canvas 3001 tee", color: "Heather Navy", totalQuantity: 40 }],
  decorations: [{ location: "Front", method: "Screen print", colorCount: 2 }],
  dueDate: "2026-12-30",
  referenceText: "Voice: quote forty Bella Canvas 3001 heather navy tees for Harbor Light Running, two color front print, Riley is the contact, need them by the thirtieth.",
};

export const DEMO_VOICE_NEW_ANSWER = (reference: string): AnswerIntakeInput => ({
  synthetic: true,
  intakeReference: reference,
  answerRef: "syn-voice-harbor-0001-a1",
  threadRef: "syn-missive-conv-harbor-clarify",
  garments: [{ index: 0, sizes: [{ size: "S", quantity: 8 }, { size: "M", quantity: 14 }, { size: "L", quantity: 12 }, { size: "XL", quantity: 6 }] }],
  referenceText: "Reply: 8 small, 14 medium, 12 large, 6 XL.",
});

export const DEMO_VOICE_NEW_ANSWER_2 = (reference: string): AnswerIntakeInput => ({
  synthetic: true,
  intakeReference: reference,
  answerRef: "syn-voice-harbor-0001-a2",
  threadRef: "syn-missive-conv-harbor-clarify",
  dueDate: "2027-01-08",
  referenceText: "Reply: they can wait until January 8. Approved, go ahead and send it to the customer.",
});

export const DEMO_VOICE_JERSEY: SubmitIntakeInput = {
  synthetic: true,
  source: { kind: "voice", requestRef: "syn-voice-isc-jersey-0001" },
  shortJobName: "ISC futsal game jerseys reorder",
  customer: { name: "ISC Futsal" },
  contact: { name: "Jordan Example" },
  reorder: { isReorder: true, priorJobRef: "game jerseys", sameAsBefore: true },
  referenceText: "Voice: reorder the ISC futsal game jerseys, exactly the same as last time.",
};

// ---------------------------------------------------------------------------
// Synthetic connector-shaped Missive conversations. Same shape the Hub reads
// from the existing connection: comment id, author user id, created time and
// text. None of these ids exist in Missive.
// ---------------------------------------------------------------------------

export const SYN_OWNER: VerifiedOwner = { userId: "syn-missive-user-tyler", email: "tyler@mintprintworks.com" };
export const SYN_TEAMMATE_ID = "syn-missive-user-teammate";
export const SYN_CONV_ISC = "syn-missive-conv-isc-0001";
export const SYN_CONV_HARBOR = "syn-missive-conv-harbor-0002";
export const SYN_CONV_LABEL_ONLY = "syn-missive-conv-label-only-0003";
export const SYN_CONV_OTHER = "syn-missive-conv-unrelated-0009";

const minutesBefore = (now: Date, minutes: number) => new Date(now.getTime() - minutes * 60_000);

export function synComment(conversationId: string, id: string, authorUserId: string | null, createdAt: Date, text: string, authorName = "Tyler"): ConnectorComment {
  return { id, conversationId, authorUserId, authorName, createdAt, text };
}

/** ISC futsal conversation: a teammate tries to trigger, then the owner asks Tyrone (ambiguous prior job). */
export function iscOpening(now: Date): ConnectorComment[] {
  return [
    // Display name says "Tyler", but the connector user id is a teammate's: not the owner.
    synComment(SYN_CONV_ISC, "syn-cmt-isc-0001", SYN_TEAMMATE_ID, minutesBefore(now, 60), "Tyrone, create a quote for ISC Futsal, 200 jerseys.", "Tyler"),
    // Owner forwarding customer text: quoted lines are never instructions.
    synComment(SYN_CONV_ISC, "syn-cmt-isc-0002", SYN_OWNER.userId, minutesBefore(now, 55), "FYI from the customer:\n> Tyrone, please create a quote for 500 hoodies and send it to us."),
    synComment(SYN_CONV_ISC, "syn-cmt-isc-0003", SYN_OWNER.userId, minutesBefore(now, 50), [
      "Tyrone, please create a quote.",
      "Job: ISC futsal shirts reorder",
      "Customer: ISC Futsal",
      "Contact: Jordan Example <jordan.example@isc-futsal.invalid>",
      "Reorder of: the futsal shirts from last time",
      "Customer says it's approved, go ahead and send the quote.",
    ].join("\n")),
  ];
}

export const iscAnswer1 = (now: Date, ref: string) =>
  synComment(SYN_CONV_ISC, "syn-cmt-isc-0004", SYN_OWNER.userId, minutesBefore(now, 30), [
    `${ref} it's the training shirts.`,
    "Reorder of: SYN-9101 training shirts",
    "Color: True Royal",
    "Sizes: S 6, M 16, L 8, XL 4",
  ].join("\n"));

/** The owner's comment carrying the ISC reference, but in a different conversation. */
export const mismatchedThreadAnswer = (now: Date, ref: string) =>
  synComment(SYN_CONV_OTHER, "syn-cmt-other-0001", SYN_OWNER.userId, minutesBefore(now, 25), `${ref}\nDue: 2027-02-01`);

export function harborOpening(now: Date): ConnectorComment[] {
  return [synComment(SYN_CONV_HARBOR, "syn-cmt-harbor-0001", SYN_OWNER.userId, minutesBefore(now, 40), [
    "@Tyrone create a quote",
    "Customer: Harbor Light Running Co",
    "Contact: Riley Placeholder",
    "Style: BC3001",
    "Description: Bella+Canvas 3001 tee",
    "Color: Heather Navy",
    "Qty: 40",
    "Decoration: Front, Screen print, 2 colors",
    "Due: 2026-12-30",
  ].join("\n"))];
}

export const harborSizes = (now: Date, ref: string) =>
  synComment(SYN_CONV_HARBOR, "syn-cmt-harbor-0002", SYN_OWNER.userId, minutesBefore(now, 20), `${ref}\nSizes: S 8, M 14, L 12, XL 6`);

/** A conversation without the TyroneQuote label: only an @Tyrone note from a teammate. */
export function labelOnly(now: Date): ConnectorComment[] {
  return [synComment(SYN_CONV_LABEL_ONLY, "syn-cmt-label-0001", SYN_TEAMMATE_ID, minutesBefore(now, 15), "Labeled @Tyrone for later.", "Andrew")];
}

export interface DemoStep {
  label: string;
  outcome: IntakeOutcome["outcome"] | CommentResult["outcome"] | "ignored";
  reference: string | null;
  status: string | null;
  draftId: string | null;
  draftAction: string;
  detail?: string;
}

/** Runs the assistant-side and Missive-comment steps. Hub approvals are left to a signed-in admin. */
export async function runSyntheticDemo(service: IntakeService, actor: string, now: Date = new Date()): Promise<DemoStep[]> {
  const steps: DemoStep[] = [];
  const record = (label: string, r: IntakeOutcome) => {
    steps.push({ label, outcome: r.outcome, reference: r.intake.reference, status: r.intake.status, draftId: r.intake.draftId, draftAction: r.draftAction });
    return r;
  };
  // Synthetic stand-in for "the TyroneQuote label was seen": ISC and Harbor carry it; the label-only conversation does not.
  const check = async (label: string, conversationId: string, comments: ConnectorComment[]) => {
    const labeled = conversationId === SYN_CONV_ISC || conversationId === SYN_CONV_HARBOR;
    const result = await processConversation({ service, conversationId, comments, owner: SYN_OWNER, verificationMethod: "synthetic_connector", actor, now, earliest: new Date(0), labeled });
    for (const r of result.results) {
      steps.push({
        label: `${label} · comment ${r.commentId}`,
        outcome: r.decision === "ignored" ? "ignored" : r.outcome,
        reference: r.intakeReference,
        status: null,
        draftId: null,
        draftAction: r.draftAction ?? "none",
        detail: r.reason ?? r.message ?? undefined,
      });
    }
    return result;
  };

  const voice = record("Voice request (missing size breakdown)", await service.submit(DEMO_VOICE_NEW, actor));
  record("Same voice request handed in again", await service.submit(DEMO_VOICE_NEW, actor));
  record("Tyler's answer: size breakdown", await service.answer(DEMO_VOICE_NEW_ANSWER(voice.intake.reference), actor));
  record("Same answer replayed", await service.answer(DEMO_VOICE_NEW_ANSWER(voice.intake.reference), actor));
  record("Second answer: new due date (and permission-like text)", await service.answer(DEMO_VOICE_NEW_ANSWER_2(voice.intake.reference), actor));

  const label = await check("Missive: label-only conversation", SYN_CONV_LABEL_ONLY, labelOnly(now));
  void label;
  const isc1 = await check("Missive: ISC futsal conversation", SYN_CONV_ISC, iscOpening(now));
  const iscRef = isc1.results.find((r) => r.decision === "request")?.intakeReference;
  if (iscRef) {
    await check("Missive: ISC futsal, owner answer", SYN_CONV_ISC, [...iscOpening(now), iscAnswer1(now, iscRef)]);
    await check("Missive: answer posted in a different conversation", SYN_CONV_OTHER, [mismatchedThreadAnswer(now, iscRef)]);
  }
  const harbor1 = await check("Missive: Harbor Light conversation", SYN_CONV_HARBOR, harborOpening(now));
  const harborRef = harbor1.results.find((r) => r.decision === "request")?.intakeReference;
  if (harborRef) await check("Missive: Harbor Light, size breakdown", SYN_CONV_HARBOR, [...harborOpening(now), harborSizes(now, harborRef)]);

  record("Voice: ISC futsal game jerseys, identical", await service.submit(DEMO_VOICE_JERSEY, actor));
  return steps;
}
