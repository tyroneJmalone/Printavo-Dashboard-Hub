import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  backgroundWorkersIsolated,
  launchBackgroundWorkers,
  DEV_WORKER_ISOLATION_FLAG,
} from "../src/lib/backgroundWorkers";

const silent = { info() {}, warn() {}, error() {} };
const FLAG = DEV_WORKER_ISOLATION_FLAG;

function starters(calls: string[]) {
  return ["sync", "file-mirror", "catalog", "swatches", "task-sync"].map((name) => ({
    name,
    start: () => { calls.push(name); },
  }));
}

test("development with flag=true starts no workers", () => {
  const calls: string[] = [];
  const r = launchBackgroundWorkers(starters(calls), silent, { NODE_ENV: "development", [FLAG]: "true" });
  assert.equal(r.isolated, true);
  assert.deepEqual(calls, []);
  assert.equal(r.skipped.length, 5);
});

test("production ignores the flag and starts every worker", () => {
  const calls: string[] = [];
  const r = launchBackgroundWorkers(starters(calls), silent, { NODE_ENV: "production", [FLAG]: "true" });
  assert.equal(r.isolated, false);
  assert.deepEqual(calls, ["sync", "file-mirror", "catalog", "swatches", "task-sync"]);
});

test("a Replit deployment ignores the flag even if NODE_ENV is not production", () => {
  assert.equal(backgroundWorkersIsolated({ NODE_ENV: "development", REPLIT_DEPLOYMENT: "1", [FLAG]: "true" }), false);
});

test("flag unset or not exactly 'true' keeps the old behavior", () => {
  for (const v of [undefined, "", "false", "1", "TRUE", "yes"]) {
    const calls: string[] = [];
    launchBackgroundWorkers(starters(calls), silent, { NODE_ENV: "development", [FLAG]: v });
    assert.equal(calls.length, 5, `value ${String(v)}`);
  }
});

test("one failing starter does not stop the others when not isolated", () => {
  const calls: string[] = [];
  const list = starters(calls);
  list.splice(1, 0, { name: "boom", start: () => { throw new Error("x"); } });
  const r = launchBackgroundWorkers(list, silent, { NODE_ENV: "production" });
  assert.equal(calls.length, 5);
  assert.ok(!r.started.includes("boom"));
});

test("index.ts starts every worker only through launchBackgroundWorkers", () => {
  const src = readFileSync(path.resolve(import.meta.dirname ?? ".", "../src/index.ts"), "utf8")
    .replace(/^[^\n]*\/\/[^\n]*$/gm, (l) => l.replace(/\/\/.*$/, ""));
  const listStart = src.indexOf("launchBackgroundWorkers([");
  const listEnd = src.indexOf("], logger);", listStart);
  assert.ok(listStart > 0 && listEnd > listStart, "worker list present");
  const outside = src.slice(0, listStart) + src.slice(listEnd);
  const required = [
    "startScheduler", "startPrintscopeWorker", "startSepscopeAutomation", "startFileMirror",
    "startAutoPrintScheduler", "startAutoPrintAlerts", "startCatalogScheduler",
    "startColorEvidenceWorker", "startEmailActivityScheduler", "startKnowledgeDriveScheduler",
    "refreshDueShipments", "startMintbucksPoller", "startTaskSyncPoller",
  ];
  const inside = src.slice(listStart, listEnd);
  for (const fn of required) {
    assert.ok(inside.includes(`${fn}(`), `${fn} is gated`);
    const calls = outside.match(new RegExp(`\\b${fn}\\(`, "g"));
    assert.equal(calls, null, `${fn} must not be called outside the gated list`);
  }
  assert.equal(/setInterval\(/.test(outside), false, "no ungated intervals in index.ts");
});
