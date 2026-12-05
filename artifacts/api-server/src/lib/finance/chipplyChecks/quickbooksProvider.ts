import { QuickBooksSandboxError, type SandboxService } from "../../quickbooks/sandbox";
import { toCents, fromCents } from "./engine";
import {
  ProviderRejectedError, ProviderUncertainError,
  type Address, type ChecksProvider, type ProviderAccount, type ProviderCheck, type ProviderPayment, type ProviderVendor,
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
    billAddr: addrFrom(v.BillAddr), active: v.Active !== false };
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
  companyName(): Promise<string>;
}

/** QuickBooks caps one query page at 1000 rows; a full page cannot prove absence, so it fails closed. */
const QUERY_PAGE = 1000;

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
  const complete = (rows: Json[]) => {
    if (rows.length >= QUERY_PAGE) throw t.readError(413);
    return rows;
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
    companyName: () => t.companyName(),
    async findVendorsByDisplayName(name) {
      return (rows(await query(`select * from Vendor where DisplayName = '${q(name)}'`), "Vendor")).map(vendorFrom);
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
      const bills = complete(rows(await query(`select * from Bill where VendorRef = '${q(vendorId)}' MAXRESULTS 1000`), "Bill"));
      return bills.filter((b: Json) => Number(b.Balance) > 0).map((b: Json) => ({ id: String(b.Id), balance: String(b.Balance) }));
    },
    async findPaymentsToVendorSince(vendorId, since) {
      const out: ProviderPayment[] = [];
      const purchases = complete(rows(await query(`select * from Purchase where TxnDate >= '${q(since)}' MAXRESULTS 1000`), "Purchase"));
      for (const p of purchases) {
        if (p.EntityRef?.value !== vendorId) continue;
        out.push({ id: String(p.Id), kind: p.PaymentType === "Check" ? "check" : "other_purchase", amount: String(p.TotalAmt ?? ""),
          txnDate: p.TxnDate ?? "", privateNote: p.PrivateNote ?? null });
      }
      const payments = complete(rows(await query(`select * from BillPayment where TxnDate >= '${q(since)}' MAXRESULTS 1000`), "BillPayment"));
      for (const p of payments) {
        if (p.VendorRef?.value !== vendorId) continue;
        out.push({ id: String(p.Id), kind: "bill_payment", amount: String(p.TotalAmt ?? ""), txnDate: p.TxnDate ?? "", privateNote: p.PrivateNote ?? null });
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
        PrivateNote: input.privateNote,
        Line: [{ Amount: Number(fromCents(cents)), DetailType: "AccountBasedExpenseLineDetail", Description: input.memo,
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
      const c: ProviderCheck = { id: String(p.Id), paymentType: p.PaymentType ?? "", printStatus: p.PrintStatus ?? null,
        totalAmt: fromCents(toCents(String(p.TotalAmt ?? "0")) ?? 0), vendorId: str(p.EntityRef?.value), bankAccountId: str(p.AccountRef?.value),
        remitTo: addrFrom(p.RemitToAddr), privateNote: p.PrivateNote ?? null };
      return c;
    },
  };
}
