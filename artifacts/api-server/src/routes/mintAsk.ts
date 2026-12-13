import { Router, type IRouter, type Response } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { MintAskError, createTestRequest, getRequest, listForAdmin, rotateLink } from "../lib/mintAsk/service";
import { TEST_RECIPIENT, checkDelivery, responseUrl, sendTestEmail } from "../lib/mintAsk/send";
import { getMintAskSender, setMintAskSender } from "../lib/mintAsk/sender";
import { buildEmail } from "../lib/mintAsk/emailHtml";
import { QUESTION_KEYS, type QuestionKey, type SampleOrder } from "../lib/mintAsk/questions";
import { checkDueReplies, reviewReplyAnswer } from "../lib/mintAsk/replies";
import { ensureMintAskWatcher } from "../lib/mintAsk/notify";

/**
 * Mint Ask admin (development only, admin only, synthetic data only).
 * Create sample records, preview the email HTML, send ONE internal test
 * email per record to the fixed internal recipient, and see responses.
 */
const router: IRouter = Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use("/mint-ask/admin", (req, res, next) => {
  if (process.env.REPLIT_DEPLOYMENT === "1") { res.status(404).json({ error: "Not found" }); return; }
  next();
}, requireAdmin);

function fail(res: Response, err: unknown, log: (o: object, m: string) => void) {
  if (err instanceof MintAskError) {
    res.status(err.code === "not_found" ? 404 : err.code === "conflict" ? 409 : 400).json({ error: err.message });
    return;
  }
  log({ err }, "mint ask admin failed");
  res.status(500).json({ error: "Request failed" });
}

router.get("/mint-ask/admin/requests", async (req, res) => {
  try {
    // Throttled (≤ once a minute per record) read of customer replies in Missive.
    await checkDueReplies(req.query.checkReplies === "1").catch((err) => req.log.warn({ err }, "mint ask reply check failed"));
    ensureMintAskWatcher();
    const sender = await getMintAskSender();
    res.json({ records: await listForAdmin(), sender: sender.address, senderName: sender.name, recipient: TEST_RECIPIENT });
  } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

router.post("/mint-ask/admin/requests", async (req, res) => {
  try {
    const { request, token } = await createTestRequest(req.staff?.email ?? "admin");
    res.status(201).json({ id: request.id, reference: request.reference, responseUrl: responseUrl(token) });
  } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

router.post("/mint-ask/admin/requests/:id/link", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const { request, token } = await rotateLink(req.params.id);
    res.json({ id: request.id, responseUrl: responseUrl(token) });
  } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

/** Email preview with a placeholder link (the real link only exists in the sent email). */
router.get("/mint-ask/admin/requests/:id/email-preview", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const r = await getRequest(req.params.id);
    if (!r) { res.status(404).json({ error: "Not found" }); return; }
    const link = typeof req.query.link === "string" && req.query.link.startsWith(responseUrl("")) ? req.query.link : `${responseUrl("PREVIEW-LINK")}`;
    const { subject, html } = buildEmail({ link, sample: r.sample as SampleOrder, reference: r.reference, expiresAt: r.expiresAt });
    res.json({ subject, html, from: r.sendFrom ?? (await getMintAskSender()).address, to: TEST_RECIPIENT });
  } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

router.post("/mint-ask/admin/requests/:id/send", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const result = await sendTestEmail(req.params.id);
    ensureMintAskWatcher();
    req.log.info({ id: req.params.id, state: result.state }, "mint ask test email");
    res.status(result.state === "sent" ? 200 : 502).json(result);
  } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

/** Mint Ask settings: the address emails are sent from. */
router.get("/mint-ask/admin/settings", async (req, res) => {
  try { res.json({ sender: await getMintAskSender() }); } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

router.put("/mint-ask/admin/settings", async (req, res) => {
  try {
    const body = (req.body ?? {}) as { sender?: { address?: unknown; name?: unknown } };
    const sender = await setMintAskSender(body.sender ?? {});
    req.log.info({ sender: sender.address, by: req.staff?.email }, "mint ask sender changed");
    res.json({ sender });
  } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

/** Ask Missive whether the accepted send actually went out. */
router.post("/mint-ask/admin/requests/:id/delivery", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) { res.status(404).json({ error: "Not found" }); return; }
  try { res.json(await checkDelivery(req.params.id)); } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

router.post("/mint-ask/admin/replies/:id/review", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) { res.status(404).json({ error: "Not found" }); return; }
  const body = (req.body ?? {}) as { questionKey?: string; action?: string; value?: string };
  const key = body.questionKey as QuestionKey;
  if (!(QUESTION_KEYS as string[]).includes(key) || (body.action !== "accept" && body.action !== "dismiss")) { res.status(400).json({ error: "Invalid review" }); return; }
  try {
    res.json(await reviewReplyAnswer(req.params.id, key, body.action, typeof body.value === "string" ? body.value : undefined));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "not_found") { res.status(404).json({ error: "Reply not found" }); return; }
    if (msg === "not_reviewable") { res.status(409).json({ error: "This answer was already reviewed." }); return; }
    if (msg.startsWith("invalid_value")) { res.status(400).json({ error: "Choose a valid answer before accepting." }); return; }
    fail(res, err, req.log.error.bind(req.log));
  }
});

export default router;
