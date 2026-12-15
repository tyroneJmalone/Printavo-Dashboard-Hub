/**
 * Finance → Chipply Checks permissions.
 *
 * Two separate authorities:
 *  - REVIEW: see review drafts, stage, edit check details and add internal
 *    notes. This is the existing check-review permission (admin today). It is
 *    deliberately NOT a stricter edit-only role; anyone who can review can edit.
 *  - APPROVAL: approve a draft and run sandbox writes (vendor, check, reconcile).
 *
 * Both are admin-only today. Widening REVIEW to another role is a separate
 * decision and must never widen APPROVAL with it.
 */
import type { NextFunction, Request, Response } from "express";

export const CHECK_REVIEW_ROLES: ReadonlySet<string> = new Set(["admin"]);
export const CHECK_APPROVAL_ROLES: ReadonlySet<string> = new Set(["admin"]);

type Who = { role?: string | null } | null | undefined;
export const canReviewChecks = (staff: Who) => !!staff?.role && CHECK_REVIEW_ROLES.has(staff.role);
export const canApproveChecks = (staff: Who) => !!staff?.role && CHECK_APPROVAL_ROLES.has(staff.role) && canReviewChecks(staff);

export type CheckPermission = "review" | "approval";

/** Which authority each POST action needs. The router registers actions from this table. */
export const CHECK_ACTION_PERMISSION = {
  stage: "review",
  edit: "review",
  notes: "review",
  approve: "approval",
  /** Choosing an existing QuickBooks vendor (or confirming a new one) decides who gets paid. */
  vendor_choice: "approval",
  /** Reads QuickBooks check history (admin-only data) to suggest a payee when Chipply lists none. */
  payee_lookup: "approval",
  /** Picking a payee from that history decides who gets paid. */
  payee_choice: "approval",
  confirm: "approval",
  vendor: "approval",
  check: "approval",
  reconcile: "approval",
} as const satisfies Record<string, CheckPermission>;
export type CheckAction = keyof typeof CHECK_ACTION_PERMISSION;

/** Batches: viewing results is review; submitting approved drafts to QuickBooks is approval. */
export const CHECK_BATCH_PERMISSION = { view: "review", submit: "approval" } as const satisfies Record<string, CheckPermission>;

export function requireCheckPermission(permission: CheckPermission) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const staff = (req as Request & { staff?: Who }).staff;
    const ok = permission === "review" ? canReviewChecks(staff) : canApproveChecks(staff);
    if (!ok) {
      res.status(403).json({ error: permission === "review" ? "Check review access required" : "Check approval access required", code: `missing_check_${permission}` });
      return;
    }
    next();
  };
}
