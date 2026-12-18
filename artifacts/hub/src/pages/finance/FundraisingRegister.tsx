import { useState } from "react";
import { Link } from "wouter";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  linkFundraisingCheck,
  refreshFundraisingRegister,
  type FundraisingEntry as Entry,
  type FundraisingLinkRequest,
  useListChipplyStores,
} from "@workspace/api-client-react";
import {
  checkDay,
  dollars,
  whenET,
  qbUrl,
  registerKey,
  useRegister,
} from "@/components/chipply/FundraisingPayment";
import { useListSort } from "@/components/chipply/useListSort";
import { Button } from "@/components/ui/button";
import { CHECKS_KEY, type Candidate } from "./chipplyCheckTypes";
const field =
  "bg-slate-950 text-sm border border-slate-700 rounded-md px-2 py-2 min-w-0";
const errorText = (e: unknown) =>
  (e as { data?: { error?: string } })?.data?.error ||
  "Could not verify register. Reload before continuing.";
export function FundraisingRegister({
  candidates,
}: {
  candidates: Candidate[];
}) {
  const cache = useQueryClient(),
    query = useRegister(),
    data = query.data;
  const [selected, pick] = useState<Entry | null>(null),
    [message, setMessage] = useState("");
  const [f, set] = useState({
    q: "",
    source: "",
    linked: "",
    from: "",
    to: "",
    min: "",
    max: "",
  });
  const update = useMutation({
    mutationFn: (link?: FundraisingLinkRequest) =>
      link ? linkFundraisingCheck(link) : refreshFundraisingRegister(),
    retry: false,
    onSuccess: async (next, link) => {
      await cache.cancelQueries({ queryKey: registerKey });
      cache.setQueryData(registerKey, next);
      pick(null);
      setMessage(
        link
          ? "Previously paid outside Hub. Store linked and further checks blocked."
          : "QuickBooks refresh complete.",
      );
      if (link) {
        for (const queryKey of [
          CHECKS_KEY,
          ["chipply-store-check-holds", link.storeId],
          ["chipply-store-check-cycle", link.storeId],
        ])
          cache.invalidateQueries({ queryKey });
      }
    },
  });
  const rows = (data?.entries ?? []).filter((r) => {
    const date =
      r.date ||
      (r.writtenAt
        ? new Date(r.writtenAt).toLocaleDateString("en-CA", {
            timeZone: "America/New_York",
          })
        : "");
    return (
      [r.payee, r.number, r.memo, r.storeName, r.eventId]
        .join(" ")
        .toLowerCase()
        .includes(f.q.trim().toLowerCase()) &&
      (!f.source || r.source === f.source) &&
      (!f.linked || (r.storeId ? "Linked" : "Unlinked") === f.linked) &&
      (!f.from || date >= f.from) &&
      (!f.to || (date && date <= f.to)) &&
      (!f.min || (r.amount && +r.amount >= +f.min)) &&
      (!f.max || (r.amount && +r.amount <= +f.max))
    );
  });
  const table = useListSort(rows, [
    { label: "Check date", value: (r) => r.date || r.writtenAt },
    { label: "Check #", value: (r) => r.number },
    { label: "Payee", value: (r) => r.payee },
    {
      label: "Fundraising",
      value: (r) => (r.amount ? +r.amount : null),
      right: true,
    },
    { label: "Source", value: (r) => r.source },
    { label: "Chipply store", value: (r) => r.storeName },
  ]);
  const sum = (source?: string) =>
    dollars(
      String(
        rows.reduce(
          (n, r) =>
            n +
            (!r.warning && (!source || r.source === source)
              ? Math.round(+r.amount * 100)
              : 0),
          0,
        ) / 100,
      ),
    );
  if (query.isLoading) return <p>Loading saved checks…</p>;
  if (!data)
    return (
      <p role="alert" className="text-amber-200">
        {errorText(query.error)}
      </p>
    );
  return (
    <section className="space-y-4 text-sm text-slate-300">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg text-white font-semibold">
            Fundraising check register
          </h2>
          <p className="text-xs text-slate-400">
            {data.refreshedAt
              ? `QuickBooks since ${checkDay(data.since)} · Last refresh ${whenET(data.refreshedAt)}`
              : "Import six months of QuickBooks history to include outside checks."}{" "}
            Confirmed Hub checks appear automatically.
          </p>
        </div>
        <Button
          disabled={!data.account || update.isPending || !!selected}
          onClick={() => {
            setMessage("");
            update.mutate(undefined);
          }}
          className="bg-emerald-700 text-white hover:bg-emerald-600"
        >
          {update.isPending
            ? "Verifying…"
            : data.refreshedAt
              ? "Refresh from QuickBooks"
              : "Import last 6 months"}
        </Button>
      </div>
      {data.notice && <p className="text-amber-300">{data.notice}</p>}
      {query.isError && (
        <p role="alert">
          Saved view may be out of date. Reload before linking.
        </p>
      )}
      {message && (
        <p role="status" className="text-emerald-300">
          {message}
        </p>
      )}
      {update.error && (
        <p className="text-amber-200" role="alert">
          {errorText(update.error)} Showing last saved results.
        </p>
      )}
      {selected && (
        <LinkPayment
          row={selected}
          candidates={candidates}
          entries={data.entries}
          pending={update.isPending}
          cancel={() => {
            pick(null);
            update.reset();
          }}
          submit={(input) => update.mutate(input)}
        />
      )}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          ["Fundraising total", sum()],
          ["Hub written", sum("Hub")],
          ["Outside Hub", sum("QuickBooks")],
          ["Unlinked checks", rows.filter((r) => !r.storeId).length],
        ].map(([title, value]) => (
          <div
            key={title}
            className="rounded-xl border border-slate-800 bg-slate-900 p-3"
          >
            <div className="text-xs text-slate-400">{title}</div>
            <div className="text-lg font-semibold text-white tabular-nums">
              {value}
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2 items-end">
        <input
          className={field + " grow"}
          aria-label="Search checks"
          placeholder="Payee, check #, memo or store"
          value={f.q}
          onChange={(e) => set({ ...f, q: e.target.value })}
        />
        {(["source", "linked"] as const).map((k) => (
          <select
            key={k}
            aria-label={k}
            className={field}
            value={f[k]}
            onChange={(e) => set({ ...f, [k]: e.target.value })}
          >
            <option value="">
              {k === "source" ? "All sources" : "All links"}
            </option>
            {(k === "source"
              ? ["Hub", "QuickBooks"]
              : ["Linked", "Unlinked"]
            ).map((t) => (
              <option key={t} value={t}>
                {t === "QuickBooks" ? "Outside Hub" : t}
              </option>
            ))}
          </select>
        ))}
        {(["from", "to", "min", "max"] as const).map((k) => (
          <label key={k} className="grid gap-1 capitalize text-xs">
            {k}
            {["min", "max"].includes(k) ? " $" : ""}
            <input
              className={field + (["min", "max"].includes(k) ? " w-24" : "")}
              type={["min", "max"].includes(k) ? "number" : "date"}
              value={f[k]}
              onChange={(e) => set({ ...f, [k]: e.target.value })}
            />
          </label>
        ))}
        <button
          className="p-2 underline"
          onClick={() =>
            set({
              q: "",
              source: "",
              linked: "",
              from: "",
              to: "",
              min: "",
              max: "",
            })
          }
        >
          Clear
        </button>
      </div>
      <p className="text-xs text-slate-400">
        {rows.length} checks · Totals use fundraising allocations only and
        exclude warnings. A check record does not confirm mailing or clearance.
      </p>
      <div className="overflow-x-auto rounded-xl border border-slate-800">
        <table className="w-full text-left min-w-[800px]">
          <thead className="bg-slate-900 text-xs text-slate-300">
            <tr>{table.headers}</tr>
          </thead>
          <tbody>
            {table.sorted.map((r) => (
              <tr
                key={r.key}
                className="border-t border-slate-800 align-top [&>td]:p-3"
              >
                <td>
                  {checkDay(r.date)}
                  {r.writtenAt && (
                    <p className="text-xs text-slate-400">
                      Written {whenET(r.writtenAt)} · {r.by}
                    </p>
                  )}
                </td>
                <td>
                  <a
                    className="text-emerald-300 hover:underline"
                    href={qbUrl(r.key)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {r.number || "Open"} ↗
                  </a>
                  {r.key.startsWith("bill:") && (
                    <p className="text-xs">Bill payment</p>
                  )}
                </td>
                <td className="max-w-xs break-words">
                  <b className="text-white">{r.payee || "Payee unavailable"}</b>
                  <p className="text-xs text-slate-400">{r.memo}</p>
                  {r.warning && (
                    <p className="text-xs text-amber-200">{r.warning}</p>
                  )}
                </td>
                <td className="text-right tabular-nums">
                  {dollars(r.amount)}
                  {r.total !== r.amount && (
                    <p className="text-xs">of {dollars(r.total)}</p>
                  )}
                </td>
                <td>{r.source === "Hub" ? "Hub" : "Outside Hub"}</td>
                <td className="max-w-xs">
                  {r.storeId ? (
                    <>
                      <Link
                        className="text-emerald-300 hover:underline"
                        href={`/chipply/${r.storeId}`}
                      >
                        {r.storeName} · {r.eventId}
                      </Link>
                      {r.linkedAt && (
                        <p className="text-xs text-slate-400 break-words">
                          Reconciled {whenET(r.linkedAt)} · {r.by} · {r.reason}
                        </p>
                      )}
                    </>
                  ) : r.warning || !r.payee ? (
                    "Not linked"
                  ) : (
                    <button
                      className="text-emerald-300 underline"
                      disabled={!!selected || query.isError || update.isPending}
                      onClick={() => {
                        pick(r);
                        setMessage("");
                        requestAnimationFrame(() =>
                          document
                            .getElementById("register-link")
                            ?.scrollIntoView({ block: "center" }),
                        );
                      }}
                    >
                      Link to store
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && (
          <p className="p-6 text-center">No matching saved checks.</p>
        )}
      </div>
    </section>
  );
}
function LinkPayment({
  row,
  candidates,
  entries,
  pending,
  cancel,
  submit,
}: {
  row: Entry;
  candidates: Candidate[];
  entries: Entry[];
  pending: boolean;
  cancel: () => void;
  submit: (v: FundraisingLinkRequest) => void;
}) {
  const stores = useListChipplyStores(),
    [id, setId] = useState(""),
    [reason, note] = useState(""),
    [confirmed, confirm] = useState(false);
  const available = (stores.data?.stores ?? [])
    .map((r) => r.store)
    .filter(
      (s) =>
        s.closedAt && s.eventId && !entries.some((e) => e.storeId === s.id),
    );
  const store = available.find((s) => s.id === id),
    candidate = candidates.find((c) => c.storeId === id),
    amount = candidate?.review?.draft?.amount ?? candidate?.amount;
  return (
    <section
      id="register-link"
      className="space-y-3 rounded-xl border border-emerald-800 bg-slate-900 p-4"
    >
      <h3 className="font-semibold text-white">
        Link {row.number || row.key} · {row.payee} · {dollars(row.amount)} ·{" "}
        {checkDay(row.date)}
      </h3>
      <select
        className={field + " w-full"}
        value={id}
        aria-label="Chipply store"
        onChange={(e) => {
          setId(e.target.value);
          note("");
          confirm(false);
        }}
      >
        <option value="">
          {stores.isError
            ? "Could not load stores"
            : stores.isLoading
              ? "Loading…"
              : "Choose a closed store by Sales ID"}
        </option>
        {available.map((s) => (
          <option key={s.id} value={s.id}>
            {s.storeName} · {s.eventId} · {s.closedAt?.slice(0, 10)}
          </option>
        ))}
      </select>
      {store && (
        <p className="text-amber-200">
          {store.storeName} · Sales ID {store.eventId} ·{" "}
          {amount
            ? `Draft ${dollars(amount)} ${amount !== row.amount ? "— amount differs" : ""}`
            : "No verified draft amount"}
          . Confirm the full payout independently. This removes the store from
          This Week and blocks another check. No QuickBooks changes.
        </p>
      )}
      <input
        className={field + " w-full"}
        maxLength={500}
        aria-label="Reason"
        placeholder="How did you verify this payout?"
        value={reason}
        onChange={(e) => note(e.target.value)}
      />
      <label className="block">
        <input
          type="checkbox"
          disabled={!store}
          checked={confirmed}
          onChange={(e) => confirm(e.target.checked)}
        />{" "}
        I verified this check covers this store’s full payout.
      </label>
      <Button
        disabled={!store || !reason.trim() || !confirmed || pending}
        onClick={() =>
          store &&
          submit({
            storeId: id,
            eventId: store.eventId!,
            key: row.key,
            revision: row.revision,
            reason,
          })
        }
      >
        {pending ? "Verifying…" : "Confirm previously paid"}
      </Button>{" "}
      <button disabled={pending} onClick={cancel}>
        Cancel
      </button>
    </section>
  );
}
