import { createHash } from "node:crypto";
import { fromCents } from "./engine";

type RecordQB = Record<string, any>;
export type ReadAll = (entity: string, where: string) => Promise<RecordQB[]>;
export type RegisterCheck = {
  key: string;
  date: string;
  number: string;
  memo: string;
  payee: string;
  amount: string;
  total: string;
  warning: string;
  revision: string;
  marker: string;
};
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
function id(v: unknown) {
  if (!/^\d{1,20}$/.test(String(v)))
    throw new Error("Invalid transaction reference");
  return String(v);
}
function cents(v: unknown) {
  if (
    !/^-?\d+(\.\d{1,2})?$/.test(String(v)) ||
    !Number.isSafeInteger(Math.round(Number(v) * 100))
  )
    throw new Error("Invalid QuickBooks amount");
  return Math.round(Number(v) * 100);
}
export const digest = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
function allocation(p: RecordQB, account: string) {
  if (!Array.isArray(p.Line)) throw new Error("Missing expense details");
  let value = 0,
    found = false,
    item = false;
  for (const l of p.Line) {
    if (l.DetailType === "ItemBasedExpenseLineDetail") item = true;
    const d = l.AccountBasedExpenseLineDetail;
    if (!d && l.DetailType !== "AccountBasedExpenseLineDetail") continue;
    if (id(d?.AccountRef?.value) !== account) continue;
    found = true;
    value += cents(l.Amount);
  }
  return { value, found, item };
}
export async function readFundraising(
  all: ReadAll,
  account: string,
  since: string,
  until: string,
) {
  const where = `TxnDate >= '${since}' AND TxnDate <= '${until}'`;
  const purchases = (await all("Purchase", where)).filter(
    (p) => p.PaymentType === "Check",
  );
  const payments = (await all("BillPayment", where)).filter(
    (p) => p.PayType === "Check",
  );
  const billIds = [
    ...new Set(
      payments.flatMap((p) =>
        (p.Line ?? []).flatMap((l: RecordQB) =>
          (l.LinkedTxn ?? [])
            .filter((r: RecordQB) => r.TxnType === "Bill")
            .map((r: RecordQB) => id(r.TxnId)),
        ),
      ),
    ),
  ];
  const bills = new Map<string, RecordQB>();
  for (let i = 0; i < billIds.length; i += 40) {
    for (const b of await all(
      "Bill",
      `Id IN (${billIds
        .slice(i, i + 40)
        .map((x) => `'${x}'`)
        .join(",")})`,
    ))
      bills.set(id(b.Id), b);
  }
  const rows: RegisterCheck[] = [];
  let unresolved = 0;
  for (const p of [...purchases, ...payments]) {
    const bill = p.PayType === "Check";
    const total = cents(p.TotalAmt);
    if (total === 0 && !p.Line?.length) continue;
    let amount = 0,
      found = false,
      ambiguous = false,
      unknown = false;
    if (!bill) {
      const a = allocation(p, account);
      amount = a.value;
      found = a.found;
      unknown = a.item;
    } else {
      let paid = 0;
      for (const line of p.Line) {
        const refs = line.LinkedTxn ?? [];
        if (refs.length !== 1 || refs[0].TxnType !== "Bill") {
          ambiguous = true;
          continue;
        }
        const b = bills.get(id(refs[0].TxnId));
        if (!b) {
          unknown = true;
          continue;
        }
        const a = allocation(b, account),
          part = cents(line.Amount),
          full = cents(b.TotalAmt);
        paid += part;
        unknown ||= a.item;
        if (!a.found) continue;
        found = true;
        if (full === part) amount += a.value;
        else if (full === a.value) amount += part;
        else ambiguous = true;
      }
      ambiguous ||= paid !== total;
    }
    if (unknown || ambiguous) unresolved++;
    if (!found) continue;
    const memo = text(p.PrivateNote),
      marker =
        [memo, ...p.Line.map((l: RecordQB) => text(l.Description))]
          .join(" ")
          .match(/\[hub-chipply-check:([^\]]+)\]/)?.[1] ?? "";
    const date = text(p.TxnDate);
    if (!/^\d{4}-\d\d-\d\d$/.test(date))
      throw new Error("Missing transaction date");
    const row = {
      key: (bill ? "bill:" : "check:") + id(p.Id),
      date,
      number:
        text(p.DocNumber) ||
        (p.PrintStatus === "NeedToPrint" ? "Print Later" : ""),
      memo: memo.replace(/\[hub-chipply-check:[^\]]+\]/g, "").trim(),
      payee: text((p.EntityRef ?? p.VendorRef)?.name),
      total: fromCents(total),
      amount: ambiguous ? "" : fromCents(amount),
      marker,
      warning:
        total <= 0 || /\bvoid(?:ed)?\b/i.test(memo)
          ? "Void or nonpositive check"
          : unknown || ambiguous
            ? "Verify allocation in QuickBooks"
            : amount <= 0 || amount > total
              ? "Verify amount in QuickBooks"
              : "",
    };
    rows.push({
      ...row,
      revision: digest([
        account,
        row,
        p.SyncToken,
        p.EntityRef?.value,
        p.VendorRef?.value,
      ]),
    });
  }
  return { rows, unresolved };
}
