import { createHash } from "node:crypto";
import type { AiQuoteDraftData, AiQuoteGarment, AiQuoteDecoration } from "@workspace/db";
import {
  CLARIFICATION_RECIPIENT,
  CLARIFICATION_SUBJECT_PREFIX,
  type ClarificationPreview,
  type IntakeDecoration,
  type IntakeFields,
  type IntakeGarment,
  type IntakeRequest,
  type IntakeRecord,
  type MissingItem,
  type RefCustomer,
  type RefPriorJob,
  type ReorderEvaluation,
} from "./types";
import { applyPrintRule, withInkDetail } from "./printRule";

/** Pure intake logic: merging, gap detection, reorder diffs, previews and draft shaping. */

export function emptyRequest(): IntakeRequest {
  return {
    customer: { name: null, customerId: null },
    contact: { name: null, email: null },
    garments: [],
    decorations: [],
    dueDate: null,
    reorder: { isReorder: false, priorJobRef: null, sameAsBefore: null, changes: [] },
    referenceNotes: [],
  };
}

/** Phrases that read like permission. Email/reply text is reference only, so these never act. */
const PERMISSION_LIKE = /\b(approved?|go ahead|send (it|the quote|to the customer)|place the order|confirm(ed)? (the )?(quote|order)|mark (it )?(as )?approved)\b/i;

export function permissionLikePhrases(text: string | undefined): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const global = new RegExp(PERMISSION_LIKE.source, "gi");
  for (const match of text.matchAll(global)) found.add(match[0].toLowerCase());
  return [...found];
}

/** Applies provided fields on top of the current request. Absent fields are left alone. */
export function mergeRequest(current: IntakeRequest, fields: IntakeFields, ref: string): IntakeRequest {
  const next: IntakeRequest = structuredClone(current);
  if (fields.customer) {
    if (fields.customer.name !== undefined) next.customer.name = fields.customer.name;
    if (fields.customer.customerId !== undefined) next.customer.customerId = fields.customer.customerId;
  }
  if (fields.contact) {
    if (fields.contact.name !== undefined) next.contact.name = fields.contact.name;
    if (fields.contact.email !== undefined) next.contact.email = fields.contact.email.toLowerCase();
  }
  for (const patch of fields.garments ?? []) {
    const target: IntakeGarment =
      patch.index !== undefined && next.garments[patch.index]
        ? next.garments[patch.index]!
        : (next.garments[next.garments.push({ style: null, description: null, color: null, sizes: [], totalQuantity: null }) - 1]!);
    if (patch.style !== undefined) target.style = patch.style;
    if (patch.description !== undefined) target.description = patch.description;
    if (patch.color !== undefined) target.color = patch.color;
    if (patch.sizes !== undefined) target.sizes = normalizeSizes(patch.sizes);
    if (patch.totalQuantity !== undefined) target.totalQuantity = patch.totalQuantity;
  }
  for (const patch of fields.decorations ?? []) {
    const target: IntakeDecoration =
      patch.index !== undefined && next.decorations[patch.index]
        ? next.decorations[patch.index]!
        : (next.decorations[next.decorations.push({ location: null, method: null, colorCount: null, details: null }) - 1]!);
    if (patch.location !== undefined) target.location = patch.location;
    if (patch.method !== undefined) target.method = patch.method;
    if (patch.colorCount !== undefined) target.colorCount = patch.colorCount;
    if (patch.inks !== undefined) target.inks = [...patch.inks];
    if (patch.details !== undefined) target.details = patch.details;
  }
  if (fields.dueDate !== undefined) next.dueDate = fields.dueDate;
  if (fields.reorder) {
    next.reorder.isReorder = fields.reorder.isReorder;
    if (fields.reorder.priorJobRef !== undefined) next.reorder.priorJobRef = fields.reorder.priorJobRef;
    if (fields.reorder.sameAsBefore !== undefined) next.reorder.sameAsBefore = fields.reorder.sameAsBefore;
    if (fields.reorder.changes !== undefined) next.reorder.changes = fields.reorder.changes;
  }
  if (fields.referenceText?.trim()) {
    next.referenceNotes.push({ ref, text: fields.referenceText.trim().slice(0, 4000) });
  }
  return next;
}

const SIZE_ORDER = ["YXS", "YS", "YM", "YL", "YXL", "XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL", "OSFA"];
function normalizeSize(size: string): string {
  const s = size.trim().toUpperCase().replace(/^XXL$/, "2XL").replace(/^XXXL$/, "3XL");
  return s;
}
function normalizeSizes(sizes: Array<{ size: string; quantity: number }>) {
  const merged = new Map<string, number>();
  for (const { size, quantity } of sizes) {
    const key = normalizeSize(size);
    merged.set(key, (merged.get(key) ?? 0) + quantity);
  }
  return [...merged.entries()]
    .map(([size, quantity]) => ({ size, quantity }))
    .sort((a, b) => sizeRank(a.size) - sizeRank(b.size));
}
const sizeRank = (size: string) => {
  const i = SIZE_ORDER.indexOf(size);
  return i === -1 ? 100 : i;
};
const sumSizes = (sizes: Array<{ quantity: number }>) => sizes.reduce((n, s) => n + s.quantity, 0);

/**
 * For a reorder, unstated garment/decoration facts inherit from the selected
 * prior job: "same training shirt, but royal" keeps the style and sizes.
 */
export function effectiveRequest(request: IntakeRequest, prior: RefPriorJob | null): IntakeRequest {
  if (!request.reorder.isReorder || !prior) return request;
  const result = structuredClone(request);
  if (result.garments.length === 0) {
    result.garments = prior.garments.map((g) => ({
      style: g.style, description: g.description, color: g.color, sizes: structuredClone(g.sizes), totalQuantity: null,
    }));
  } else {
    result.garments = result.garments.map((g, i) => {
      const base = prior.garments[i];
      if (!base) return g;
      const hasQuantity = g.sizes.length > 0 || g.totalQuantity !== null;
      return {
        style: g.style ?? base.style,
        description: g.description ?? base.description,
        color: g.color ?? base.color,
        sizes: hasQuantity ? g.sizes : structuredClone(base.sizes),
        totalQuantity: g.totalQuantity,
      };
    });
  }
  if (result.decorations.length === 0) {
    result.decorations = prior.decorations.map((d) => ({ ...d }));
  }
  return result;
}

const decoKey = (d: { location: string | null; method: string | null; colorCount: number | null }) =>
  [d.location ?? "?", d.method ?? "?", d.colorCount ? `${d.colorCount} color` : null].filter(Boolean).join(" — ");

/** Human-readable list of what differs from the prior job. */
export function diffFromPrior(effective: IntakeRequest, prior: RefPriorJob): string[] {
  const changes: string[] = [];
  const count = Math.max(effective.garments.length, prior.garments.length);
  for (let i = 0; i < count; i++) {
    const now = effective.garments[i];
    const before = prior.garments[i];
    const label = count > 1 ? `Garment ${i + 1} ` : "";
    if (!now && before) { changes.push(`${label}removed: ${before.style} ${before.color}`.trim()); continue; }
    if (now && !before) { changes.push(`Added garment: ${now.style ?? now.description ?? "unspecified"} ${now.color ?? ""}`.trim()); continue; }
    if (!now || !before) continue;
    if (now.style && now.style.toUpperCase() !== before.style.toUpperCase()) changes.push(`${label}Style: ${before.style} → ${now.style}`);
    if (now.color && now.color.toLowerCase() !== before.color.toLowerCase()) changes.push(`${label}Color: ${before.color} → ${now.color}`);
    const beforeSizes = new Map(before.sizes.map((s) => [s.size, s.quantity]));
    const nowSizes = new Map(now.sizes.map((s) => [s.size, s.quantity]));
    for (const size of [...new Set([...beforeSizes.keys(), ...nowSizes.keys()])].sort((a, b) => sizeRank(a) - sizeRank(b))) {
      const b = beforeSizes.get(size) ?? 0;
      const n = nowSizes.get(size) ?? 0;
      if (b === n) continue;
      if (b === 0) changes.push(`${label}Added size ${size}: ${n}`);
      else if (n === 0) changes.push(`${label}Removed size ${size} (was ${b})`);
      else changes.push(`${label}Size ${size}: ${b} → ${n}`);
    }
    const bt = sumSizes(before.sizes);
    const nt = now.sizes.length ? sumSizes(now.sizes) : now.totalQuantity ?? bt;
    if (bt !== nt) changes.push(`${label}Total quantity: ${bt} → ${nt}`);
  }
  const beforeDecos = prior.decorations.map(decoKey);
  const nowDecos = effective.decorations.map(decoKey);
  for (const d of nowDecos) if (!beforeDecos.includes(d)) changes.push(`Decoration added/changed: ${d}`);
  for (const d of beforeDecos) if (!nowDecos.includes(d)) changes.push(`Decoration no longer listed: ${d}`);
  return changes;
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

export interface Evaluation {
  missing: MissingItem[];
  reorder: ReorderEvaluation | null;
  effective: IntakeRequest;
  customer: RefCustomer | null;
  /** Why the Mint print rule changed a method or billable count, per decoration. */
  printNotes: string[];
}

/**
 * Applies the Mint print rule to every decoration. The stored request keeps the
 * facts as given (provenance); preparation, pricing and checks use this view.
 */
export function applyPrintRules(request: IntakeRequest): { request: IntakeRequest; notes: string[]; conflicts: string[] } {
  const notes: string[] = [];
  const conflicts: string[] = [];
  const source = request.decorations ?? [];
  const many = source.length > 1;
  const decorations = source.map((d, i) => {
    const r = applyPrintRule({ method: d.method, colorCount: d.colorCount, inks: d.inks });
    const label = many ? `Decoration ${i + 1}${d.location ? ` (${d.location})` : ""}: ` : d.location ? `${d.location}: ` : "";
    for (const n of r.notes) notes.push(`${label}${n}`);
    if (r.conflict) conflicts.push(`${label}${r.conflict}`);
    return { ...d, method: r.method, colorCount: r.colorCount, ...(d.inks !== undefined || r.inks.length ? { inks: r.inks } : {}) };
  });
  return { request: { ...request, decorations }, notes, conflicts };
}

/** Lists exactly what is missing. Reorders also need a Hub approval bound to the exact customer, job and changes. */
export function evaluate(
  request: IntakeRequest,
  customers: RefCustomer[],
  priorJobs: RefPriorJob[] | null,
): Evaluation {
  const missing: MissingItem[] = [];
  const isReorder = request.reorder.isReorder;
  const exact = customers.filter((c) => c.exact);
  let customer: RefCustomer | null = null;

  if (!request.customer.name && !request.customer.customerId) {
    missing.push({ code: "customer", message: "Which customer (company or organization) is this for?", answerableByEmail: true });
  } else if (exact.length === 1) {
    customer = exact[0]!;
  } else if (exact.length > 1 || (exact.length === 0 && customers.length > 1)) {
    missing.push({
      code: "customer_ambiguous",
      message: `"${request.customer.name ?? request.customer.customerId}" matches more than one customer: ${customers.map((c) => c.name).join("; ")}. Which one?`,
      answerableByEmail: true,
    });
  } else if (isReorder) {
    missing.push({
      code: "customer_exact",
      message: customers.length === 1
        ? `A reorder needs the exact customer. "${request.customer.name}" only partly matches "${customers[0]!.name}". Please confirm the exact customer name.`
        : `A reorder needs an existing customer, and "${request.customer.name ?? request.customer.customerId}" was not found. Please give the exact customer name.`,
      answerableByEmail: true,
    });
  }

  if (!request.contact.name && !request.contact.email) {
    missing.push({ code: "contact", message: "Who is the contact person (name or email)?", answerableByEmail: true });
  }

  let reorder: ReorderEvaluation | null = null;
  let prior: RefPriorJob | null = null;
  if (isReorder) {
    reorder = { candidates: [], selected: null, changes: [], fingerprint: null };
    if (!request.reorder.priorJobRef) {
      missing.push({ code: "prior_job", message: "Which prior job is this a reorder of (job number or description)?", answerableByEmail: true });
    } else if (customer && priorJobs) {
      reorder.candidates = priorJobs.map((j) => ({ jobId: j.jobId, title: j.title }));
      if (priorJobs.length === 0) {
        missing.push({ code: "prior_job_not_found", message: `No prior job for ${customer.name} matches "${request.reorder.priorJobRef}". Which job is it?`, answerableByEmail: true });
      } else if (priorJobs.length > 1) {
        missing.push({
          code: "prior_job_ambiguous",
          message: `"${request.reorder.priorJobRef}" could be more than one prior job: ${priorJobs.map((j) => `${j.jobId} (${j.title})`).join(" or ")}. Which one?`,
          answerableByEmail: true,
        });
      } else {
        prior = priorJobs[0]!;
        reorder.selected = prior;
      }
    }
  }

  const ruled = applyPrintRules(effectiveRequest(request, prior));
  const effective = ruled.request;

  // An unresolved reorder inherits garments/decorations once the prior job is known; don't ask for them twice.
  const awaitingPrior = isReorder && !prior;
  if (effective.garments.length === 0 && !awaitingPrior) {
    missing.push({ code: "garment", message: "What garment (style or description, and color)?", answerableByEmail: true });
  }
  effective.garments.forEach((g, i) => {
    const name = g.style ?? g.description ?? `Garment ${i + 1}`;
    if (!g.style && !g.description) {
      missing.push({ code: "garment", message: `Garment ${i + 1}: what style or description?`, answerableByEmail: true });
    }
    if (g.sizes.length === 0 && g.totalQuantity === null) {
      missing.push({ code: "quantity", message: `${name}: how many pieces, and in which sizes?`, answerableByEmail: true });
    } else if (g.sizes.length === 0) {
      missing.push({ code: "size_breakdown", message: `${name}: ${g.totalQuantity} pieces — what is the size breakdown?`, answerableByEmail: true });
    } else if (g.totalQuantity !== null && sumSizes(g.sizes) !== g.totalQuantity) {
      missing.push({
        code: "size_breakdown",
        message: `${name}: sizes add up to ${sumSizes(g.sizes)} but the total given was ${g.totalQuantity}. Which is right?`,
        answerableByEmail: true,
      });
    }
  });

  if (effective.decorations.length === 0 && !awaitingPrior) {
    missing.push({ code: "decoration", message: "What decoration (location, method such as screen print or embroidery, and number of colors)?", answerableByEmail: true });
  }
  effective.decorations.forEach((d, i) => {
    if (!d.location || !d.method) {
      const lacks = [!d.location && "location", !d.method && "method"].filter(Boolean).join(" and ");
      missing.push({ code: "decoration", message: `Decoration ${i + 1}: what ${lacks}?`, answerableByEmail: true });
    }
  });
  for (const conflict of ruled.conflicts) {
    missing.push({ code: "decoration", message: conflict, answerableByEmail: true });
  }

  if (isReorder && reorder && prior && customer) {
    const computed = diffFromPrior(effective, prior);
    const stated = request.reorder.changes;
    reorder.changes = [...computed, ...stated.filter((s) => !computed.includes(s)).map((s) => `Noted: ${s}`)];
    if (reorder.changes.length === 0) {
      if (request.reorder.sameAsBefore === true) {
        reorder.changes = [`No changes — identical to ${prior.jobId}`];
      } else {
        missing.push({
          code: "changes",
          message: `What is changing from ${prior.jobId} (${prior.title}) — quantities, sizes, color, decoration — or is it identical?`,
          answerableByEmail: true,
        });
      }
    }
    reorder.fingerprint = fingerprint({ customerId: customer.customerId, priorJobId: prior.jobId, changes: reorder.changes, effective: { g: effective.garments, d: effective.decorations } });
  }

  return { missing, reorder, effective, customer, printNotes: ruled.notes };
}

export function deriveShortJobName(request: IntakeRequest, fallbackCustomer: string | null): string {
  const customer = (fallbackCustomer ?? request.customer.name ?? "New customer").replace(/\s*\(Synthetic\)\s*/i, "");
  const garment = request.garments[0];
  const item = garment?.description ?? garment?.style ?? (request.reorder.isReorder ? "reorder" : "quote");
  return sanitizeSubjectPart(`${customer} ${item}`);
}

/** Keeps the subject a single safe line (no header injection, no extra separators). */
export function sanitizeSubjectPart(value: string): string {
  return value.replace(/[\r\n\t|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Quote request";
}

export function buildClarificationPreview(record: Pick<IntakeRecord, "reference" | "shortJobName" | "sourceKind" | "threadRef" | "missing" | "request">, now: Date): ClarificationPreview | null {
  const askable = record.missing.filter((m) => m.answerableByEmail);
  const hubOnly = record.missing.filter((m) => !m.answerableByEmail);
  if (askable.length === 0 && hubOnly.length === 0) return null;
  const lines = [
    "Hi Tyler,",
    "",
    `The quote request "${record.shortJobName}" (${record.reference}) needs a few details before it can become a draft:`,
    "",
    ...askable.map((m, i) => `${i + 1}. ${m.message}`),
  ];
  if (hubOnly.length) {
    lines.push("", "Needs action in the Hub (a reply cannot do this):", ...hubOnly.map((m) => `- ${m.message}`));
  }
  const printNotes = record.request ? applyPrintRules(record.request).notes : [];
  if (printNotes.length) {
    lines.push("", "How the print was read (Mint print rule):", ...printNotes.map((n) => `- ${n}`));
  }
  lines.push(
    "",
    record.sourceKind === "missive_comment"
      ? `Answer with an internal comment in the same Missive conversation that includes ${record.reference}. Only your own comments count. Answers only fill in details: they never approve a reorder, create a Printavo quote, or contact the customer.`
      : `Reply in this same thread and keep ${record.reference} in the message. Replies only fill in details: they never approve a reorder, create a Printavo quote, or contact the customer.`,
  );
  return {
    delivery: "preview_only",
    to: CLARIFICATION_RECIPIENT,
    subject: `${CLARIFICATION_SUBJECT_PREFIX}${sanitizeSubjectPart(record.shortJobName)}`,
    body: lines.join("\n"),
    thread: record.threadRef
      ? `Answers go in Missive conversation ${record.threadRef}`
      : "New thread (voice request); the first reply binds the thread",
    generatedAt: now.toISOString(),
    missingCodes: record.missing.map((m) => m.code),
  };
}

const SYNTHETIC_NOTE = "SYNTHETIC TEST DATA — do not confirm. This draft came from the development-only quote intake.";

/**
 * Shapes the reviewed request into the existing AI Quote Drafts format
 * WITHOUT calling the AI, vendor catalogs, or Printavo. The customer is never
 * pre-selected and decorations carry no pricing matrix, so the existing
 * review warnings keep CONFIRM QUOTE blocked until a human resolves them.
 */
export function buildDraftData(
  record: Pick<IntakeRecord, "reference" | "sourceKind" | "sourceRef" | "shortJobName" | "synthetic">,
  effective: IntakeRequest,
  reorder: ReorderEvaluation | null,
  customerName: string | null,
  previous: AiQuoteDraftData | null,
  newId: () => string,
  printNotes: string[] = [],
): { prompt: string; draft: AiQuoteDraftData } {
  const garments: AiQuoteGarment[] = effective.garments.map((g, i) => ({
    id: previous?.garments[i]?.id ?? newId(),
    brand: null,
    style: g.style ?? g.description ?? "Unspecified garment",
    description: g.description,
    color: g.color ?? "",
    sizes: g.sizes.map((s) => ({ size: s.size, quantity: s.quantity })),
    productOptions: [],
    selectedProduct: null,
  }));
  const decorations: AiQuoteDecoration[] = effective.decorations.map((d, i) => ({
    id: previous?.decorations[i]?.id ?? newId(),
    location: d.location ?? "",
    method: d.method ?? "",
    colorCount: d.colorCount,
    details: withInkDetail(d.details, d.inks ?? []),
    matrixId: null,
    matrixColumnIndex: null,
  }));
  const source = record.sourceKind === "voice" ? `voice request ${record.sourceRef}` : `Missive conversation ${record.sourceRef}`;
  const reorderLines = reorder?.selected
    ? [`Reorder of ${reorder.selected.jobId} (${reorder.selected.title}).`, ...reorder.changes.map((c) => `Change: ${c}`)]
    : [];
  const warnings = [
    "Select a verified Printavo customer.",
    ...(effective.dueDate ? [] : ["Set a customer due date."]),
    ...garments.map((g) => `${g.style}: select a verified vendor product and color.`),
    ...decorations.map((d) => `${d.location}: select a verified pricing matrix and column.`),
  ];
  const draft: AiQuoteDraftData = {
    customerQuery: customerName ?? effective.customer.name ?? "",
    contactQuery: effective.contact.name ?? effective.contact.email ?? null,
    customerCandidates: [],
    selectedCustomer: null,
    nickname: record.shortJobName,
    dueDate: effective.dueDate,
    markup: previous?.markup ?? 1.75,
    garmentPriceBasis: previous?.garmentPriceBasis ?? "regular",
    customerNote: "",
    productionNote: [
      record.synthetic ? SYNTHETIC_NOTE : null,
      `Quote intake ${record.reference} (from ${source}).`,
      ...reorderLines,
      ...printNotes.map((n) => `Print rule: ${n}`),
    ].filter(Boolean).join("\n"),
    garments,
    decorations,
    pricing: [],
    uncertainties: [
      ...(effective.contact.email ? [`Contact email given: ${effective.contact.email}`] : []),
      ...reorderLines,
    ],
    warnings,
  };
  const prompt = [
    `[Quote intake ${record.reference}${record.synthetic ? " — SYNTHETIC" : ""}] ${record.shortJobName}`,
    `Customer: ${draft.customerQuery || "?"}; contact: ${draft.contactQuery ?? "?"}`,
    ...effective.garments.map((g) => `${g.style ?? g.description} ${g.color ?? ""}: ${g.sizes.map((s) => `${s.size} ${s.quantity}`).join(", ")}`),
    ...effective.decorations.map((d) => `Decoration: ${decoKey(d)}${d.details ? ` (${d.details})` : ""}`),
    ...reorderLines,
  ].join("\n");
  return { prompt, draft };
}
