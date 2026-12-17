import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudDownload, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { CHECKS_KEY, when, type Candidate } from "./chipplyCheckTypes";

type Run = {
  id: string;
  salesId: string;
  finishedAt: string | null;
  state: string;
  message: string;
  restage?: string;
};
type Status = { ready: boolean; busy: boolean; runs: Run[] };

export function ReportRefresh({
  candidate: c,
  staging,
}: {
  candidate: Candidate;
  staging: boolean;
}) {
  const cache = useQueryClient();
  const path = `/finance/chipply-report-fetch/stores/${encodeURIComponent(c.storeId)}`;
  const key = ["chipply-report-fetch-store", c.storeId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => apiFetch<Status>(path),
    refetchOnMount: "always",
    refetchInterval: (x) =>
      x.state.data?.runs[0]?.state === "running" || x.state.data?.busy
        ? 4000
        : false,
  });
  const start = useMutation({
    mutationFn: () =>
      apiFetch<{ run: Run }>(`${path}/run`, {
        method: "POST",
        body: JSON.stringify({ restage: true, salesId: c.eventId }),
      }),
    onSuccess: ({ run }) => {
      cache.setQueryData<Status>(
        key,
        (old) =>
          old && {
            ...old,
            runs: [run, ...old.runs.filter((r) => r.id !== run.id)],
          },
      );
      cache.invalidateQueries({ queryKey: key });
    },
  });
  const last = q.data?.runs[0];
  const imported = q.data?.runs.find(
    (r) => r.salesId === c.eventId && r.state === "imported",
  );
  const fetchedAt = imported?.finishedAt ?? c.fetchedAt;
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!last || !last.finishedAt || seen.current === last.id) return;
    seen.current = last.id;
    cache.invalidateQueries({ queryKey: CHECKS_KEY });
    for (const prefix of [
      "chipply-account-summary",
      "chipply-detailed-data",
      "chipply-store-check-holds",
      "chipply-store-check-cycle",
    ])
      cache.invalidateQueries({ queryKey: [prefix, c.storeId] });
  }, [cache, c.storeId, last]);
  const running = start.isPending || last?.state === "running";
  const locked =
    c.review &&
    (c.review.check ||
      c.review.vendor ||
      ["approved", "uncertain", "vendor_created", "check_created"].includes(
        c.review.state,
      ));
  const why = !c.eventId
    ? "Missing Sales ID."
    : locked
      ? "Refresh is unavailable for approved or locked checks."
      : q.isError
        ? "Cannot check download status."
        : !q.data
          ? "Checking download status…"
          : !q.data.ready
            ? "Enable downloads and sign in to Chipply under Admin & setup."
            : q.data.busy
              ? "Another download is running."
              : null;
  return (
    <section className="space-y-2 rounded-lg border border-slate-800 bg-slate-900 p-3 text-xs text-slate-400">
      <p className="font-semibold text-slate-200">Account Summary</p>
      <p>
        Last saved:{" "}
        {c.summarySavedAt ? `${when(c.summarySavedAt)} ET` : "Not imported"}
      </p>
      <p>
        Last successful download:{" "}
        {fetchedAt ? `${when(fetchedAt)} ET` : "Not recorded"}
      </p>
      <p>
        Re-stage uses saved reports. Refresh downloads both reports from Chipply
        first.
      </p>
      <Button
        size="sm"
        variant="outline"
        className="border-slate-700 text-slate-200"
        disabled={!!why || running || staging}
        onClick={() => start.mutate()}
      >
        {running ? (
          <Loader2 className="mr-2 animate-spin" size={14} />
        ) : (
          <CloudDownload className="mr-2" size={14} />
        )}
        {running ? "Downloading reports…" : "Refresh & Re-stage"}
      </Button>
      <div role="status">
        {why && <p>{why}</p>}
        {running && (
          <p>You can close this drawer while the download finishes.</p>
        )}
        {start.error && <p className="text-red-300">{start.error.message}</p>}
        {!running &&
          last &&
          last.salesId === c.eventId &&
          (last.restage || last.state !== "imported") && (
            <p
              className={
                last.restage === "staged"
                  ? "text-emerald-300"
                  : "text-amber-300"
              }
            >
              {when(last.finishedAt)} ET · {last.message}
            </p>
          )}
      </div>
    </section>
  );
}
