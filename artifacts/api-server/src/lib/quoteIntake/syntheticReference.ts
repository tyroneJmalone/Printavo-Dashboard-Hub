import type { RefCustomer, RefPriorJob, ReferencePort } from "./types";

/**
 * Synthetic reference data for the development-only quote intake. None of
 * these customers, contacts or jobs exist in Printavo; ids carry a "syn-" /
 * "SYN-" prefix and emails use the reserved .invalid domain.
 */
export const SYNTHETIC_CUSTOMERS: Array<Omit<RefCustomer, "exact">> = [
  {
    customerId: "syn-cust-isc-futsal",
    name: "ISC Futsal Club (Synthetic)",
    contacts: [{ name: "Jordan Example", email: "jordan.example@isc-futsal.invalid" }],
  },
  {
    customerId: "syn-cust-isc-academy",
    name: "ISC Academy Boosters (Synthetic)",
    contacts: [{ name: "Casey Sample", email: "casey.sample@isc-academy.invalid" }],
  },
  {
    customerId: "syn-cust-harbor-light",
    name: "Harbor Light Running Co (Synthetic)",
    contacts: [{ name: "Riley Placeholder", email: "riley@harborlight.invalid" }],
  },
  {
    // Test customer from the Soccer Palooza role-play (Dec 7, 2026). Not a Printavo record.
    customerId: "syn-cust-beer-salona",
    name: "Beer Salona (Synthetic)",
    contacts: [{ name: "Tyler Gauthier", email: "tyler.gauthier@beer-salona.invalid" }],
  },
  {
    // Correct spelling of the same role-play customer (Dec 7, 2026). Synthetic stand-in only;
    // the real Beercelona customer is never looked up by the synthetic intake.
    customerId: "syn-cust-beercelona",
    name: "Beercelona (Synthetic)",
    contacts: [{ name: "Tyler Gauthier", email: "tyler.gauthier@beercelona.invalid" }],
  },
];

export const SYNTHETIC_PRIOR_JOBS: RefPriorJob[] = [
  {
    jobId: "SYN-9101",
    customerId: "syn-cust-isc-futsal",
    title: "ISC Futsal training shirt",
    garments: [{
      style: "ST350",
      description: "Sport-Tek PosiCharge Competitor tee (training shirt)",
      color: "True Navy",
      sizes: [{ size: "S", quantity: 6 }, { size: "M", quantity: 10 }, { size: "L", quantity: 8 }, { size: "XL", quantity: 4 }],
    }],
    decorations: [{ location: "Front", method: "Screen print", colorCount: 1, details: "ISC crest, white" }],
  },
  {
    jobId: "SYN-9102",
    customerId: "syn-cust-isc-futsal",
    title: "ISC Futsal game jersey",
    garments: [{
      style: "ST350",
      description: "Sport-Tek PosiCharge Competitor tee (game jersey)",
      color: "True Royal",
      sizes: [{ size: "S", quantity: 4 }, { size: "M", quantity: 8 }, { size: "L", quantity: 6 }, { size: "XL", quantity: 2 }],
    }],
    decorations: [
      { location: "Front", method: "Screen print", colorCount: 2, details: "ISC wordmark" },
      { location: "Back", method: "Heat applied", colorCount: 1, details: "Player numbers" },
    ],
  },
];

const words = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);

const CUSTOMER_NOISE = new Set(["synthetic", "the", "co", "club", "inc", "llc"]);

/** Generic words that cannot tell two ISC futsal jobs apart. */
const JOB_NOISE = new Set([
  "isc", "futsal", "the", "a", "our", "their", "same", "as", "last", "time", "reorder", "re", "order",
  "again", "shirt", "shirts", "tee", "tees", "top", "tops", "one", "ones", "from", "before", "job", "for",
]);

/** Synthetic-only implementation of the reference lookups. */
export function createSyntheticReference(): ReferencePort {
  return {
    async findCustomers(name, customerId) {
      if (customerId) {
        const hit = SYNTHETIC_CUSTOMERS.find((c) => c.customerId === customerId);
        return hit ? [{ ...hit, exact: true }] : [];
      }
      if (!name) return [];
      const query = words(name).filter((w) => !CUSTOMER_NOISE.has(w));
      if (query.length === 0) return [];
      const results: RefCustomer[] = [];
      for (const customer of SYNTHETIC_CUSTOMERS) {
        const candidate = words(customer.name).filter((w) => !CUSTOMER_NOISE.has(w));
        if (!query.every((w) => candidate.includes(w))) continue;
        results.push({ ...customer, exact: candidate.join(" ") === query.join(" ") });
      }
      return results;
    },
    async findPriorJobs(customerId, ref) {
      const jobs = SYNTHETIC_PRIOR_JOBS.filter((job) => job.customerId === customerId);
      const idMatch = ref.toUpperCase().match(/\b(?:SYN-)?(\d{4})\b/);
      if (idMatch) return jobs.filter((job) => job.jobId === `SYN-${idMatch[1]}`);
      const tokens = words(ref).filter((w) => !JOB_NOISE.has(w));
      if (tokens.length === 0) return jobs; // nothing distinguishes the jobs → all are candidates
      return jobs.filter((job) => {
        const titleWords = words(`${job.title} ${job.garments.map((g) => g.description).join(" ")}`);
        return tokens.some((t) => titleWords.some((w) => w === t || w === t.replace(/s$/, "")));
      });
    },
  };
}
