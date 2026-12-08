import type { AiQuoteDraftData } from "@workspace/db";
import type { DraftSnapshot, IntakeEvent, IntakeRecord, IntakeStore, IntakeTx } from "../src/lib/quoteIntake/types";

export interface MemoryDraft { id: string; status: string; revision: number; prompt: string; draft: AiQuoteDraftData; createdByEmail: string }

/** In-memory store with the same contract as Postgres: serialized units of work, rollback on throw, unique message refs. */
export function memoryIntakeStore() {
  let intakes = new Map<string, IntakeRecord>();
  let events = new Map<string, IntakeEvent[]>();
  let drafts = new Map<string, MemoryDraft>();
  let seq = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const id = (prefix: string) => `${prefix}-${String(++seq).padStart(4, "0")}-0000-4000-8000-000000000000`.slice(0, 36);
  const clone = <T>(v: T): T => structuredClone(v);

  const tx: IntakeTx = {
    async findBySource(kind, ref) { return clone([...intakes.values()].find((r) => r.sourceKind === kind && r.sourceRef === ref) ?? null); },
    async findByReference(reference) { return clone([...intakes.values()].find((r) => r.reference === reference) ?? null); },
    async findById(rid) { return clone(intakes.get(rid) ?? null); },
    async insert(record) {
      if ([...intakes.values()].some((r) => r.sourceKind === record.sourceKind && r.sourceRef === record.sourceRef)) throw new Error("unique violation: source");
      const now = new Date().toISOString();
      const row: IntakeRecord = { ...clone(record), id: id("intake"), createdAt: now, updatedAt: now };
      intakes.set(row.id, row);
      events.set(row.id, []);
      return clone(row);
    },
    async update(record) { intakes.set(record.id, { ...clone(record), updatedAt: new Date().toISOString() }); return clone(intakes.get(record.id)!); },
    async promoteFromSynthetic(rid) { const r = intakes.get(rid); if (!r?.synthetic) return null; r.synthetic = false; return clone(r); },
    async addEvent(intakeId, event) {
      const list = events.get(intakeId)!;
      if (event.messageRef && list.some((e) => e.messageRef === event.messageRef)) return false;
      list.push({ ...clone(event), createdAt: new Date().toISOString() });
      return true;
    },
    async hasEvent(intakeId, messageRef) { return (events.get(intakeId) ?? []).some((e) => e.messageRef === messageRef); },
    async getDraft(did) { const d = drafts.get(did); return d ? { id: d.id, status: d.status, revision: d.revision } : null; },
    async createDraft(input) {
      const d: MemoryDraft = { id: id("draft"), status: "draft", revision: 1, ...clone(input) };
      drafts.set(d.id, d);
      return { id: d.id, status: d.status, revision: d.revision };
    },
    async updateDraftIfRevision(did, expected, prompt, draft): Promise<DraftSnapshot | null> {
      const d = drafts.get(did);
      if (!d || d.status !== "draft" || d.revision !== expected) return null;
      d.prompt = prompt; d.draft = clone(draft); d.revision += 1;
      return { id: d.id, status: d.status, revision: d.revision };
    },
  };

  const store: IntakeStore = {
    run(_key, fn) {
      const next = chain.then(async () => {
        const snapshot = { intakes: clone(intakes), events: clone(events), drafts: clone(drafts) };
        try {
          return await fn(tx);
        } catch (err) {
          intakes = snapshot.intakes; events = snapshot.events; drafts = snapshot.drafts;
          throw err;
        }
      });
      chain = next.catch(() => undefined);
      return next;
    },
    async list() { return [...intakes.values()].map(clone); },
    async get(rid) {
      const record = intakes.get(rid);
      if (!record) return null;
      return { record: clone(record), events: clone(events.get(rid) ?? []), draft: record.draftId ? await tx.getDraft(record.draftId) : null };
    },
  };
  return { store, intakes: () => intakes, events: () => events, drafts: () => drafts };
}
