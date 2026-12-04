import { QuickBooksSandboxError, type SandboxService } from "../../quickbooks/sandbox";
import { toCents, fromCents } from "./engine";
import {
  ProviderRejectedError, ProviderUncertainError,
  type Address, type ChecksProvider, type ProviderAccount, type ProviderCheck, type ProviderPayment, type ProviderVendor,
} from "./types";

/**
 * QuickBooks Online SANDBOX implementation. Every call goes through the
 * sandbox service's allowlist (sandbox host only; creates only — vendor and
 * Print Later check; no updates, deletes, voids, sends or bill payments).
 * There is deliberately no live/production implementation.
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
  const query = async (sql: string): Promise<Json> => {
    const res = await service.accountingRequest("GET", `/query?query=${encodeURIComponent(sql)}`);
    if (res.status !== 200) throw new QuickBooksSandboxError("read_failed", `QuickBooks sandbox returned ${res.status}`);
    return ((res.body as Json)?.QueryResponse ?? {}) as Json;
  };
  const create = async (path: string, body: Json, requestId: string): Promise<Json> => {
    let res;
    try { res = await service.accountingRequest("POST", `${path}?requestid=${requestId}`, body); }
    catch (e) {
      if (e instanceof QuickBooksSandboxError && e.code === "write_uncertain") throw new ProviderUncertainError(e.message);
      throw e;
    }
    if (res.status === 200) return res.body as Json;
    // 4xx with a Fault means QuickBooks validated and rejected the request: nothing was created.
    if (res.status >= 400 && res.status < 500 && (res.body as Json)?.Fault) {
      const detail = (res.body as Json).Fault?.Error?.[0]?.Message ?? "validation error";
      throw new ProviderRejectedError(`QuickBooks sandbox rejected the request (${String(detail).slice(0, 120)})`);
    }
    throw new ProviderUncertainError("The QuickBooks sandbox did not confirm the result");
  };

  return {
    mode: "sandbox",
    async companyName() { return (await service.verifyCompany()).companyName; },
    async findVendorsByDisplayName(name) {
      return ((await query(`select * from Vendor where DisplayName = '${q(name)}'`)).Vendor ?? []).map(vendorFrom);
    },
    async getVendor(id) {
      const res = await service.accountingRequest("GET", `/vendor/${encodeURIComponent(id)}`);
      if (res.status === 404 || res.status === 400) return null;
      if (res.status !== 200) throw new QuickBooksSandboxError("read_failed", `QuickBooks sandbox returned ${res.status}`);
      const v = (res.body as Json)?.Vendor;
      return v ? vendorFrom(v) : null;
    },
    async createVendor(input, requestId) {
      const body = await create("/vendor", { DisplayName: input.displayName, PrintOnCheckName: input.printOnCheckName,
        BillAddr: addrTo(input.billAddr) }, requestId);
      const id = body?.Vendor?.Id;
      if (!id) throw new ProviderUncertainError("The QuickBooks sandbox did not return the new vendor");
      return { id: String(id) };
    },
    async findAccountsByName(name) {
      return ((await query(`select * from Account where Name = '${q(name)}'`)).Account ?? []).map((a: Json): ProviderAccount =>
        ({ id: String(a.Id), name: a.Name ?? "", accountType: a.AccountType ?? "", active: a.Active !== false }));
    },
    async findOpenBills(vendorId) {
      const bills = (await query(`select * from Bill where VendorRef = '${q(vendorId)}' MAXRESULTS 1000`)).Bill ?? [];
      return bills.filter((b: Json) => Number(b.Balance) > 0).map((b: Json) => ({ id: String(b.Id), balance: String(b.Balance) }));
    },
    async findPaymentsToVendorSince(vendorId, since) {
      const out: ProviderPayment[] = [];
      const purchases = (await query(`select * from Purchase where TxnDate >= '${q(since)}' MAXRESULTS 1000`)).Purchase ?? [];
      for (const p of purchases) {
        if (p.EntityRef?.value !== vendorId) continue;
        out.push({ id: String(p.Id), kind: p.PaymentType === "Check" ? "check" : "other_purchase", amount: String(p.TotalAmt ?? ""),
          txnDate: p.TxnDate ?? "", privateNote: p.PrivateNote ?? null });
      }
      const payments = (await query(`select * from BillPayment where TxnDate >= '${q(since)}' MAXRESULTS 1000`)).BillPayment ?? [];
      for (const p of payments) {
        if (p.VendorRef?.value !== vendorId) continue;
        out.push({ id: String(p.Id), kind: "bill_payment", amount: String(p.TotalAmt ?? ""), txnDate: p.TxnDate ?? "", privateNote: p.PrivateNote ?? null });
      }
      return out;
    },
    async createCheck(input, requestId) {
      const cents = toCents(input.amount);
      if (cents === null || cents <= 0) throw new ProviderRejectedError("Invalid check amount");
      const body = await create("/purchase", {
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
      if (!id) throw new ProviderUncertainError("The QuickBooks sandbox did not return the new check");
      return { id: String(id) };
    },
    async getCheck(id) {
      const res = await service.accountingRequest("GET", `/purchase/${encodeURIComponent(id)}`);
      if (res.status === 404 || res.status === 400) return null;
      if (res.status !== 200) throw new QuickBooksSandboxError("read_failed", `QuickBooks sandbox returned ${res.status}`);
      const p = (res.body as Json)?.Purchase;
      if (!p) return null;
      const c: ProviderCheck = { id: String(p.Id), paymentType: p.PaymentType ?? "", printStatus: p.PrintStatus ?? null,
        totalAmt: fromCents(toCents(String(p.TotalAmt ?? "0")) ?? 0), vendorId: str(p.EntityRef?.value), bankAccountId: str(p.AccountRef?.value),
        remitTo: addrFrom(p.RemitToAddr), privateNote: p.PrivateNote ?? null };
      return c;
    },
  };
}
