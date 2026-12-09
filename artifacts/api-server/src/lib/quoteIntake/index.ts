import { createPgIntakeStore } from "./pgStore";
import { createIntakeService, type IntakeService } from "./service";
import { createSyntheticReference } from "./syntheticReference";
import { createPgCustomerEmailPort, lookupCustomerByEmail, mirrorCustomerById } from "./customerEmailLookup";
import type { ReferencePort } from "./types";

/**
 * Development-only switch. Never on in a published deployment or a production
 * build, regardless of any setting.
 */
export function isQuoteIntakeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REPLIT_DEPLOYMENT !== "1" && env.NODE_ENV !== "production";
}

let service: IntakeService | null = null;

/**
 * Synthetic reference data for names and prior jobs. A customer the intake
 * resolved from the exact original customer email (a real Printavo id) is
 * re-read from the Hub's Printavo mirror by id; nothing calls Printavo.
 */
export function createIntakeReference(): ReferencePort {
  const synthetic = createSyntheticReference();
  return {
    async findCustomers(name, customerId) {
      if (customerId && /^\d{1,20}$/.test(customerId)) {
        const hit = await mirrorCustomerById(customerId);
        return hit ? [{ ...hit, exact: true }] : [];
      }
      return synthetic.findCustomers(name, customerId);
    },
    findPriorJobs: (customerId, ref) => synthetic.findPriorJobs(customerId, ref),
  };
}

export function getQuoteIntakeService(): IntakeService {
  const port = createPgCustomerEmailPort();
  service ??= createIntakeService({
    store: createPgIntakeStore(),
    reference: createIntakeReference(),
    customerEmail: (email, now) => lookupCustomerByEmail(port, email, now),
  });
  return service;
}

export { IntakeError } from "./types";
export { intakeHoldForDraft } from "./pgStore";
