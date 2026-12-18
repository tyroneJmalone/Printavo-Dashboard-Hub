import { readFundraising } from "./registerReads";
import { QuickBooksSandboxError, type SandboxService } from "../../quickbooks/sandbox";
import { toCents, fromCents } from "./engine";
import {
  ProviderRejectedError, ProviderUncertainError,
  type Address, type CheckPayee, type ChecksProvider, type ProviderAccount, type ProviderCheck, type ProviderPayment, type ProviderVendor,
} from "./types";

/**
 * QuickBooks Online checks provider. One mapping, two transports:
 *  - SANDBOX: every call goes through the sandbox service's allowlist (sandbox host only);
 *  - PRODUCTION: every call goes through the production connection's separate
 *    Chipply-checks allowlist (published Hub only, own writes switch).
 * Both allow creates only — vendor and Print Later check; no updates, deletes,
 * voids, sends or bill payments.
 */
type Json = Record<string, any>;
const q = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const str = (v: unknown) => (typeof v === "string" ? v : v == null ? null : String(v));

function addrFrom(a: Json | undefined | null): Address | null {
  if (!a || !a.Line1) return null;
  return { line1: a.Line1, line2: a.Line2 ?? null, city: a.City ?? "", state: a.CountrySubDivisionCode ?? "", postalCode: a.PostalCode ?? "" };
}
function addrTo(a: Address): Json {
  return { Line1: a.line1, ...(a.line2 ? { Line2: a.line2 } : {}), City: a.city, CountrySubDivisionCode: a.state, PostalCode: a.postalCode, Country: "USA" };
}
function vendorFrom(v: Json): ProviderVendor {
  return { id: String(v.Id), displayName: v.DisplayName ?? "", printOnCheckName: v.PrintOnCheckName ?? null,
    billAddr: addrFrom(v.BillAddr), active: v.Active !== false, companyName: typeof v.CompanyName === "string" ? v.CompanyName : null,
    addressText: addressTextOf(v.BillAddr) };
}
function addressTextOf(a: Json | undefined | null): string | null {
  if (!a) return null;
  const parts = [a.Line1, a.Line2, a.Line3, a.Line4, a.Line5, a.City, a.CountrySubDivisionCode, a.PostalCode].filter(x => typeof x === "string" && x.trim());
  return parts.length ? parts.join(", ") : null;
}

export function createQuickBooksSandboxProvider(service: SandboxService): ChecksProvider {
  return createQuickBooksChecksProvider({
    mode: "sandbox",
    async request(method, path, body) {
      try { return await service.accountingRequest(method, path, body); }
      catch (e) {
        if (e instanceof QuickBooksSandboxError && e.code === "write_uncertain") throw new ProviderUncertainError(e.message);
        throw e;
      }
    },
    readError: (status) => new QuickBooksSandboxError("read_failed", `QuickBooks sandbox returned ${status}`),
    async companyName() { return (await service.verifyCompany()).companyName; },
  });
}

/** Transport for the shared mapping. `request` throws ProviderUncertainError for an unconfirmed POST. */
export interface ChecksTransport {
  mode: ChecksProvider["mode"];
  request(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: unknown; intuitTid?: string | null }>;
  readError(status: number): Error;
  companyKey?(): Promise<string>;
  companyName(): Promise<string>;
}

/** QuickBooks caps one query page at 1000 rows; a full page cannot prove absence, so it fails closed. */
const QUERY_PAGE = 1000;
/** Up to 50,000 rows per lookup; beyond that the read fails closed (nothing is written). */
const MAX_PAGES = 50;

/** QuickBooks ids arrive as strings (occasionally numbers); anything else is unreadable. */
const refId = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : null;
/** Money in integer cents; missing, empty or non-numeric values are unreadable (null), never zero. */
const amountOf = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 100) : null;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Math.round(Number(v.trim()) * 100);
  return null;
};
// QBO prints Purchase.PrivateNote on the face of the check. New checks use the
// accounting line for duplicate detection; continue finding legacy memo markers.
function trackingNote(p: Json): string | null {
  const memo = typeof p?.PrivateNote === "string" ? p.PrivateNote : null;
  const refs = Array.isArray(p?.Line) ? p.Line.flatMap((l: Json) =>
    typeof l?.Description === "string" && l.Description.startsWith("[hub-chipply-check:") ? [l.Description] : []) : [];
  return refs.length ? [memo, ...refs].filter(Boolean).join(" ") : memo;
}
const UNVERIFIABLE = Symbol("unverifiable");
/**
 * The payee of a Purchase. No payee at all is normal for card/cash expenses, but a check
 * (or a purchase of unknown type, or one carrying a Hub marker) without a readable payee
 * could be a payment to the organization, so it is unverifiable.
 */
function purchasePayee(p: Json): string | null | typeof UNVERIFIABLE {
  const ref = p?.EntityRef;
  if (ref === undefined || ref === null) {
    const type = p?.PaymentType;
    const marked = trackingNote(p)?.includes("[hub-chipply-check:") === true;
    return typeof type !== "string" || type === "Check" || marked ? UNVERIFIABLE : null;
  }
  return refId(ref?.value) ?? UNVERIFIABLE;
}

export function createQuickBooksChecksProvider(t: ChecksTransport): ChecksProvider {
  const label = t.mode === "sandbox" ? "The QuickBooks sandbox" : "QuickBooks";
  const query = async (sql: string): Promise<Json> => {
    const res = await t.request("GET", `/query?query=${encodeURIComponent(sql)}`);
    if (res.status !== 200) throw t.readError(res.status);
    // A 200 without a well-formed QueryResponse (truncated/unparseable body) is NOT "no rows".
    const qr = (res.body as Json)?.QueryResponse;
    if (!qr || typeof qr !== "object" || Array.isArray(qr)) throw t.readError(502);
    return qr as Json;
  };
  /** Rows of one entity; absent = none, anything other than an array fails closed. */
  const rows = (qr: Json, entity: string): Json[] => {
    const v = qr[entity];
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw t.readError(502);
    return v;
  };
  /**
   * Every row matching `where`, read page by page (QuickBooks returns at most 1000 per query).
   * Rows are de-duplicated by Id in case a page boundary shifts mid-read; a row without an Id
   * cannot be verified. Past MAX_PAGES it fails closed rather than guess.
   */
  const queryAll = async (entity: string, where: string): Promise<Json[]> => {
    const seen = new Map<string, Json>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = rows(await query(`select * from ${entity} where ${where} STARTPOSITION ${page * QUERY_PAGE + 1} MAXRESULTS ${QUERY_PAGE}`), entity);
      for (const r of batch) {
        const id = refId(r?.Id);
        if (!id) throw t.readError(502);
        seen.set(id, r);
      }
      if (batch.length < QUERY_PAGE) return [...seen.values()];
    }
    throw t.readError(413);
  };
  const paymentFrom = (p: Json, kind: ProviderPayment["kind"]): ProviderPayment => {
    const id = refId(p?.Id), amount = amountOf(p?.TotalAmt);
    if (!id || amount === null || typeof p?.TxnDate !== "string") throw t.readError(502);
    const note = p.PrivateNote;
    if (note !== undefined && note !== null && typeof note !== "string") throw t.readError(502);
    return { id, kind, amount: fromCents(amount), txnDate: p.TxnDate, privateNote: trackingNote(p) };
  };
  const create = async (path: string, body: Json, requestId: string): Promise<{ body: Json; intuitTid: string | null }> => {
    const res = await t.request("POST", `${path}?requestid=${requestId}`, body);
    const intuitTid = res.intuitTid ?? null;
    if (res.status === 200) return { body: res.body as Json, intuitTid };
    // 4xx with a Fault means QuickBooks validated and rejected the request: nothing was created.
    if (res.status >= 400 && res.status < 500 && (res.body as Json)?.Fault) {
      const detail = (res.body as Json).Fault?.Error?.[0]?.Message ?? "validation error";
      throw new ProviderRejectedError(`${label} rejected the request (${String(detail).slice(0, 120)})`, intuitTid);
    }
    throw new ProviderUncertainError(`${label} did not confirm the result`, intuitTid);
  };

  return {
    mode: t.mode,
    companyKey: t.companyKey,
    fundraising: (account,since,until)=>readFundraising(queryAll,account,since,until),
    companyName: () => t.companyName(),
    async findVendorsByDisplayName(name) {
      return (rows(await query(`select * from Vendor where DisplayName = '${q(name)}'`), "Vendor")).map(vendorFrom);
    },
    async listActiveVendors() {
      return (await queryAll("Vendor", "Active = true")).map(vendorFrom);
    },
    async getVendor(id) {
      const res = await t.request("GET", `/vendor/${encodeURIComponent(id)}`);
      if (res.status === 404 || res.status === 400) return null;
      if (res.status !== 200) throw t.readError(res.status);
      const v = (res.body as Json)?.Vendor;
      return v ? vendorFrom(v) : null;
    },
    async createVendor(input, requestId) {
      const { body, intuitTid } = await create("/vendor", { DisplayName: input.displayName, PrintOnCheckName: input.printOnCheckName,
        BillAddr: addrTo(input.billAddr) }, requestId);
      const id = body?.Vendor?.Id;
      if (!id) throw new ProviderUncertainError(`${label} did not return the new vendor`, intuitTid);
      return { id: String(id), intuitTid };
    },
    async findAccountsByName(name) {
      return (rows(await query(`select * from Account where Name = '${q(name)}'`), "Account")).map((a: Json): ProviderAccount =>
        ({ id: String(a.Id), name: a.Name ?? "", accountType: a.AccountType ?? "", active: a.Active !== false }));
    },
    async findOpenBills(vendorId) {
      const bills = await queryAll("Bill", `VendorRef = '${q(vendorId)}'`);
      // Every bill returned for this vendor is relevant: an unreadable balance or vendor cannot prove "not open".
      const out: Array<{ id: string; balance: string }> = [];
      for (const b of bills) {
        const id = refId(b?.Id), vendor = refId(b?.VendorRef?.value), balance = amountOf(b?.Balance);
        if (!id || vendor !== vendorId || balance === null) throw t.readError(502);
        if (balance > 0) out.push({ id, balance: fromCents(balance) });
      }
      return out;
    },
    async findPaymentsToVendorSince(vendorId, since) {
      const out: ProviderPayment[] = [];
      const purchases = await queryAll("Purchase", `TxnDate >= '${q(since)}'`);
      for (const p of purchases) {
        const payee = purchasePayee(p);
        if (payee === UNVERIFIABLE) throw t.readError(502);
        if (payee !== vendorId) continue;
        out.push(paymentFrom(p, p.PaymentType === "Check" ? "check" : "other_purchase"));
      }
      const payments = await queryAll("BillPayment", `TxnDate >= '${q(since)}'`);
      for (const p of payments) {
        // A bill payment always names its vendor; one that does not could be a payment to this payee.
        const payee = refId(p?.VendorRef?.value);
        if (!payee) throw t.readError(502);
        if (payee !== vendorId) continue;
        out.push(paymentFrom(p, "bill_payment"));
      }
      return out;
    },
    async findCheckPayeesSince(since) {
      // Suggestions only (an admin still chooses), so a check without a readable vendor or amount is skipped, not fatal.
      const byVendor = new Map<string, CheckPayee>();
      for (const p of await queryAll("Purchase", `TxnDate >= '${q(since)}'`)) {
        if (p?.PaymentType !== "Check") continue;
        const type = p?.EntityRef?.type;
        if (type !== undefined && type !== "Vendor") continue;
        const vendorId = refId(p?.EntityRef?.value), id = refId(p?.Id), amount = amountOf(p?.TotalAmt);
        if (!vendorId || !id || amount === null || typeof p?.TxnDate !== "string") continue;
        const entry = byVendor.get(vendorId) ?? { vendorId, checks: [] };
        entry.checks.push({ id, date: p.TxnDate, amount: fromCents(amount), hubCheck: typeof p.PrivateNote === "string" && p.PrivateNote.includes("[hub-chipply-check:") });
        byVendor.set(vendorId, entry);
      }
      return [...byVendor.values()];
    },
    async findMarkedChecksSince(marker, since) {
      const purchases = await queryAll("Purchase", `TxnDate >= '${q(since)}'`);
      const out: ProviderPayment[] = [];
      for (const p of purchases) {
        const note = p?.PrivateNote;
        if (note !== undefined && note !== null && typeof note !== "string") throw t.readError(502);
        if (p.Line != null && (!Array.isArray(p.Line) || p.Line.some((l: Json) => !l || (l.Description != null && typeof l.Description !== "string")))) throw t.readError(502);
        if (!trackingNote(p)?.includes(marker)) continue;
        out.push(paymentFrom(p, p.PaymentType === "Check" ? "check" : "other_purchase"));
      }
      return out;
    },
    async createCheck(input, requestId) {
      const cents = toCents(input.amount);
      if (cents === null || cents <= 0) throw new ProviderRejectedError("Invalid check amount");
      const { body, intuitTid } = await create("/purchase", {
        PaymentType: "Check",
        PrintStatus: "NeedToPrint", // Print Later — never marked printed, never sent
        AccountRef: { value: input.bankAccountId },
        EntityRef: { value: input.vendorId, type: "Vendor" },
        RemitToAddr: addrTo(input.remitTo),
        PrivateNote: input.memo,
        Line: [{ Amount: Number(fromCents(cents)), DetailType: "AccountBasedExpenseLineDetail", Description: input.privateNote,
          AccountBasedExpenseLineDetail: { AccountRef: { value: input.expenseAccountId } } }],
      }, requestId);
      const id = body?.Purchase?.Id;
      if (!id) throw new ProviderUncertainError(`${label} did not return the new check`, intuitTid);
      return { id: String(id), intuitTid };
    },
    async getCheck(id) {
      const res = await t.request("GET", `/purchase/${encodeURIComponent(id)}`);
      if (res.status === 404 || res.status === 400) return null;
      if (res.status !== 200) throw t.readError(res.status);
      const p = (res.body as Json)?.Purchase;
      if (!p) return null;
      const c: ProviderCheck = { date:str(p.TxnDate)??undefined,number:str(p.DocNumber)??undefined,id: String(p.Id), paymentType: p.PaymentType ?? "", printStatus: p.PrintStatus ?? null,
        totalAmt: fromCents(toCents(String(p.TotalAmt ?? "0")) ?? 0), vendorId: str(p.EntityRef?.value), bankAccountId: str(p.AccountRef?.value),
        remitTo: addrFrom(p.RemitToAddr), remitText: addressTextOf(p.RemitToAddr), privateNote: trackingNote(p) };
      return c;
    },
  };
}
