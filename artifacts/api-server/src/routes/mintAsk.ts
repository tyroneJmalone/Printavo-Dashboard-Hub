import { Router, type IRouter, type Response } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { MintAskError, createTestRequest, getRequest, listForAdmin, rotateLink } from "../lib/mintAsk/service";
import { TEST_RECIPIENT, TEST_SENDER, responseUrl, sendTestEmail } from "../lib/mintAsk/send";
import { buildEmail } from "../lib/mintAsk/emailHtml";
import type { SampleOrder } from "../lib/mintAsk/questions";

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
    res.json({ records: await listForAdmin(), sender: TEST_SENDER.address, recipient: TEST_RECIPIENT });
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
    res.json({ subject, html, from: TEST_SENDER.address, to: TEST_RECIPIENT });
  } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

router.post("/mint-ask/admin/requests/:id/send", async (req, res) => {
  if (!UUID_RE.test(req.params.id)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const result = await sendTestEmail(req.params.id);
    req.log.info({ id: req.params.id, state: result.state }, "mint ask test email");
    res.status(result.state === "sent" ? 200 : 502).json(result);
  } catch (err) { fail(res, err, req.log.error.bind(req.log)); }
});

export default router;
