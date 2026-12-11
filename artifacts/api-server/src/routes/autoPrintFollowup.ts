import { Router } from "express";
import { z } from "zod";
import { requireAdmin } from "../middlewares/requireStaff";
import { listFollowup, previewFollowup, confirmFollowup, reviewFollowup, verifyFollowup, resolveFollowup } from "../lib/printQueue/autoPrint/followup";

export function createAutoPrintFollowupRouter(deps = { listFollowup, previewFollowup, confirmFollowup, reviewFollowup, verifyFollowup, resolveFollowup }) {
  const router = Router();
  const root = "/print-queue/auto-print";
  router.post(`${root}/followup/:previewId/verify`, requireAdmin, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.previewId);
    const body = z.object({ jobId: z.string().uuid() }).safeParse(req.body);
    if (!id.success || !body.success) { res.status(400).json({ error: "Choose one held invoice to verify." }); return; }
    try { res.json(await deps.verifyFollowup(id.data, body.data.jobId, req.staff!.email)); }
    catch (e) { res.status(409).json({ error: e instanceof Error ? e.message : "Could not verify the held correction. Nothing was changed." }); }
  });
  router.post(`${root}/followup/verifications/:verificationId/resolve`, requireAdmin, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.verificationId);
    const body = z.object({ action: z.enum(["release", "stage"]), acknowledged: z.array(z.string().min(1).max(200)).max(500),
      note: z.string().max(500).nullish() }).safeParse(req.body);
    if (!id.success || !body.success) { res.status(400).json({ error: "Invalid resolution request." }); return; }
    try { res.json(await deps.resolveFollowup(id.data, req.staff!.email, body.data.action, body.data.acknowledged, body.data.note ?? null)); }
    catch (e) { res.status(409).json({ error: e instanceof Error ? e.message : "Resolution failed; verify again before any further action." }); }
  });
  router.post(`${root}/followup/:previewId/review`, requireAdmin, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.previewId);
    const body = z.object({ jobIds: z.array(z.string().uuid()).length(1) }).safeParse(req.body);
    if (!id.success || !body.success) { res.status(400).json({ error: "Choose one held invoice to review." }); return; }
    try { res.json(await deps.reviewFollowup(id.data, body.data.jobIds, req.staff!.email)); }
    catch (e) { res.status(409).json({ error: e instanceof Error ? e.message : "Could not verify the held correction." }); }
  });
  router.get(`${root}/runs/:runId/followup`, requireAdmin, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.runId);
    if (!id.success) { res.status(400).json({ error: "Invalid run" }); return; }
    res.set("Cache-Control", "private, no-store");
    res.json(await deps.listFollowup(id.data));
  });
  router.post(`${root}/runs/:runId/followup/preview`, requireAdmin, async (req, res) => {
    const input = z.object({ jobIds: z.array(z.string().uuid()).min(1).max(20).refine(a => new Set(a).size === a.length) }).safeParse(req.body);
    const id = z.string().uuid().safeParse(req.params.runId);
    if (!input.success || !id.success) { res.status(400).json({ error: "Choose 1–20 unique accepted workorders." }); return; }
    try { res.json(await deps.previewFollowup(id.data, input.data.jobIds, req.staff!.email)); }
    catch (e) { res.status(409).json({ error: e instanceof Error ? e.message : "Preview failed" }); }
  });
  router.post(`${root}/followup/:previewId/confirm`, requireAdmin, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.previewId);
    if (!id.success) { res.status(400).json({ error: "Invalid preview" }); return; }
    try { res.json(await deps.confirmFollowup(id.data, req.staff!.email, req.log)); }
    catch (e) { res.status(409).json({ error: e instanceof Error ? e.message : "Confirmation failed; review history before any further action." }); }
  });
  return router;
}
export default createAutoPrintFollowupRouter();
