import { randomBytes, randomUUID } from "node:crypto";
import {
  buildClarificationPreview,
  buildDraftData,
  deriveShortJobName,
  emptyRequest,
  evaluate,
  mergeRequest,
  permissionLikePhrases,
} from "./evaluate";
import {
  IntakeError,
  type AnswerIntakeInput,
  type IntakeFields,
  type IntakeRecord,
  type IntakeRequest,
  type IntakeStore,
  type IntakeTx,
  type MissingItem,
  type ReferencePort,
  type SourceVerification,
  type SubmitIntakeInput,
} from "./types";

/**
 * Quote intake orchestration. Each call is one serialized unit of work keyed
 * by the source (or intake), so concurrent replays of the same request or
 * answer cannot create a second intake, a second draft, or apply twice.
 */
export interface IntakeServiceDeps {
  store: IntakeStore;
  reference: ReferencePort;
  now?: () => Date;
  newId?: () => string;
  newReference?: () => string;
}

export type IntakeOutcome = {
  outcome: "created" | "duplicate" | "answer_applied" | "answer_duplicate" | "answer_not_merged";
  intake: IntakeRecord;
  draftAction: "none" | "created" | "updated" | "not_merged_human_edited" | "not_merged_locked";
};

function pickFields(input: SubmitIntakeInput | AnswerIntakeInput): IntakeFields {
  const { shortJobName, customer, contact, garments, decorations, dueDate, reorder, referenceText } = input;
  return { shortJobName, customer, contact, garments, decorations, dueDate, reorder, referenceText };
}

export function createIntakeService(deps: IntakeServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const newReference = deps.newReference ?? (() => `QI-${randomBytes(3).toString("hex").toUpperCase()}`);

  /** Re-evaluates gaps, refreshes the preview and hands off to AI Quote Drafts when complete. */
  async function settle(
    tx: IntakeTx,
    record: IntakeRecord,
    actor: string,
    messageRef: string | null,
  ): Promise<{ record: IntakeRecord; draftAction: IntakeOutcome["draftAction"] }> {
    const request = record.request;
    const customers = await deps.reference.findCustomers(request.customer.name, request.customer.customerId);
    const exact = customers.filter((c) => c.exact);
    const priorJobs =
      request.reorder.isReorder && request.reorder.priorJobRef && exact.length === 1
        ? await deps.reference.findPriorJobs(exact[0]!.customerId, request.reorder.priorJobRef)
        : null;
    const evaluation = evaluate(request, customers, priorJobs);
    const missing: MissingItem[] = [...evaluation.missing];

    // A Hub approval stays valid only for the exact customer, prior job and changes it was given for.
    let approval = record.approval;
    if (approval && approval.fingerprint !== evaluation.reorder?.fingerprint) approval = null;
    if (request.reorder.isReorder && missing.length === 0 && !approval && evaluation.reorder?.selected && evaluation.customer) {
      missing.push({
        code: "approval",
        message: `Approve the exact customer (${evaluation.customer.name}) and prior job (${evaluation.reorder.selected.jobId}, ${evaluation.reorder.selected.title}) in the Hub.`,
        answerableByEmail: false,
      });
    }

    const next: IntakeRecord = {
      ...record,
      missing,
      reorder: evaluation.reorder,
      approval,
      shortJobName: record.shortJobName,
    };
    next.status = missing.some((m) => m.answerableByEmail)
      ? "needs_info"
      : missing.length > 0
        ? "awaiting_approval"
        : "handed_off";
    next.clarificationPreview = next.status === "handed_off" ? null : buildClarificationPreview(next, now());

    let draftAction: IntakeOutcome["draftAction"] = "none";
    if (next.status === "handed_off") {
      const customerName = evaluation.customer?.name ?? null;
      if (!next.draftId) {
        const built = buildDraftData(next, evaluation.effective, evaluation.reorder, customerName, null, newId, evaluation.printNotes);
        const draft = await tx.createDraft({ ...built, createdByEmail: next.submittedBy });
        next.draftId = draft.id;
        next.draftRevision = draft.revision;
        draftAction = "created";
        await tx.addEvent(next.id, { kind: "draft_created", messageRef: null, actor, detail: { draftId: draft.id, cause: messageRef } });
      } else {
        const current = await tx.getDraft(next.draftId);
        if (!current || current.status !== "draft") {
          draftAction = "not_merged_locked";
        } else if (current.revision !== next.draftRevision) {
          draftAction = "not_merged_human_edited";
        } else {
          const built = buildDraftData(next, evaluation.effective, evaluation.reorder, customerName, null, newId, evaluation.printNotes);
          const updated = await tx.updateDraftIfRevision(next.draftId, current.revision, built.prompt, built.draft);
          if (updated) {
            next.draftRevision = updated.revision;
            draftAction = "updated";
            await tx.addEvent(next.id, { kind: "draft_updated", messageRef: null, actor, detail: { draftId: updated.id, revision: updated.revision, cause: messageRef } });
          } else {
            draftAction = "not_merged_human_edited";
          }
        }
        if (draftAction.startsWith("not_merged")) {
          await tx.addEvent(next.id, {
            kind: "answer_not_merged",
            messageRef: null,
            actor,
            detail: {
              cause: messageRef,
              reason: draftAction === "not_merged_locked"
                ? "The draft is no longer editable (Printavo creation started or finished). The answer is kept on the intake only."
                : "Someone edited the draft in the Hub after the intake wrote it. The answer is kept on the intake; apply it by hand so no human edit is overwritten.",
            },
          });
        }
      }
    }
    return { record: next, draftAction };
  }

  async function noticeIfPermissionLike(tx: IntakeTx, intakeId: string, text: string | undefined, actor: string, ref: string) {
    const phrases = permissionLikePhrases(text);
    if (phrases.length === 0) return;
    await tx.addEvent(intakeId, {
      kind: "reference_only_notice",
      messageRef: null,
      actor,
      detail: { ref, phrases, note: "Email or reply text is reference only. Nothing was approved, sent, or created because of it." },
    });
  }

  return {
    /**
     * Missive comment sources need `verification`: the core never trusts an
     * unverified comment id. Voice sources ignore it.
     */
    async submit(input: SubmitIntakeInput, actor: string, verification?: SourceVerification): Promise<IntakeOutcome> {
      const sourceRef = input.source.kind === "voice" ? input.source.requestRef : input.source.conversationId;
      const messageRef = input.source.kind === "voice" ? input.source.requestRef : input.source.commentId;
      if (input.source.kind === "missive_comment") {
        if (!verification || verification.commentId !== input.source.commentId) {
          throw new IntakeError("invalid", "A Missive request needs a verified owner comment. Nothing was created.");
        }
      }
      return deps.store.run(`source:${input.source.kind}:${sourceRef}`, async (tx) => {
        const existing = await tx.findBySource(input.source.kind, sourceRef);
        if (existing) {
          // Exact replay of the comment/voice ref that created it: nothing to record.
          if (await tx.hasEvent(existing.id, messageRef)) {
            return { outcome: "duplicate", intake: existing, draftAction: "none" };
          }
          // Keyed by the new ref, so replaying this same hand-in later records nothing more.
          await tx.addEvent(existing.id, { kind: "duplicate_ignored", messageRef, actor, detail: { messageRef, note: "Same source already has an open request; nothing new was created." } });
          return { outcome: "duplicate", intake: existing, draftAction: "none" };
        }
        const fields = pickFields(input);
        const request: IntakeRequest = mergeRequest(emptyRequest(), fields, messageRef);
        const inserted = await tx.insert({
          reference: newReference(),
          sourceKind: input.source.kind,
          sourceRef,
          threadRef: input.source.kind === "missive_comment" ? input.source.conversationId : null,
          synthetic: input.synthetic,
          status: "needs_info",
          shortJobName: fields.shortJobName ? fields.shortJobName : deriveShortJobName(request, null),
          request,
          missing: [],
          reorder: null,
          approval: null,
          clarificationPreview: null,
          draftId: null,
          draftRevision: null,
          revision: 1,
          submittedBy: actor,
        });
        await tx.addEvent(inserted.id, {
          kind: "submitted",
          messageRef,
          actor,
          detail: { sourceKind: input.source.kind, ...(verification ? { verification } : {}) },
        });
        await noticeIfPermissionLike(tx, inserted.id, input.referenceText, actor, messageRef);
        const settled = await settle(tx, inserted, actor, messageRef);
        const saved = await tx.update(settled.record);
        return { outcome: "created", intake: saved, draftAction: settled.draftAction };
      });
    },

    async answer(input: AnswerIntakeInput, actor: string, verification?: SourceVerification): Promise<IntakeOutcome> {
      return deps.store.run(`intake:${input.intakeReference}`, async (tx) => {
        const record = await tx.findByReference(input.intakeReference);
        if (!record) throw new IntakeError("not_found", `No quote intake ${input.intakeReference}.`);
        if (input.synthetic !== record.synthetic) throw new IntakeError("invalid", "Synthetic answers can only update synthetic requests.");
        if (record.sourceKind === "missive_comment") {
          // Answers to a Missive request must be the verified owner's own comment in the same conversation.
          if (!verification || verification.commentId !== input.answerRef) {
            throw new IntakeError("invalid", `Answers to ${record.reference} must be the verified owner's comment in the same Missive conversation. Nothing was applied.`);
          }
          if (!input.threadRef || input.threadRef !== record.threadRef) {
            throw new IntakeError("conflict", `This answer came from a different conversation than ${record.reference}. It was not applied.`);
          }
        }
        if (await tx.hasEvent(record.id, input.answerRef)) {
          return { outcome: "answer_duplicate", intake: record, draftAction: "none" };
        }
        let threadRef = record.threadRef;
        if (input.threadRef) {
          if (threadRef && threadRef !== input.threadRef) {
            throw new IntakeError("conflict", `This answer came from a different email thread than ${record.reference}. It was not applied.`);
          }
          threadRef = input.threadRef;
        }
        const claimed = await tx.addEvent(record.id, {
          kind: "answer_applied",
          messageRef: input.answerRef,
          actor,
          detail: {
            threadRef: input.threadRef ?? null,
            fields: Object.keys(pickFields(input)).filter((k) => (pickFields(input) as Record<string, unknown>)[k] !== undefined),
            ...(verification ? { verification } : {}),
          },
        });
        if (!claimed) return { outcome: "answer_duplicate", intake: record, draftAction: "none" };
        await noticeIfPermissionLike(tx, record.id, input.referenceText, actor, input.answerRef);
        const fields = pickFields(input);
        const merged: IntakeRecord = {
          ...record,
          threadRef,
          request: mergeRequest(record.request, fields, input.answerRef),
          shortJobName: fields.shortJobName ?? record.shortJobName,
          revision: record.revision + 1,
        };
        const settled = await settle(tx, merged, actor, input.answerRef);
        const saved = await tx.update(settled.record);
        return {
          outcome: settled.draftAction.startsWith("not_merged") ? "answer_not_merged" : "answer_applied",
          intake: saved,
          draftAction: settled.draftAction,
        };
      });
    },

    /** Hub-only approval of the exact customer and prior job. Never reachable from email or the assistant tools. */
    async approveReorder(
      id: string,
      input: { revision: number; customerId: string; priorJobId: string; fingerprint: string },
      staffEmail: string,
    ): Promise<IntakeOutcome> {
      return deps.store.run(`intake-id:${id}`, async (tx) => {
        const record = await tx.findById(id);
        if (!record) throw new IntakeError("not_found", "Quote intake not found.");
        if (record.revision !== input.revision) throw new IntakeError("conflict", "This request changed after you opened it. Reload and review it again.");
        if (record.status !== "awaiting_approval" || !record.reorder?.selected || !record.reorder.fingerprint) {
          throw new IntakeError("invalid", "This request is not waiting for a reorder approval.");
        }
        if (
          record.reorder.selected.customerId !== input.customerId ||
          record.reorder.selected.jobId !== input.priorJobId ||
          record.reorder.fingerprint !== input.fingerprint
        ) {
          throw new IntakeError("conflict", "The customer, prior job or changes differ from what you reviewed. Reload first.");
        }
        const approved: IntakeRecord = {
          ...record,
          approval: {
            approvedBy: staffEmail,
            approvedAt: now().toISOString(),
            customerId: input.customerId,
            priorJobId: input.priorJobId,
            fingerprint: input.fingerprint,
          },
          revision: record.revision + 1,
        };
        await tx.addEvent(record.id, { kind: "approved", messageRef: null, actor: staffEmail, detail: { customerId: input.customerId, priorJobId: input.priorJobId } });
        const settled = await settle(tx, approved, staffEmail, null);
        const saved = await tx.update(settled.record);
        return { outcome: "answer_applied", intake: saved, draftAction: settled.draftAction };
      });
    },

    list: (limit = 50) => deps.store.list(limit),
    get: (id: string) => deps.store.get(id),
  };
}

export type IntakeService = ReturnType<typeof createIntakeService>;
