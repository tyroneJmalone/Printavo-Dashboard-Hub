// Separate-process admin client for the correction DB harness. Used to race
// confirmations across processes and to be SIGKILLed mid-correction.
import { seedUpstream, up } from "./autoPrintFollowupDbUpstream";
import { confirmFollowup } from "../src/lib/printQueue/autoPrint/followup";
import { pool } from "@workspace/db";

const job = JSON.parse(process.env.FOLLOWUP_CHILD ?? "{}");
seedUpstream(job.orders);
Object.assign(up.commitMode, job.commitMode ?? {});
if (job.statusMode) up.statusMode = job.statusMode;
const log = { info() {}, warn() {}, error() {}, debug() {} } as any;
try {
  if (job.waitUntil) await new Promise(r => setTimeout(r, Math.max(0, job.waitUntil - Date.now())));
  const result = await confirmFollowup(job.previewId, job.actor, log);
  process.stdout.write(`RESULT ${JSON.stringify({ ok: true, states: result.invoices.map(i => i.state), categoryCalls: up.categoryCalls, statusCalls: up.statusCalls })}\n`);
} catch (e) {
  process.stdout.write(`RESULT ${JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })}\n`);
} finally {
  await pool.end();
}
