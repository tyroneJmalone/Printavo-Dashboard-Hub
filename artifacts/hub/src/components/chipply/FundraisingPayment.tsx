import { useQuery } from "@tanstack/react-query";
import {
  getFundraisingRegister,
  getGetFundraisingRegisterQueryKey,
  type FundraisingEntry as Entry,
} from "@workspace/api-client-react";
import { useStaff } from "@/components/auth/StaffGate";
export const registerKey = getGetFundraisingRegisterQueryKey();
export function useRegister(enabled = true) {
  return useQuery({
    queryKey: registerKey,
    queryFn: ({ signal }) => getFundraisingRegister({ signal }),
    enabled,
    refetchOnMount: "always",
    refetchInterval: 60000,
    retry: false,
  });
}
export const whenET = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "America/New_York",
  }) + " ET";
export const checkDay = (date: string) =>
  date
    ? new Date(date + "T12:00:00Z").toLocaleDateString("en-US", {
        timeZone: "UTC",
      })
    : "—";
export const dollars = (amount: string) =>
  amount
    ? Number(amount).toLocaleString("en-US", {
        style: "currency",
        currency: "USD",
      })
    : "—";
export const qbUrl = (key: string) =>
  `https://app.qbo.intuit.com/app/${key.startsWith("bill:") ? "billpayment" : "check"}?txnId=${encodeURIComponent(key.split(":")[1])}`;
export const paymentTime = (e?: Entry) =>
  e?.writtenAt ? whenET(e.writtenAt) : e?.date ? checkDay(e.date) : "—";
export const paymentSort = (e?: Entry) =>
  e?.writtenAt
    ? new Date(e.writtenAt).toLocaleString("sv-SE", {
        timeZone: "America/New_York",
      })
    : e?.date;
export function PaymentBadge({ entry: e }: { entry?: Entry }) {
  if (!e) return <>—</>;
  return (
    <div className={e.warning ? "text-amber-300" : "text-emerald-300"}>
      {paymentTime(e)}
      <div className="text-xs">
        {e.warning
          ? "Needs review"
          : e.source === "Hub"
            ? "Hub"
            : "Outside Hub"}
      </div>
    </div>
  );
}
export function FundraisingPayment({ storeId }: { storeId: string }) {
  const { role } = useStaff();
  const query = useRegister(role === "admin");
  if (role !== "admin") return null;
  const e = query.data?.entries.find((x) => x.storeId === storeId);
  if (!e)
    return query.isError ? (
      <p className="text-amber-300 text-xs">
        Check history unavailable. Verify in Chipply Checks.
      </p>
    ) : null;
  return (
    <section className="rounded-xl bg-slate-900 border border-slate-800 p-4 text-sm text-slate-300 space-y-2">
      <div className="flex flex-wrap gap-3 items-center">
        <h2 className="font-semibold text-white">Fundraising check</h2>
        <span className={e.warning ? "text-amber-300" : "text-emerald-300"}>
          {e.warning ||
            (e.source === "Hub"
              ? "Written by Hub"
              : "Previously paid outside Hub")}
        </span>
      </div>
      <p>
        {e.payee} · {dollars(e.amount)} · {e.number || "No check number"}{" "}
        {e.date && `· Check date ${checkDay(e.date)}`}
      </p>
      {e.writtenAt && (
        <p>
          Written {whenET(e.writtenAt)} by {e.by}
        </p>
      )}
      {e.linkedAt && (
        <p>
          Reconciled {whenET(e.linkedAt)} by {e.by}{" "}
          {e.reason && `· ${e.reason}`}
        </p>
      )}
      <a
        href={qbUrl(e.key)}
        target="_blank"
        rel="noreferrer"
        className="text-emerald-300 hover:underline"
      >
        Open in QuickBooks ↗
      </a>
    </section>
  );
}
