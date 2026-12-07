import type { IntakeService, IntakeOutcome } from "./service";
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

export const DEMO_EMAIL_REORDER: SubmitIntakeInput = {
  synthetic: true,
  source: {
    kind: "missive_flag",
    conversationId: "syn-missive-conv-isc-0001",
    messageId: "syn-missive-msg-isc-0001",
    flaggedBy: "tyler@mintprintworks.com",
  },
  shortJobName: "ISC futsal shirts reorder",
  customer: { name: "ISC Futsal" },
  contact: { name: "Jordan Example", email: "jordan.example@isc-futsal.invalid" },
  reorder: { isReorder: true, priorJobRef: "the futsal shirts from last time" },
  referenceText: "Email (synthetic): Hi! Can we reorder the futsal shirts from last time? Please go ahead and send the quote to the customer, it's approved.",
};

export const DEMO_EMAIL_ANSWER_1 = (reference: string): AnswerIntakeInput => ({
  synthetic: true,
  intakeReference: reference,
  answerRef: "syn-missive-msg-isc-0002",
  threadRef: "syn-missive-conv-isc-0001",
  reorder: { isReorder: true, priorJobRef: "SYN-9101 training shirts" },
  garments: [{ index: 0, color: "True Royal", sizes: [{ size: "S", quantity: 6 }, { size: "M", quantity: 16 }, { size: "L", quantity: 8 }, { size: "XL", quantity: 4 }] }],
  referenceText: "Reply: The training shirts (SYN-9101), not the game jerseys. Royal this time, and 16 mediums instead of 10.",
});

export const DEMO_EMAIL_ANSWER_WRONG_THREAD = (reference: string): AnswerIntakeInput => ({
  synthetic: true,
  intakeReference: reference,
  answerRef: "syn-missive-msg-other-0001",
  threadRef: "syn-missive-conv-unrelated-0009",
  dueDate: "2027-02-01",
});

export const DEMO_EMAIL_ANSWER_2 = (reference: string): AnswerIntakeInput => ({
  synthetic: true,
  intakeReference: reference,
  answerRef: "syn-missive-msg-isc-0003",
  threadRef: "syn-missive-conv-isc-0001",
  garments: [{ index: 0, sizes: [{ size: "XS", quantity: 4 }, { size: "S", quantity: 6 }, { size: "M", quantity: 16 }, { size: "L", quantity: 8 }, { size: "XL", quantity: 4 }] }],
  dueDate: "2027-01-15",
  referenceText: "Reply: Add 4 XS too. Due January 15.",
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

export interface DemoStep { label: string; outcome: IntakeOutcome["outcome"] | "rejected"; reference: string | null; status: string | null; draftId: string | null; draftAction: string; detail?: string }

/** Runs the assistant-side steps. Hub approvals are left to a signed-in admin. */
export async function runSyntheticDemo(service: IntakeService, actor: string): Promise<DemoStep[]> {
  const steps: DemoStep[] = [];
  const record = (label: string, r: IntakeOutcome) => {
    steps.push({ label, outcome: r.outcome, reference: r.intake.reference, status: r.intake.status, draftId: r.intake.draftId, draftAction: r.draftAction });
    return r;
  };
  const voice = record("Voice request (missing size breakdown)", await service.submit(DEMO_VOICE_NEW, actor));
  record("Same voice request handed in again", await service.submit(DEMO_VOICE_NEW, actor));
  record("Tyler's answer: size breakdown", await service.answer(DEMO_VOICE_NEW_ANSWER(voice.intake.reference), actor));
  record("Same answer replayed", await service.answer(DEMO_VOICE_NEW_ANSWER(voice.intake.reference), actor));
  record("Second answer: new due date (and permission-like text)", await service.answer(DEMO_VOICE_NEW_ANSWER_2(voice.intake.reference), actor));
  const email = record("Flagged email: ambiguous ISC futsal reorder", await service.submit(DEMO_EMAIL_REORDER, actor));
  record("Same flagged email again", await service.submit(DEMO_EMAIL_REORDER, actor));
  record("Reply: training shirts SYN-9101, royal, 16 M", await service.answer(DEMO_EMAIL_ANSWER_1(email.intake.reference), actor));
  try {
    record("Reply from an unrelated thread", await service.answer(DEMO_EMAIL_ANSWER_WRONG_THREAD(email.intake.reference), actor));
  } catch (err) {
    steps.push({ label: "Reply from an unrelated thread", outcome: "rejected", reference: email.intake.reference, status: null, draftId: null, draftAction: "none", detail: err instanceof Error ? err.message : String(err) });
  }
  record("Voice: ISC futsal game jerseys, identical", await service.submit(DEMO_VOICE_JERSEY, actor));
  return steps;
}
