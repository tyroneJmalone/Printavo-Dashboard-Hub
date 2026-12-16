import { test } from "node:test";
import assert from "node:assert/strict";
import { queueAlert } from "../src/lib/chipply/bulkFetchAlert";
import {
  newJob,
  processQueue,
  retry,
  result,
  type Job,
  type Store,
  type Worker,
} from "../src/lib/chipply/bulkFetch";
const store: Store = {
  id: "one",
  salesId: "123456",
  name: "School",
  uniqueId: true,
  pending: false,
  pair: false,
  email: null,
  reports: null,
};
function harness() {
  const calls: string[] = [];
  const stores = [{ ...store }, { ...store, id: "two", salesId: "234567" }];
  const job = newJob(
    { reports: true, email: true, payees: true },
    stores,
    "admin",
  );
  const worker: Worker = {
    save: async () => {},
    current: async (id) => stores.find((s) => s.id === id),
    email: async (r) => {
      calls.push("email " + r.id);
      return result("done", "found");
    },
    reports: async (r) => {
      calls.push("report " + r.id);
      stores.find((s) => s.id === r.id)!.pair = true;
      return result("done", "imported");
    },
    payees: async (r) => {
      calls.push("payee " + r.id);
      return result("review", "matches");
    },
  };
  return { calls, stores, job, worker };
}
test("source failure is isolated, retry preserves successes, payees last", async () => {
  const { calls, job, worker } = harness();
  await processQueue(job, {
    ...worker,
    email: async (r) => {
      if (r.id === "one") throw Error();
      return worker.email(r);
    },
  });
  assert.deepEqual(calls, [
    "email two",
    "report one",
    "report two",
    "payee one",
    "payee two",
  ]);
  assert.equal(retry(job, "admin"), 1);
  await processQueue(job, worker);
  assert.deepEqual(calls.slice(5), ["email one"]);
  assert.equal(job.active, false);
});
test("pause reports on budget/sign-in, skip existing, block dependent lookup only", async () => {
  const { calls, stores, job, worker } = harness();
  stores[1].pair = true;
  await processQueue(job, {
    ...worker,
    reports: async () => result("paused", "budget"),
  });
  assert.deepEqual(calls, ["email one", "email two", "payee two"]);
  assert.equal(job.items[0].payees?.state, "blocked");
  assert.equal(retry(job, "admin"), 2);
  await processQueue(job, worker);
  assert.deepEqual(calls.slice(3), ["report one", "payee one"]);
});
test("restart after import before completion checkpoint does not repeat the download", async () => {
  const { calls, job, stores, worker } = harness();
  let saved: Job = job;
  job.refresh = true;
  await assert.rejects(
    processQueue(job, {
      ...worker,
      save: async (j) => {
        if (j.items[0].reports?.state === "done") throw Error("restart");
        saved = structuredClone(j);
      },
    }),
  );
  assert.equal(saved.items[0].reports?.state, "running");
  stores[0].reports = new Date(Date.now() + 100).toISOString();
  await processQueue(saved, worker);
  assert.deepEqual(calls, [
    "email one",
    "email two",
    "report one",
    "report two",
    "payee one",
    "payee two",
  ]);
});
test("busy downloader waits; changes to Sales ID and pending email are never ignored", async () => {
  const { calls, job, stores, worker } = harness();
  stores[1].salesId = "555555";
  stores[0].pending = true;
  await processQueue(job, {
    ...worker,
    reports: async () => result("queued", "busy"),
  });
  assert.equal(job.active, true);
  await processQueue(job, worker);
  assert.deepEqual(calls, ["email one", "report one"]);
  assert.equal(job.items[0].payees?.state, "blocked");
  assert.equal(job.items[1].email?.state, "blocked");
});
test("only finished paused or blocked queues produce a count-only alert", async () => {
  const { job, worker } = harness();
  job.items[0].name = "Sensitive name";
  await processQueue(job, {
    ...worker,
    reports: async () => result("paused", "Sensitive $999"),
    save: async (checkpoint) => {
      if (checkpoint.active) assert.equal(queueAlert(checkpoint), null);
    },
  });
  const alert = queueAlert(job)!;
  assert.equal(alert.href, "/chipply");
  assert.match(alert.reason, /2 paused, 2 blocked/);
  assert.doesNotMatch(JSON.stringify(alert), /Sensitive|999|123456|admin/);
  retry(job, "admin");
  await processQueue(job, worker);
  assert.equal(queueAlert(job), null);
  job.items[0].reports = result("failed", "error");
  assert.equal(queueAlert(job), null);
  for (const state of ["paused", "blocked"] as const) {
    job.items[0].reports = result(state, "detail");
    assert.ok(queueAlert(job));
  }
});
