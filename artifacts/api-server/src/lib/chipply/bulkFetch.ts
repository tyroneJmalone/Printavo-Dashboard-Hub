import { randomUUID } from "node:crypto";
import type {
  ChipplyFetchStep as Step,
  ChipplyFetchItem as Item,
  ChipplyFetchJob,
  ChipplyFetchRequest,
  ChipplyFetchTimes,
} from "@workspace/api-zod";

export type Job = ChipplyFetchJob & { by: string };
export type Store = ChipplyFetchTimes & {
  name: string;
  salesId: string;
  uniqueId: boolean;
  pair: boolean;
  pending: boolean;
};
export type Source = "email" | "reports" | "payees";
export const sources: Source[] = ["email", "reports", "payees"];
export const result = (state: Step["state"], detail: string): Step => ({
  state,
  detail,
});
const queued = () => result("queued", "Queued");
export function newJob(
  input: ChipplyFetchRequest,
  stores: Store[],
  by: string,
): Job {
  return {
    id: randomUUID(),
    by,
    active: true,
    created: new Date().toISOString(),
    refresh: !!input.refresh,
    items: stores.map(({ id, name, salesId }) => ({
      id,
      name,
      salesId,
      ...Object.fromEntries(
        sources.filter((k) => input[k]).map((k) => [k, queued()]),
      ),
    })),
  };
}
export function retry(job: Job, by: string) {
  let count = 0;
  for (const row of job.items)
    for (const key of sources) {
      const step = row[key];
      if (step && ["failed", "paused", "blocked"].includes(step.state)) {
        row[key] = queued();
        count++;
      }
    }
  if (count) {
    job.active = true;
    job.by = by;
    job.id = randomUUID();
  }
  return count;
}
export interface Worker {
  save: (job: Job) => Promise<void>;
  current: (id: string) => Promise<Store | undefined>;
  email: (row: Item) => Promise<Step>;
  reports: (row: Item) => Promise<Step>;
  payees: (row: Item) => Promise<Step>;
}
// One worker owns a saved queue. Checkpoint before and after each external operation.
// Re-read the store even for retries: a selection never authorizes a different Sales ID.
export async function processQueue(job: Job, worker: Worker) {
  let pause: string | undefined;
  for (const key of sources) {
    for (const row of job.items) {
      const step = row[key];
      if (!step || !["queued", "running"].includes(step.state)) continue;
      const store = await worker.current(row.id);
      const stamp = key === "payees" ? null : store?.[key];
      if (
        !store ||
        !store.uniqueId ||
        !store.salesId ||
        store.salesId !== row.salesId
      )
        row[key] = result("blocked", "Missing, changed or ambiguous Sales ID");
      else if (
        (key !== "payees" &&
          !job.refresh &&
          (key === "reports" ? store.pair : !!stamp)) ||
        (stamp &&
          Date.parse(stamp) >= Date.parse(step.started ?? job.created) &&
          (key !== "reports" || store.pair))
      )
        row[key] = result("skipped", "Already fetched");
      else if (key === "reports" && pause) row[key] = result("paused", pause);
      else if (
        key === "payees" &&
        (!store.pair ||
          ["failed", "paused", "blocked"].includes(row.reports?.state ?? ""))
      )
        row[key] = result("blocked", "Needs both verified reports");
      else if (key === "payees" && store.pending)
        row[key] = result("blocked", "Review pending close email first");
      else {
        row[key] = {
          ...result("running", "Running"),
          started: step.started ?? new Date().toISOString(),
        };
        await worker.save(job);
        try {
          row[key] = await worker[key](row);
        } catch {
          row[key] = result(
            "failed",
            "Request failed. Check connection and retry.",
          );
        }
        if (row[key]?.state === "paused" && key === "reports")
          pause = row[key]?.detail;
        if (row[key]?.state === "queued") {
          await worker.save(job);
          return;
        }
      }
      await worker.save(job);
    }
  }
  job.active = false;
  await worker.save(job);
}
