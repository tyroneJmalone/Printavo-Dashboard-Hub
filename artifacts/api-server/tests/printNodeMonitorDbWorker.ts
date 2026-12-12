/**
 * Child-process monitor worker used to simulate a second deployed instance
 * and an abrupt restart. It runs the real monitor against the isolated schema,
 * announces the PrintNode GET, then hangs inside the transaction until killed.
 */
import { monitorPrintNode } from "../src/lib/printQueue/autoPrint/printNodeMonitor.ts";

process.env.REPLIT_DEPLOYMENT = "1";
process.env.PRINTNODE_API_KEY = "test-only-never-real";
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  if ((init?.method ?? "GET") !== "GET") throw new Error("Worker attempted a non-GET PrintNode request");
  process.stdout.write(`FETCH ${String(url)}\n`);
  return new Promise<Response>(() => {});
}) as typeof fetch;
setInterval(() => {}, 60_000);
const log = { warn() {}, error() {}, info() {} } as never;
monitorPrintNode(log).then(
  () => { process.stdout.write("DONE\n"); process.exit(0); },
  err => { process.stderr.write(`WORKER ERROR ${err}\n`); process.exit(2); },
);
