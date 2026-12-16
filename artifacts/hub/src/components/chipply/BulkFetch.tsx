import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  getGetChipplyBulkFetchQueryKey,
  getListChipplyStoresQueryKey,
  useGetChipplyBulkFetch,
  queueChipplyFetch,
  type ChipplyFetchRequest,
  type ChipplyFetchJob,
  type ChipplyFetchStep,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useStaff } from "@/components/auth/StaffGate";
import { CHECKS_KEY } from "@/pages/finance/chipplyCheckTypes";
const key = getGetChipplyBulkFetchQueryKey();
export const fetchTime = (s?: string | null) =>
  s
    ? new Date(s).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
      })
    : "—";
const labels = {
  email: "Missive close emails",
  reports: "Chipply reports",
  payees: "Find past QuickBooks payees",
};
const fields = ["email", "reports", "payees"] as const;
export function useBulkFetch(ids: string[], filter: string) {
  const admin = useStaff().role === "admin";
  const cache = useQueryClient();
  const query = useGetChipplyBulkFetch({
    query: {
      queryKey: key,
      enabled: admin,
      refetchOnMount: "always",
      refetchInterval: (q) => (q.state.data?.job?.active ? 5000 : 60000),
    },
  });
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => setSelected([]), [filter]);
  const picked = ids.filter((id) => selected.includes(id));
  const job = query.data?.job;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (!job) return;
    if (wasRunning.current && !job.active) {
      for (const queryKey of [
        CHECKS_KEY,
        getListChipplyStoresQueryKey(),
        ["chipply-store-check-holds"],
        ["chipply-store-check-cycle"],
        ["chipply-account-summary"],
        ["chipply-detailed-data"],
      ])
        cache.invalidateQueries({ queryKey });
    }
    wasRunning.current = job.active;
  }, [job, cache]);
  const submit = useMutation({
    mutationFn: (input: ChipplyFetchRequest) => queueChipplyFetch(input),
    retry: false,
    onSuccess: (next, input) => {
      if (!input.retryId) setSelected([]);
      cache.setQueryData(key, { ...query.data, job: next });
      cache.invalidateQueries({ queryKey: key });
    },
    onError: () => cache.invalidateQueries({ queryKey: key }),
  });
  const times = new Map(query.data?.times.map((t) => [t.id, t]));
  const all = !!ids.length && picked.length === ids.length;
  return {
    admin,
    times,
    picked,
    all,
    job,
    live: query.data?.live,
    submit,
    error: query.isError,
    toggleAll: () => setSelected(all ? [] : ids),
    toggle: (id: string) =>
      setSelected((prev) =>
        prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id],
      ),
    clear: () => setSelected([]),
  };
}
export function BulkFetch({
  bulk: b,
}: {
  bulk: ReturnType<typeof useBulkFetch>;
}) {
  const [options, setOptions] = useState({
    email: true,
    reports: true,
    payees: false,
  });
  const [refresh, setRefresh] = useState(false);
  const [confirm, setConfirm] = useState<ChipplyFetchRequest | null>(null);
  const busy = !!b.job?.active || b.submit.isPending;
  const signature = b.picked.join(",");
  useEffect(() => setConfirm(null), [signature]);
  if (!b.admin) return null;
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3 text-sm text-slate-300">
      <div className="flex flex-wrap gap-3 items-center">
        <h2 className="font-semibold text-white">Bulk fetch</h2>
        <button
          onClick={b.toggleAll}
          className="text-emerald-300 hover:underline"
        >
          {b.all ? "Clear selection" : "Select all filtered stores"}
        </button>
        <span>{b.picked.length} selected</span>
        {!!b.picked.length && !b.all && (
          <button className="underline" onClick={b.clear}>
            Clear
          </button>
        )}
      </div>
      {b.error && (
        <p role="alert">
          Could not refresh queue or fetch times. Reload before starting a
          batch.
        </p>
      )}
      {!!b.picked.length && (
        <>
          <fieldset
            disabled={busy || !!confirm}
            className="flex gap-x-5 gap-y-2 flex-wrap"
          >
            {fields.map((k) => (
              <label key={k} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="accent-emerald-600"
                  disabled={k === "payees" && !b.live}
                  checked={options[k]}
                  onChange={() => setOptions({ ...options, [k]: !options[k] })}
                />
                {labels[k]}
              </label>
            ))}
            <select
              aria-label="Fetch mode"
              className="bg-slate-950 rounded border border-slate-700 px-2 py-1"
              value={refresh ? "all" : "missing"}
              onChange={(e) => setRefresh(e.target.value === "all")}
            >
              <option value="missing">Fetch missing only</option>
              <option value="all">Refresh all selected</option>
            </select>
          </fieldset>
          <p className="text-xs text-slate-400">
            Reports include Data Export and Account Summary. Missing only skips
            existing report pairs, recorded close emails and previous lookups.
            Payee searches run last for eligible stores and never approve
            checks.
            {!b.live
              ? " Real store payee search is available only in the published Hub."
              : ""}
          </p>
          {confirm ? (
            <div className="flex flex-wrap gap-3 items-center">
              <span>
                {refresh ? "Refresh" : "Fetch missing"} for {b.picked.length}{" "}
                stores:{" "}
                {fields
                  .filter((k) => options[k])
                  .map((k) => labels[k])
                  .join(" · ")}
                . {options.reports ? "Uses included browser time." : ""}
              </span>
              <Button
                disabled={busy || b.error}
                onClick={() => {
                  b.submit.mutate(confirm);
                  setConfirm(null);
                }}
              >
                Confirm queue
              </Button>
              <button onClick={() => setConfirm(null)}>Cancel</button>
            </div>
          ) : (
            <Button
              size="sm"
              disabled={
                busy ||
                b.error ||
                !fields.some((k) => options[k]) ||
                b.picked.length > 500
              }
              onClick={() =>
                setConfirm({ ...options, refresh, storeIds: b.picked })
              }
            >
              Review queue
            </Button>
          )}
          {b.picked.length > 500 && <p>Select up to 500 stores.</p>}
        </>
      )}
      {b.submit.isError && (
        <p role="alert" className="text-amber-300">
          Could not confirm the queue. Check the latest progress before
          retrying.
        </p>
      )}
      {b.job && (
        <Progress
          job={b.job}
          busy={busy}
          retry={() => b.submit.mutate({ retryId: b.job!.id })}
        />
      )}
      <p className="text-xs text-slate-400">
        Fetch times are Eastern. A dash means no successful fetch recorded.
        Manual report uploads don’t count as fetches.
      </p>
    </section>
  );
}
function Progress({
  job,
  busy,
  retry,
}: {
  job: ChipplyFetchJob;
  busy: boolean;
  retry: () => void;
}) {
  const cols = fields.filter((k) => job.items.some((r) => r[k]));
  const steps = job.items.flatMap((r) => cols.map((k) => r[k]!));
  const count = (...states: string[]) =>
    steps.filter((s) => states.includes(s.state)).length;
  const finished = job.items.filter((r) =>
    cols.every((k) => !["queued", "running"].includes(r[k]!.state)),
  ).length;
  const errors = count("failed", "paused", "blocked");
  return (
    <div className="border-t border-slate-800 pt-3 space-y-2">
      <div aria-live="polite" className="font-semibold text-white">
        {job.active ? "Processing" : "Last queue"} · {finished} of{" "}
        {job.items.length} stores processed · {fetchTime(job.created)}
      </div>
      <div className="flex gap-x-4 flex-wrap text-xs">
        {cols.map((k) => (
          <span key={k}>
            {labels[k]}:{" "}
            {
              job.items.filter((r) =>
                ["done", "review", "none"].includes(r[k]!.state),
              ).length
            }
          </span>
        ))}
        <span>{count("skipped")} skipped</span>
        <span>{count("none")} no matches</span>
        <span>{errors} failed, paused or blocked</span>
      </div>
      <div className="flex flex-wrap gap-3 items-center">
        {errors > 0 && !job.active && (
          <Button size="sm" variant="outline" disabled={busy} onClick={retry}>
            Retry failed, paused & blocked
          </Button>
        )}
        {cols.includes("payees") && (
          <Link
            href="/finance/chipply-checks#payee-review"
            className="text-emerald-300 underline"
          >
            Open Payee Review
          </Link>
        )}
      </div>
      <details open={job.active || errors > 0}>
        <summary className="cursor-pointer">Store results</summary>
        <div className="max-h-72 overflow-auto">
          <table className="text-xs w-full text-left">
            <thead className="sticky top-0 bg-slate-900">
              <tr>
                <th className="p-2">Store</th>
                {cols.map((k) => (
                  <th key={k} className="p-2">
                    {labels[k]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {job.items.map((r) => (
                <tr key={r.id} className="border-t border-slate-800">
                  <td className="p-2">
                    <Link
                      className="text-emerald-300"
                      href={`/chipply/${r.id}`}
                    >
                      {r.name} #{r.salesId}
                    </Link>
                  </td>
                  {cols.map((k) => (
                    <Cell key={k} step={r[k]!} />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
function Cell({ step }: { step: ChipplyFetchStep }) {
  return (
    <td
      className={`p-2 ${["failed", "paused", "blocked"].includes(step.state) ? "text-amber-300" : step.state === "done" ? "text-emerald-300" : ""}`}
    >
      {step.state === step.detail.toLowerCase()
        ? step.detail
        : `${step.state} · ${step.detail}`}
    </td>
  );
}
