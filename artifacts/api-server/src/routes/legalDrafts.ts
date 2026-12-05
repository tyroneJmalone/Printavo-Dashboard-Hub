import { Router, type IRouter } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { legalReviewPayload } from "../lib/legal/drafts";

/**
 * Admin review checklist for the public legal pages — development only, admin only.
 * Mounted below requireStaff (signed-out requests get 401) and only when
 * shouldMountLegalDraftPreview() is true, so the published Hub never serves it.
 * The public pages themselves are /terms and /privacy in the Hub front end.
 */
export function shouldMountLegalDraftPreview(env: Record<string, string | undefined> = process.env): boolean {
  return env.REPLIT_DEPLOYMENT !== "1" && env.NODE_ENV !== "production";
}

export function createLegalDraftsRouter(): IRouter {
  const router: IRouter = Router();
  router.get("/legal-drafts", requireAdmin, (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.json(legalReviewPayload());
  });
  return router;
}
