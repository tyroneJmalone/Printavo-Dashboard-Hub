import { pool } from "@workspace/db";
import type {
  FundraisingEntry,
  FundraisingLinkRequest,
  FundraisingRegister,
} from "@workspace/api-zod";
import type { ChecksProvider, Review, ChecksStore } from "./types";
import { ChecksError } from "./service";
import {
  createPgSettingsStore,
  PRODUCTION_STORE_PREFIX,
} from "./productionSettings";
import { createPgChecksStore } from "./store";
import { digest, type RegisterCheck } from "./registerReads";

type Snapshot = {
  rows: RegisterCheck[];
  refreshedAt: string;
  since: string;
  unresolved: number;
};
const stop = (message: string): never => {
  throw new ChecksError(409, "register_conflict", message);
};
export function windowDates(now: Date) {
  const until = now.toLocaleDateString("en-CA", {
    timeZone: "America/New_York",
  });
  const d = new Date(until + "T00:00:00Z"),
    day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() - 6, 1);
  d.setUTCDate(
    Math.min(
      day,
      new Date(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
      ).getUTCDate(),
    ),
  );
  return { since: d.toISOString().slice(0, 10), until };
}
export function composeRegister(
  s: Snapshot,
  reviews: Review[],
  company: string,
  account: string,
): FundraisingEntry[] {
  const entries = new Map<string, FundraisingEntry>();
  for (const { marker, ...row } of s.rows) {
    entries.set(row.key, {
      ...row,
      revision: digest([company, row.revision]),
      warning:
        row.warning ||
        (marker
          ? "Hub reference without a confirmed review — investigate"
          : ""),
      source: marker ? "Hub" : "QuickBooks",
      storeId: "",
      storeName: "",
      eventId: "",
      writtenAt: "",
      linkedAt: "",
      by: "",
      reason: "",
    });
  }
  const indexed = new Map(s.rows.map((row) => [row.key, row]));
  for (const r of reviews) {
    const check = r.check,
      x = r.external;
    if (
      !check ||
      (check.company && check.company !== company) ||
      (check.account && check.account !== account)
    )
      continue;
    const key = x?.row.key ?? "check:" + check.id;
    const current = entries.get(key),
      event = [...r.events]
        .reverse()
        .find((e) => e.action === "check_created" || e.action === "reconciled");
    const writtenAt = !x && event?.action === "check_created" ? event.at : "";
    const linkedAt = x?.at ?? (!writtenAt ? event?.at : "") ?? "";
    const row = indexed.get(key);
    const date = row?.date ?? x?.row.date ?? check.date ?? "";
    const missing =
      !row &&
      s.refreshedAt &&
      check.verifiedAt < s.refreshedAt &&
      (!date || date >= s.since);
    const changed =
      row &&
      (row.amount !== check.amount ||
        (x
          ? row.payee !== x.row.payee ||
            row.date !== x.row.date ||
            row.total !== x.row.total ||
            !!row.marker
          : row.marker
            ? row.marker !== r.storeId
            : !check.company));
    const warning =
      row?.warning ||
      (missing
        ? "Not in latest refresh — verify in QuickBooks"
        : changed
          ? "Check changed — verify before relying on this link"
          : "");
    entries.set(key, {
      key,
      date,
      number:
        current?.number ??
        x?.row.number ??
        check.number ??
        (check.printStatus === "NeedToPrint" ? "Print Later" : ""),
      memo: current?.memo ?? x?.row.memo ?? r.draft?.memo ?? "",
      payee: current?.payee || x?.row.payee || r.draft?.printOnCheckName || "",
      total: row?.total ?? x?.row.total ?? check.amount,
      amount: row?.amount ?? check.amount,
      source: x ? "QuickBooks" : "Hub",
      storeId: r.storeId,
      storeName: x?.storeName ?? r.draft?.storeName ?? r.storeId,
      eventId: x?.eventId ?? r.draft?.eventId ?? "",
      writtenAt,
      linkedAt,
      by: x?.by ?? check.confirmedBy ?? event?.by ?? "",
      reason: x?.reason ?? "",
      warning,
      revision: "",
    });
  }
  return [...entries.values()].sort((a, b) =>
    (b.date || b.writtenAt).localeCompare(a.date || a.writtenAt),
  );
}
export async function recordExternal(
  store: ChecksStore,
  row: RegisterCheck,
  input: FundraisingLinkRequest,
  company: string,
  account: string,
  storeName: string,
  by: string,
) {
  const { storeId, eventId } = input,
    reason = input.reason.trim();
  if (
    !reason ||
    reason.length > 500 ||
    !eventId ||
    row.marker ||
    row.warning ||
    !row.payee ||
    !(Number(row.amount) > 0) ||
    row.key !== input.key ||
    input.revision !== digest([company, row.revision])
  )
    return stop(
      "Check details changed or incomplete. Refresh and review the check again.",
    );
  const old = await store.getReview(storeId);
  if (
    old?.check ||
    old?.uncertain ||
    old?.vendor ||
    old?.pendingConfirmation ||
    old?.approvedHash ||
    (old &&
      ["approved", "check_created", "vendor_created", "uncertain"].includes(
        old.state,
      ))
  )
    return stop(
      "This store already has a check, approval or unresolved QuickBooks activity. Review it first.",
    );
  if (
    (await store.listIntentsForStore(storeId)).some((i) =>
      ["claimed", "uncertain", "succeeded"].includes(i.state),
    )
  )
    return stop("Resolve existing QuickBooks activity first.");
  if (
    (await store.listReviews()).some(
      (r) =>
        r.check && (r.external?.row.key ?? "check:" + r.check.id) === row.key,
    )
  )
    return stop("This transaction is already linked.");
  const at = new Date().toISOString();
  const review: Review = {
    stagedAt: at,
    stagedBy: by,
    attempts: { check: 0, vendor: 0 },
    sandboxCompany: null,
    environment: "production",
    ...old,
    storeId,
    state: "check_created",
    draft: null,
    draftHash: null,
    holds: [],
    vendorPlan: { kind: "unavailable", reason: "Previously paid outside Hub" },
    approvedAt: null,
    approvedBy: null,
    approvedHash: null,
    vendor: null,
    uncertain: null,
    check: {
      id: row.key.startsWith("bill:") ? row.key : row.key.slice(6),
      amount: row.amount,
      printStatus: "External",
      verifiedAt: at,
      company,
      account,
      date: row.date,
    },
    external: { row, company, account, storeName, eventId, by, at, reason },
    events: [
      ...(old?.events ?? []),
      {
        at,
        by,
        action: "external_payment_linked",
        detail: `${row.key} · ${row.date} · ${row.payee} · $${row.amount} · ${reason}`,
      },
    ],
  };
  await store.saveReview(review);
}
export async function register(
  provider: ChecksProvider | null,
  action: "view" | "refresh" | "link",
  by: string,
  input?: FundraisingLinkRequest,
): Promise<FundraisingRegister> {
  const empty = { entries: [], account: "", refreshedAt: "", since: "" };
  if (!provider?.companyKey || !provider.fundraising) {
    if (action !== "view") return stop("Use the published Hub.");
    return {
      ...empty,
      notice: "QuickBooks history is available in the published Hub only.",
    };
  }
  const settings = await createPgSettingsStore().read();
  if (
    !settings ||
    settings.expenseAccountName.trim().toLowerCase() !== "fundraising"
  )
    return stop("Choose the Fundraising COGS account in Admin & setup first.");
  const account = settings.expenseAccountId,
    company = await provider.companyKey();
  const key = `${PRODUCTION_STORE_PREFIX}_register:${company}:${account}`;
  const store = createPgChecksStore(PRODUCTION_STORE_PREFIX);
  const view = async () => {
    const s: Snapshot = (
      await pool.query("SELECT value FROM app_settings WHERE key=$1", [key])
    ).rows[0]?.value ?? { rows: [], refreshedAt: "", since: "", unresolved: 0 };
    return {
      entries: composeRegister(s, await store.listReviews(), company, account),
      account: settings.expenseAccountName,
      refreshedAt: s.refreshedAt,
      since: s.since,
      notice: s.unresolved
        ? `${s.unresolved} checks have item-based or unclear allocations. Coverage may be incomplete. Verify in QuickBooks.`
        : "",
    };
  };
  if (action === "view") return view();
  const read = provider.fundraising;
  return store.withStoreLock("fundraising-register", async () => {
    const accounts = await provider.findAccountsByName(
      settings.expenseAccountName,
    );
    if (
      !accounts.some(
        (a) =>
          a.id === account &&
          a.active &&
          a.accountType.replace(/\s/g, "").toLowerCase() === "costofgoodssold",
      )
    )
      return stop(
        "The selected Fundraising account is not an active Cost of Goods Sold account.",
      );
    const { since, until } = windowDates(new Date());
    const snapshot = {
      since,
      refreshedAt: new Date().toISOString(),
      ...(await read(account, since, until)),
    };
    if (
      (await provider.companyKey!()) !== company ||
      (await createPgSettingsStore().read())?.expenseAccountId !== account
    )
      return stop("QuickBooks settings changed. Refresh again.");
    if (action === "link") {
      const row = snapshot.rows.find((r) => r.key === input?.key);
      if (!input || !row || !/^[-a-f0-9]{36}$/i.test(input.storeId))
        return stop("Select a current check and store.");
      await store.withStoreLock(input.storeId, async () => {
        const target = (
          await pool.query(
            "SELECT store_name FROM chipply_stores WHERE id::text=$1 AND event_id=$2 AND NOT archived AND closed_at IS NOT NULL",
            [input.storeId, input.eventId],
          )
        ).rows[0];
        if (!target)
          return stop("Store identity changed. Reload the store list.");
        await recordExternal(
          store,
          row,
          input,
          company,
          account,
          target.store_name,
          by,
        );
      });
    }
    await pool.query(
      "INSERT INTO app_settings(key,value,updated_at) VALUES($1,$2::jsonb,now()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
      [key, JSON.stringify(snapshot)],
    );
    return view();
  });
}
