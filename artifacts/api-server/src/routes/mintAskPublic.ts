import { Router, type IRouter, type Request, type Response } from "express";
import { MintAskError, confirmAnswers, currentAnswers, findByToken } from "../lib/mintAsk/service";
import { formPage, messagePage, readSelection, tapPage } from "../lib/mintAsk/responsePage";
import { ensureMintAskWatcher } from "../lib/mintAsk/notify";
import { QUESTION_KEYS, dateProblem, type QuestionKey, type SampleOrder } from "../lib/mintAsk/questions";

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
    const action = `${req.baseUrl}/mint-ask/r/${token}`;
    const saved = typeof q.saved === "string"
      ? q.saved.split(",").filter((k): k is QuestionKey => (QUESTION_KEYS as string[]).includes(k))
      : undefined;
    const rawDate = typeof q.d === "string" ? q.d.slice(0, 20) : null;
    return html(res, 200, formPage({
      action, answerAction: `${action}/answer`, reference: request.reference, sample: request.sample as SampleOrder, current,
      saved, via: typeof q.via === "string" ? q.via : null,
      dateError: q.err === "date" ? dateProblem(rawDate || "x") ?? "Please choose a valid date." : null, rawDate,
    }));
  } catch (err) {
    return failure(res, err, req);
  }
});

/** One-tap email link: shows a page that saves via POST (GET itself never writes). */
router.get("/mint-ask/r/:token/tap", async (req, res) => {
  if (!allow(`g:${req.ip}`, 90)) return html(res, 429, messagePage("Too many requests", "Please wait a minute and try again."));
  try {
    const token = req.params.token;
    const request = await findByToken(token);
    const action = `${req.baseUrl}/mint-ask/r/${token}`;
    const { selection } = readSelection(req.query as Record<string, unknown>);
    const key = QUESTION_KEYS.find((k) => selection[k]);
    if (!key) {
      // e.g. a date button in an older email that's now earlier than we can promise.
      const rawDate = typeof req.query.date === "string" ? req.query.date.slice(0, 20) : null;
      res.redirect(303, rawDate ? `${action}?err=date&d=${encodeURIComponent(rawDate)}#date` : action);
      return;
    }
    return html(res, 200, tapPage({ answerAction: `${action}/answer`, reference: request.reference, key, value: selection[key]! }));
  } catch (err) {
    return failure(res, err, req);
  }
});

router.post("/mint-ask/r/:token/answer", async (req, res) => {
  if (!allow(`p:${req.ip}`, 30)) return html(res, 429, messagePage("Too many requests", "Please wait a minute and try again. Your answer was not saved."));
  const body = (req.body ?? {}) as Record<string, unknown>;
  const token = req.params.token;
  const action = `${req.baseUrl}/mint-ask/r/${token}`;
  if (body.confirm !== "yes") { res.redirect(303, action); return; }
  const source = body.source === "tap" ? "tap" : "page";
  try {
    const { selection, rawDate } = readSelection(body);
    if (!Object.keys(selection).length) {
      if (rawDate !== undefined) { res.redirect(303, `${action}?err=date&d=${encodeURIComponent(rawDate.slice(0, 20))}#date`); return; }
      res.redirect(303, action); return;
    }
    const { saved } = await confirmAnswers(token, selection, source);
    req.log.info({ saved, source }, "mint ask answer saved");
    ensureMintAskWatcher();
    res.redirect(303, `${action}?saved=${saved.join(",")}${source === "tap" ? "&via=tap" : ""}`);
  } catch (err) {
    return failure(res, err, req);
  }
});

/** Links/forms from the first pilot email version: send them to the page. */
router.post("/mint-ask/r/:token/confirm", (req, res) => {
  res.redirect(303, `${req.baseUrl}/mint-ask/r/${req.params.token}`);
});

export default router;
