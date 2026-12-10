import { Router, type IRouter, type Response } from "express";
import { z } from "zod";
import { requireAdmin } from "../middlewares/requireStaff";
import { getQuoteIntakeService, IntakeError, isQuoteIntakeEnabled } from "../lib/quoteIntake";
import { runSyntheticDemo } from "../lib/quoteIntake/syntheticDemo";
import { checkMissiveConversation, MissiveHandoffUnavailable, parseConversationId } from "../lib/quoteIntake/missiveHandoff";
import { checkReadiness, createMockQuoteWriter, reconcileLivePilot, reviewPilot, runHandoff, runLiveHandoff } from "../lib/quoteIntake/printavoHandoff";
import { createPgHandoffDeps, createPrintavoLiveWriter, createPrintavoPilotReader } from "../lib/quoteIntake/pgHandoff";
import { createBeercelonaPilot } from "../lib/quoteIntake/pilot";
import { createPgQueuePorts, queueOverview, runAllQueueChecks } from "../lib/quoteIntake/quoteQueue";
import { createResendQueueNotifier } from "../lib/quoteIntake/queueNotice";
import { createPgDirectDeps } from "../lib/quoteIntake/pgDirect";

/**
 * Quote intake review (development only, admin only, synthetic only).
 * Lives under /quote-drafts so the existing AI Quote Drafts module gate
 * applies; every path has at least two segments after /quote-drafts so it
 * never collides with /quote-drafts/:id. Nothing here sends email or calls
 * Printavo.
 */
const router: IRouter = Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use("/quote-drafts/intake", (req, res, next) => {
  if (!isQuoteIntakeEnabled()) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  next();
}, requireAdmin);

function sendError(res: Response, err: unknown, fallback: string, log: (obj: object, msg: string) => void) {
  if (err instanceof IntakeError) {
    const status = err.code === "not_found" ? 404 : err.code === "conflict" ? 409 : 400;
    res.status(status).json({ error: err.message });
    return;
  }
  log({ err }, fallback);
  res.status(500).json({ error: fallback });
}

router.get("/quote-drafts/intake/requests", async (req, res) => {
  try {
    res.json({ intakes: await getQuoteIntakeService().list(50) });
  } catch (err) {
    sendError(res, err, "Failed to load quote intake requests", req.log.error.bind(req.log));
  }
});

router.get("/quote-drafts/intake/requests/:id", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Quote intake not found" });
    return;
  }
  try {
    const found = await getQuoteIntakeService().get(req.params.id);
    if (!found) {
      res.status(404).json({ error: "Quote intake not found" });
      return;
    }
    res.json(found);
  } catch (err) {
    sendError(res, err, "Failed to load quote intake", req.log.error.bind(req.log));
  }
});

const ApproveReorderRequest = z.object({
  revision: z.number().int().min(1),
  customerId: z.string().min(1).max(60),
  priorJobId: z.string().min(1).max(60),
  fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
});

/** The only way a reorder gets approved: a signed-in admin, in the Hub. */
router.post("/quote-drafts/intake/requests/:id/approve-reorder", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Quote intake not found" });
    return;
  }
  const parsed = ApproveReorderRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Approval must include the reviewed revision, customer, prior job and changes." });
    return;
  }
  const staffEmail = req.staff?.email;
  if (!staffEmail) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }
  try {
    const result = await getQuoteIntakeService().approveReorder(req.params.id, parsed.data, staffEmail);
    res.json(result);
  } catch (err) {
    sendError(res, err, "Failed to approve the reorder", req.log.error.bind(req.log));
  }
});

/** Replays the scripted synthetic assistant hand-ins. Fixed references make re-runs show duplicates being ignored. */
router.post("/quote-drafts/intake/synthetic-demo", async (req, res) => {
  try {
    const steps = await runSyntheticDemo(getQuoteIntakeService(), `synthetic-demo:${req.staff?.email ?? "admin"}`);
    res.json({ steps });
  } catch (err) {
    sendError(res, err, "Synthetic demo failed", req.log.error.bind(req.log));
  }
});

const MissiveCheckRequest = z.object({ conversation: z.string().trim().min(1).max(500) });
const missiveChecksInFlight = new Set<string>();

/**
 * Reads ONE explicitly selected Missive conversation's recent internal
 * comments through the existing connection (GET only) and applies the
 * verified owner's eligible comments. Never scans, labels, posts or sends.
 */
router.post("/quote-drafts/intake/missive/check", async (req, res) => {
  const parsed = MissiveCheckRequest.safeParse(req.body);
  const conversationId = parsed.success ? parseConversationId(parsed.data.conversation) : null;
  if (!conversationId) {
    res.status(400).json({ error: "Paste one Missive conversation ID or a mail.missiveapp.com conversation link." });
    return;
  }
  if (!req.staff) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }
  if (missiveChecksInFlight.has(conversationId)) {
    res.status(409).json({ error: "This conversation is already being checked. Try again in a moment." });
    return;
  }
  missiveChecksInFlight.add(conversationId);
  try {
    const result = await checkMissiveConversation(getQuoteIntakeService(), req.staff, conversationId);
    req.log.info(
      { conversationId, commentsRead: result.commentsRead, applied: result.results.filter((r) => r.decision !== "ignored").length },
      "Quote intake Missive check",
    );
    res.json(result);
  } catch (err) {
    if (err instanceof MissiveHandoffUnavailable) {
      res.status(503).json({ error: err.message });
      return;
    }
    sendError(res, err, "Failed to check the Missive conversation", req.log.error.bind(req.log));
  } finally {
    missiveChecksInFlight.delete(conversationId);
  }
});

/** Voice Quote Queue: processed/held comments and the last check. Reads only the Hub database. */
router.get("/quote-drafts/intake/queue", async (req, res) => {
  try {
    const deps = createPgDirectDeps();
    res.json({ ...(await queueOverview()), blockers: createPgQueuePorts(deps).gate() });
  } catch (err) {
    sendError(res, err, "Failed to load the Voice Quote Queue", req.log.error.bind(req.log));
  }
});

/** "Check queues now": the same check of every watched conversation the 2-minute monitor runs. */
router.post("/quote-drafts/intake/queue/check", async (req, res) => {
  try {
    const results = await runAllQueueChecks(createPgDirectDeps(), createResendQueueNotifier(req.log));
    req.log.info({ results: results.map((r) => ({ queue: r.subject, ran: r.ran, commentsRead: r.commentsRead, processed: r.processed })) }, "Quote queue manual check");
    res.json({
      ran: results.some((r) => r.ran),
      message: results.map((r) => `${r.subject}: ${r.message}`).join(" "),
      commentsRead: results.reduce((n, r) => n + r.commentsRead, 0),
      processed: results.flatMap((r) => r.processed),
      queues: results,
    });
  } catch (err) {
    sendError(res, err, "The Voice Quote Queue check failed", req.log.error.bind(req.log));
  }
});

/**
 * Printavo handoff readiness. Reads only: the intake, the draft, the Printavo
 * mirror, vendor pricing and Printavo matrices/products (the same reads
 * CONFIRM QUOTE makes). Never writes to Printavo.
 */
/** ISO 8601 date-time with an explicit offset, e.g. 2026-12-10T17:00:00-05:00. */
const ProductionDueAt = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/).refine((v) => !Number.isNaN(Date.parse(v)));

router.get("/quote-drafts/intake/requests/:id/printavo-handoff", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Quote intake not found" });
    return;
  }
  // Optional preview-only production due time (not stored; the review stores it).
  const raw = typeof req.query.productionDueAt === "string" ? req.query.productionDueAt : undefined;
  const override = raw === undefined ? undefined : ProductionDueAt.safeParse(raw);
  if (override && !override.success) {
    res.status(400).json({ error: "Production due time must look like 2026-12-10T17:00:00-05:00." });
    return;
  }
  try {
    const { readiness } = await checkReadiness(createPgHandoffDeps(), req.params.id, undefined, "live", override?.data);
    res.json(readiness);
  } catch (err) {
    sendError(res, err, "Failed to check the Printavo handoff", req.log.error.bind(req.log));
  }
});

const MockHandoffRequest = z.object({ confirmation: z.string().max(40), revision: z.number().int().min(1) });

/**
 * MOCK write only: runs every check, builds the exact quoteCreate request and
 * hands it to a mock writer. Nothing reaches Printavo. There is no live route.
 */
router.post("/quote-drafts/intake/requests/:id/printavo-handoff/mock", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Quote intake not found" });
    return;
  }
  const parsed = MockHandoffRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Include the reviewed draft revision and the confirmation phrase." });
    return;
  }
  if (!req.staff?.email) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }
  try {
    const result = await runHandoff(createPgHandoffDeps(), createMockQuoteWriter("succeed"), req.params.id, {
      confirmation: parsed.data.confirmation, expectedRevision: parsed.data.revision, actor: req.staff.email,
    });
    res.json(result);
  } catch (err) {
    sendError(res, err, "Mock Printavo handoff failed", req.log.error.bind(req.log));
  }
});

/**
 * Creates the one approved Beercelona pilot intake (idempotent). Hub database
 * only: no Printavo create, no messages.
 */
router.post("/quote-drafts/intake/pilot", async (req, res) => {
  if (!req.staff?.email) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }
  try {
    res.json(await createBeercelonaPilot(req.staff.email));
  } catch (err) {
    sendError(res, err, "Failed to create the pilot request", req.log.error.bind(req.log));
  }
});

const PilotReviewRequest = z.object({
  revision: z.number().int().min(1),
  productionDueAt: ProductionDueAt,
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  total: z.string().regex(/^\d+\.\d{2}$/),
  /** The exact request text the admin viewed; only used to explain a refusal. */
  requestPreview: z.string().max(50_000).optional(),
});

/** Admin review of the exact pilot request (digest, total, revision, production due time). Hub database only. */
router.post("/quote-drafts/intake/requests/:id/printavo-handoff/review", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Quote intake not found" });
    return;
  }
  const parsed = PilotReviewRequest.safeParse(req.body);
  if (!parsed.success || !req.staff?.email) {
    res.status(400).json({ error: "Include the revision, production due time, request digest and total you reviewed." });
    return;
  }
  try {
    res.json(await reviewPilot(createPgHandoffDeps(), req.params.id, {
      expectedRevision: parsed.data.revision, productionDueAt: parsed.data.productionDueAt,
      requestDigest: parsed.data.requestDigest, total: parsed.data.total, actor: req.staff.email,
      requestPreview: parsed.data.requestPreview,
    }));
  } catch (err) {
    // Refusals are logged with their reason so a 409/400 is diagnosable from the server log.
    if (err instanceof IntakeError) req.log.warn({ intakeId: req.params.id, code: err.code, reason: err.message.slice(0, 1000) }, "Pilot review refused");
    sendError(res, err, "Failed to record the review", req.log.error.bind(req.log));
  }
});

const LiveHandoffRequest = z.object({
  confirmation: z.string().max(60),
  revision: z.number().int().min(1),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

/**
 * The one live Printavo quote for the approved pilot. Refused unless the
 * QUOTE_INTAKE_LIVE_PILOT switch is on AND safe-state evidence is recorded in
 * code — neither is true today, so this returns 409 before any read.
 */
router.post("/quote-drafts/intake/requests/:id/printavo-handoff/live", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Quote intake not found" });
    return;
  }
  const parsed = LiveHandoffRequest.safeParse(req.body);
  if (!parsed.success || !req.staff?.email) {
    res.status(400).json({ error: "Include the reviewed revision, request digest and confirmation phrase." });
    return;
  }
  try {
    res.json(await runLiveHandoff(createPgHandoffDeps(), createPrintavoLiveWriter(), createPrintavoPilotReader(), req.params.id, {
      confirmation: parsed.data.confirmation, expectedRevision: parsed.data.revision,
      requestDigest: parsed.data.requestDigest, actor: req.staff.email,
    }));
  } catch (err) {
    sendError(res, err, "Live Printavo handoff failed", req.log.error.bind(req.log));
  }
});

/** Read-only reconciliation of an uncertain live attempt (exact customer, job name and time window only). */
router.post("/quote-drafts/intake/requests/:id/printavo-handoff/live/reconcile", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    res.status(404).json({ error: "Quote intake not found" });
    return;
  }
  if (!req.staff?.email) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }
  try {
    res.json(await reconcileLivePilot(createPgHandoffDeps(), createPrintavoPilotReader(), req.params.id, req.staff.email));
  } catch (err) {
    sendError(res, err, "Reconciliation failed", req.log.error.bind(req.log));
  }
});

export default router;
