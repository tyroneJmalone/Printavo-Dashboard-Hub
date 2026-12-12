import { Router, type IRouter, type Request, type Response } from "express";
import { MintAskError, confirmAnswers, currentAnswers, findByToken } from "../lib/mintAsk/service";
import { formPage, messagePage, readSelection, reviewPage } from "../lib/mintAsk/responsePage";
import { QUESTION_KEYS, type QuestionKey, type SampleOrder } from "../lib/mintAsk/questions";

/**
 * PUBLIC Mint Ask response page (no login; the unguessable link is the
 * credential). DEVELOPMENT ONLY — 404 in the published Hub.
 * GET never writes anything (safe for link previews and mail scanners);
 * answers are stored only by the explicit POST from the review step.
 */
const router: IRouter = Router();
const hits = new Map<string, number[]>();
function allow(key: string, limit: number, windowMs = 60_000): boolean {
  const now = Date.now();
  if (hits.size > 5_000) for (const [k, arr] of hits) if (arr.every((t) => now - t >= windowMs)) hits.delete(k);
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= limit) { hits.set(key, recent); return false; }
  recent.push(now); hits.set(key, recent); return true;
}

router.use("/mint-ask/r", (req, res, next) => {
  if (process.env.REPLIT_DEPLOYMENT === "1") { res.status(404).json({ error: "Not found" }); return; }
  res.set({
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
  });
  next();
});

function html(res: Response, status: number, body: string) {
  res.status(status).type("html").send(body);
}

function failure(res: Response, err: unknown, req: Request) {
  if (err instanceof MintAskError) {
    if (err.code === "expired") return html(res, 410, messagePage("This link has expired", "Reply to the email you received and we'll send you a fresh link."));
    if (err.code === "not_found") return html(res, 404, messagePage("Link not found", "Please use the button in your email, or reply to it and we'll help."));
  }
  req.log.error({ err }, "mint ask public page failed");
  return html(res, 500, messagePage("Something went wrong", "Your answers were not saved. Please try again in a minute."));
}

function asCurrent(rows: Awaited<ReturnType<typeof currentAnswers>>) {
  const out: Partial<Record<QuestionKey, { value: string; confirmedAt: Date }>> = {};
  for (const k of QUESTION_KEYS) if (rows[k]) out[k] = { value: rows[k]!.value, confirmedAt: rows[k]!.confirmedAt };
  return out;
}

router.get("/mint-ask/r/:token", async (req, res) => {
  if (!allow(`g:${req.ip}`, 90)) return html(res, 429, messagePage("Too many requests", "Please wait a minute and try again."));
  try {
    const token = req.params.token;
    const request = await findByToken(token);
    const current = asCurrent(await currentAnswers(request.id));
    const q = req.query as Record<string, unknown>;
    const { selection, rawDate } = readSelection(q);
    const action = `${req.baseUrl}/mint-ask/r/${token}`;
    const sample = request.sample as SampleOrder;
    if (q.step === "review") {
      return html(res, 200, reviewPage({ action, confirmAction: `${action}/confirm`, reference: request.reference, sample, current, selection, rawDate }));
    }
    const saved = typeof q.saved === "string"
      ? q.saved.split(",").filter((k): k is QuestionKey => (QUESTION_KEYS as string[]).includes(k))
      : undefined;
    return html(res, 200, formPage({ action, reference: request.reference, sample, current, selection, rawDate, saved, focus: typeof q.focus === "string" ? q.focus : null }));
  } catch (err) {
    return failure(res, err, req);
  }
});

router.post("/mint-ask/r/:token/confirm", async (req, res) => {
  if (!allow(`p:${req.ip}`, 20)) return html(res, 429, messagePage("Too many requests", "Please wait a minute and try again. Your answers were not saved."));
  const body = (req.body ?? {}) as Record<string, unknown>;
  const token = req.params.token;
  const action = `${req.baseUrl}/mint-ask/r/${token}`;
  // Explicit confirmation only: the review step's button sends confirm=yes.
  if (body.confirm !== "yes") { res.redirect(303, action); return; }
  try {
    const { selection } = readSelection(body);
    const { saved } = await confirmAnswers(token, selection);
    req.log.info({ saved }, "mint ask answers confirmed");
    res.redirect(303, `${action}?saved=${saved.join(",")}`);
  } catch (err) {
    if (err instanceof MintAskError && err.code === "invalid") { res.redirect(303, `${action}?step=review`); return; }
    return failure(res, err, req);
  }
});

export default router;
