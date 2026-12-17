import { QuickBooksProductionError, type ProductionService } from "../../quickbooks/production";
import { createQuickBooksChecksProvider } from "./quickbooksProvider";
import { ProviderUncertainError, type ChecksProvider } from "./types";

/**
 * Finance → Chipply Checks provider for the connected LIVE QuickBooks company.
 *
 * Only constructed in the published Hub (see routes/financeChipplyChecks.ts):
 * the production connection itself reports disabled outside REPLIT_DEPLOYMENT=1,
 * and every POST is refused by the production allowlist unless the separate
 * CHIPPLY_CHECKS_PRODUCTION_WRITES switch is on. Same mapping and the same
 * create-only allowlist as the sandbox provider.
 */
export function createQuickBooksProductionProvider(service: ProductionService, opts: { writesEnabled: boolean }): ChecksProvider {
  const client = service.checksAccounting({ writesEnabled: opts.writesEnabled });
  return createQuickBooksChecksProvider({
    mode: "production",
    async request(method, path, body) {
      try { return await client.request(method, path, body); }
      catch (e) {
        if (e instanceof QuickBooksProductionError && e.code === "write_uncertain") throw new ProviderUncertainError(e.message, e.intuitTid);
        throw e;
      }
    },
    readError: (status) => new QuickBooksProductionError("read_failed",
      status === 413 ? "Too many QuickBooks records to verify in one read; nothing was written" : status === 502 ? "A QuickBooks record in the payment history could not be read safely (for example a check with no payee); nothing was written" : `QuickBooks returned ${status}`),
    companyKey: () => client.companyKey(),
    companyName: () => client.companyName(),
  });
}
