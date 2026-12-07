/**
 * Development-only voice-to-Hub harness for the Soccer Palooza role-play.
 *
 * Runs the SAME development path an authorized assistant would reach:
 *   1. the real context-layer HTTP doors, called WITHOUT a valid token (must 401);
 *   2. the real dispatch with callers that are not allowed (wildcard scope,
 *      external tier, no token) — all must be refused;
 *   3. the exact voice payload, validated by the tool's own schema and handed to
 *      the intake service with the development Postgres store. This step is a
 *      SIMULATED voice-to-Hub hand-in: no assistant token exists in development,
 *      so it is recorded with actor "simulated-voice:dev-harness".
 *
 * Writes only to the development database (quote intake + one AI Quote Draft,
 * plus audit rows for the refused calls). No Printavo, email, Missive or vendor
 * call is made; customer matching uses the synthetic list.
 */
import express from "express";
import type { AddressInfo } from "node:net";
import { eq, sql } from "drizzle-orm";
import { db, pool, aiQuoteDraftsTable } from "@workspace/db";
import contextDoorsRouter from "../src/routes/contextDoors";
import { executeContextTool } from "../src/lib/contextCore/dispatch";
import { internalCaller } from "../src/lib/contextCore/auth";
import { isQuoteIntakeEnabled } from "../src/lib/quoteIntake/index";
import { createIntakeService } from "../src/lib/quoteIntake/service";
import { createPgIntakeStore, intakeHoldForDraft } from "../src/lib/quoteIntake/pgStore";
import { createSyntheticReference } from "../src/lib/quoteIntake/syntheticReference";
import { toolSubmitSchema } from "../src/lib/quoteIntake/contextTools";

if (process.env.REPLIT_DEPLOYMENT === "1" || process.env.NODE_ENV === "production" || !isQuoteIntakeEnabled()) {
  throw new Error("Refusing to run: development only.");
}

/** Exactly what the voice assistant would hand in for the role-play. */
export const SOCCER_PALOOZA_VOICE = {
  synthetic: true,
  source: { kind: "voice", requestRef: "voice-soccer-palooza-20261207" },
  shortJobName: "Soccer Palooza",
  customer: { name: "Beer Salona" },
  contact: { name: "Tyler Gauthier" },
  garments: [{
    style: "ST350",
    description: "Sport-Tek ST350 shirt",
    color: "Maroon",
    totalQuantity: 100,
    sizes: [{ size: "S", quantity: 12 }, { size: "M", quantity: 12 }, { size: "L", quantity: 76 }],
  }],
  decorations: [
    { location: "Front", method: "Screen print", colorCount: 2 },
    { location: "Back", method: "Screen print", colorCount: 1 },
  ],
  dueDate: "2026-12-11",
  referenceText:
    "Voice (role-play): Soccer Palooza for Beer Salona, contact Tyler Gauthier. 100 maroon Sport-Tek ST350 shirts: 12 small, 12 medium, 76 large. Two-color front screen print, one-color back screen print. Customer due date December 11, 2026.",
} as const;

const out: Record<string, unknown> = {};
const counts = async () => (await db.execute(sql`select
  (select count(*) from quote_intake_requests)::int as intakes,
  (select count(*) from ai_quote_drafts)::int as drafts`)).rows[0] as { intakes: number; drafts: number };

async function main() {
  const start = await counts();
  out.before = start;

  // 1. Real HTTP doors without a valid token.
  const app = express();
  app.use(express.json());
  app.use("/api", contextDoorsRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const rest = (headers: Record<string, string>) =>
    fetch(`${base}/context/v1/tools/submit_quote_intake`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(SOCCER_PALOOZA_VOICE) });
  const mcp = (headers: Record<string, string>) =>
    fetch(`${base}/context/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_quote_intake", arguments: SOCCER_PALOOZA_VOICE } }),
    });
  const http = {
    restNoToken: (await rest({})).status,
    restBogusToken: (await rest({ authorization: "Bearer hubctx_not_a_real_token_000000000000" })).status,
    mcpNoToken: (await mcp({})).status,
    mcpBogusToken: (await mcp({ authorization: "Bearer hubctx_not_a_real_token_000000000000" })).status,
  };
  server.close();
  out.unauthorizedHttp = http;

  // 2. Real dispatch with callers that must not reach the tool.
  const wildcard = await executeContextTool({ caller: internalCaller(null, "harness-wildcard"), surface: "context_internal", tool: "submit_quote_intake", args: SOCCER_PALOOZA_VOICE });
  const external = await executeContextTool({
    caller: { consumerId: null, name: "harness-external", tier: "external", scopes: ["submit_quote_intake"], rateLimitPerMin: 10, staffEmail: null },
    surface: "context_internal", tool: "submit_quote_intake", args: SOCCER_PALOOZA_VOICE,
  });
  const noToken = await executeContextTool({
    caller: { consumerId: null, name: "harness-no-token", tier: "internal", scopes: ["submit_quote_intake"], rateLimitPerMin: 10, staffEmail: null },
    surface: "context_internal", tool: "submit_quote_intake", args: SOCCER_PALOOZA_VOICE,
  });
  const brief = (r: { ok: boolean } & Record<string, unknown>) =>
    r.ok ? { ok: true, data: r.data } : { ok: false, errorCode: r.errorCode, message: r.message };
  out.unauthorizedDispatch = { wildcardScope: brief(wildcard), externalTier: brief(external), internalWithoutToken: brief(noToken) };
  out.afterUnauthorized = await counts();

  // 3. Simulated voice hand-in through the tool schema + development store.
  const service = createIntakeService({ store: createPgIntakeStore(), reference: createSyntheticReference() });
  const { missiveComment: _none, ...input } = toolSubmitSchema.parse(SOCCER_PALOOZA_VOICE);
  const actor = "simulated-voice:dev-harness";
  const first = await service.submit(input, actor);
  const replay = await service.submit(toolSubmitSchema.parse(SOCCER_PALOOZA_VOICE), actor);
  const concurrent = await Promise.all([service.submit(input, actor), service.submit(input, actor)]);
  out.handIns = {
    first: { outcome: first.outcome, draftAction: first.draftAction },
    replay: { outcome: replay.outcome, draftAction: replay.draftAction, sameIntake: replay.intake.id === first.intake.id },
    concurrentReplays: concurrent.map((c) => ({ outcome: c.outcome, sameIntake: c.intake.id === first.intake.id })),
  };
  out.after = await counts();

  // Read everything back from the database.
  const saved = (await service.get(first.intake.id))!;
  const r = saved.record;
  out.intake = {
    reference: r.reference, status: r.status, synthetic: r.synthetic, sourceKind: r.sourceKind, sourceRef: r.sourceRef,
    shortJobName: r.shortJobName, missing: r.missing, request: r.request, clarificationPreview: r.clarificationPreview,
    draftId: r.draftId, draftRevision: r.draftRevision, submittedBy: r.submittedBy,
  };
  out.events = saved.events.map((e) => ({ kind: e.kind, messageRef: e.messageRef, actor: e.actor }));
  if (r.draftId) {
    const [d] = await db.select().from(aiQuoteDraftsTable).where(eq(aiQuoteDraftsTable.id, r.draftId));
    out.draft = { id: d!.id, status: d!.status, revision: d!.revision, prompt: d!.prompt, draft: d!.draft };
    out.confirmHold = await intakeHoldForDraft(r.draftId);
    const sameRequest = await db.execute(sql`select count(*)::int as n from quote_intake_requests where source_kind = 'voice' and source_ref = ${SOCCER_PALOOZA_VOICE.source.requestRef}`);
    const draftsForIntake = await db.execute(sql`select count(*)::int as n from ai_quote_drafts where draft->>'productionNote' like ${`%${r.reference}%`}`);
    out.uniqueness = { intakesForThisVoiceRef: (sameRequest.rows[0] as { n: number }).n, draftsForThisIntake: (draftsForIntake.rows[0] as { n: number }).n };
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => pool.end());
