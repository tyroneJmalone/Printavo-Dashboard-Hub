import { createPgIntakeStore } from "./pgStore";
import { createIntakeService, type IntakeService } from "./service";
import { createSyntheticReference } from "./syntheticReference";

/**
 * Development-only switch. Never on in a published deployment or a production
 * build, regardless of any setting.
 */
export function isQuoteIntakeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REPLIT_DEPLOYMENT !== "1" && env.NODE_ENV !== "production";
}

let service: IntakeService | null = null;

/** Synthetic reference data only in this pass; no real customer or Printavo lookups. */
export function getQuoteIntakeService(): IntakeService {
  service ??= createIntakeService({ store: createPgIntakeStore(), reference: createSyntheticReference() });
  return service;
}

export { IntakeError } from "./types";
export { intakeHoldForDraft } from "./pgStore";
