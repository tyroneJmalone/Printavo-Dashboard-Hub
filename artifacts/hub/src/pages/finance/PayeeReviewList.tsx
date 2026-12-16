import { useEffect, useRef } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetChipplyBulkFetchQueryKey,
  useGetChipplyBulkFetch,
} from "@workspace/api-client-react";
import { CHECKS_KEY, type Candidate, when } from "./chipplyCheckTypes";
import { PayeeLookupPanel } from "./ChipplyPayeeLookup";

export function PayeeReviewList({
  candidates,
  canRead,
  isProd,
}: {
  candidates: Candidate[];
  canRead: boolean;
  isProd: boolean;
}) {
  const cache = useQueryClient();
  const q = useGetChipplyBulkFetch({
    query: {
      queryKey: getGetChipplyBulkFetchQueryKey(),
      refetchOnMount: "always",
      refetchInterval: (q) => (q.state.data?.job?.active ? 8000 : 60000),
    },
  });
  const job = q.data?.job;
  const version = job?.items.filter(
    (i) => i.payees && !["queued", "running"].includes(i.payees.state),
  ).length;
  useEffect(() => {
    if (version) cache.invalidateQueries({ queryKey: CHECKS_KEY });
  }, [version, job?.id, cache]);
  const list = candidates.filter(
    (c) =>
      c.review?.payeeLookup &&
      !c.review.vendor &&
      !c.review.check &&
      c.review.state === "held" &&
      (c.review.payeePick
        ? c.sourceHolds.some(h => h.confirmationToken)
        : c.review.holds.some(h => h.code === "missing_notes_no_verified_prior_check")),
  );
  const attention =
    job?.items.filter(
      (i) =>
        i.payees && ["failed", "blocked", "paused"].includes(i.payees.state),
    ) ?? [];
  const focus = useRef<HTMLElement>(null);
  useEffect(() => {
    if (window.location.hash === "#payee-review")
      focus.current?.scrollIntoView();
  }, []);
  return (
    <section
      ref={focus}
      id="payee-review"
      className="scroll-mt-20 rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-2 text-sm text-slate-300"
    >
      <h2 className="font-semibold text-white">Payee Review · {list.length}</h2>
      <p className="text-xs text-slate-400">
        {job?.active ? "Store fetch queue running. " : ""}Open a store to
        compare previous checks and select a payee with a reason. Saving a payee
        never approves a check.{" "}
        <Link className="text-emerald-300 underline" href="/chipply">
          Queue searches in Chipply Stores
        </Link>
      </p>
      {q.isError && <p role="alert">Could not refresh the latest queue.</p>}
      {!!attention.length && (
        <details className="text-amber-300">
          <summary className="cursor-pointer">
            {attention.length} blocked or failed in the latest queue
          </summary>
          {attention.map((i) => (
            <p key={i.id}>
              <Link href={`/chipply/${i.id}`} className="underline">
                {i.name}
              </Link>{" "}
              · {i.payees?.detail}
            </p>
          ))}
        </details>
      )}
      {list.map((c) => {
        const review = c.review!,
          lookup = review.payeeLookup!,
          suggestions = lookup.suggestions;
        const eligible =
          c.eligible &&
          (review.payeePick ? c.sourceHolds.some(h => h.confirmationToken) : c.sourceHolds.some(
            (h) => h.code === "missing_notes_no_verified_prior_check",
          )) &&
          !c.sourceHolds.some(
            (h) =>
              !h.fragment && ![
                "missing_notes_no_verified_prior_check",
                "accounts_missing",
              ].includes(h.code),
          );
        return (
          <details key={c.storeId} className="border-t border-slate-800 py-2">
            <summary className="cursor-pointer">
              <span className="font-semibold text-white">{c.storeName}</span> #
              {c.eventId} ·{" "}
              {review.payeePick ? "Confirm mailing address" : suggestions.length === 0
                ? "No matches"
                : suggestions.length === 1
                  ? suggestions[0].displayName
                  : `${suggestions.length} possible matches`}{" "}
              <span className="text-xs text-slate-400">
                · {when(lookup.at)}
              </span>
            </summary>
            <div className="mt-2 space-y-2">
              {eligible ? (
                <PayeeLookupPanel
                  sourceHolds={c.sourceHolds}
                  review={review}
                  qbLabel={isProd ? "QuickBooks" : "sandbox"}
                  canRead={canRead}
                />
              ) : (
                <p>
                  Review current store instructions and reports before selecting
                  a payee.
                </p>
              )}
              {c.hubStore && (
                <Link
                  className="text-emerald-300 underline"
                  href={`/chipply/${c.hubStore.id}`}
                >
                  Open store Notes
                </Link>
              )}
            </div>
          </details>
        );
      })}
    </section>
  );
}
