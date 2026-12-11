/**
 * Saved-session Chipply report test — synthetic provider and in-memory store
 * only. No network, no database, no Browserbase or Chipply account is touched.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertSafeSessionBody } from "../src/lib/finance/reportBrowser/browserbase";
import {
  createSyntheticPilotProvider, pilotFetchSessionBody, pilotSignInSessionBody, SYNTHETIC_SCENARIOS, type PageSnapshot,
} from "../src/lib/finance/reportBrowser/chipplyReportProvider";
import { checkSnapshot } from "../src/lib/finance/reportBrowser/chipplyReportCheck";
import { createChipplyReportPilot, type PilotRecord } from "../src/lib/finance/reportBrowser/chipplyReportPilot";

const STORES = [
  { storeId: "syn-1001", salesId: "900101", storeName: "Synthetic Falcons Booster Store", fundraisingTotal: "1250.00", finalizedAt: "2026-11-22" },
  { storeId: "syn-1003", salesId: "900103", storeName: "Synthetic Hawks Hockey Store", fundraisingTotal: "900.00", finalizedAt: "2026-11-16" },
];
const A = "tyler@example.test", B = "other-admin@example.test";

function setup(opts: { minutesUsed?: number; isDeployment?: boolean; includedMinutes?: number; planName?: string } = {}) {
  let t = new Date("2026-12-05T15:00:00Z").getTime();
  const clock = { advance(ms: number) { t += ms; } };
  let rec: PilotRecord | null = null;
  const store = { async load() { return rec ? structuredClone(rec) : null; }, async save(r: PilotRecord) { rec = structuredClone(r); }, get raw() { return rec; } };
  let options = STORES.map(({ storeId, salesId, storeName }) => ({ storeId, salesId, storeName }));
  const provider = createSyntheticPilotProvider({ stores: STORES, takeoverUrls: true, minutesUsed: opts.minutesUsed, includedMinutes: opts.includedMinutes, planName: opts.planName });
  const events: string[] = [];
  const pilot = createChipplyReportPilot({
    provider, store, stores: async () => options, isDeployment: opts.isDeployment,
    now: () => new Date(t), onEvent: (k) => events.push(k),
  });
  return { pilot, provider, store, events, clock, setStores(o: typeof options) { options = o; } };
}
async function signedIn(env = setup(), who = A) {
  await env.pilot.setEnabled(who, true);
  await env.pilot.giveConsent(who, { storeId: "syn-1001", salesId: "900101", acknowledged: true });
  await env.pilot.createProfile(who);
  const started = await env.pilot.startSignIn(who);
  await env.pilot.finishSignIn(who);
  return { ...env, started };
}

test("session bodies: sign-in saves to the dedicated profile, fetch is read-only; both keep every safety setting", () => {
  const s = pilotSignInSessionBody("ctx1"), f = pilotFetchSessionBody("ctx1");
  for (const b of [s, f]) {
    assertSafeSessionBody(b);
    assert.equal(b.browserSettings.recordSession, false); assert.equal(b.browserSettings.logSession, false);
    assert.equal(b.browserSettings.solveCaptchas, false); assert.equal(b.proxies, false); assert.equal(b.keepAlive, false);
    assert.deepEqual(b.browserSettings.allowedDomains, ["manage.chipply.com"]);
  }
  assert.deepEqual(s.browserSettings.context, { id: "ctx1", persist: true });
  assert.deepEqual(f.browserSettings.context, { id: "ctx1", persist: false }, "fetch can never write the saved state");
  assert.ok(s.timeout <= 600 && f.timeout <= 120);
  assert.notEqual(s.userMetadata.purpose, f.userMetadata.purpose);
});

test("off by default: nothing works and the provider is never called until an admin turns it on", async () => {
  const { pilot, provider } = setup();
  const st = await pilot.status(A);
  assert.equal(st.enabled, false); assert.equal(st.mode, "synthetic"); assert.equal(st.liveAvailable, false);
  await assert.rejects(pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101", acknowledged: true }), /off/);
  await assert.rejects(pilot.createProfile(A), /off/);
  await assert.rejects(pilot.fetchReport(A, { salesId: "900101" }), /off/);
  assert.equal(provider.calls.length, 0);
});

test("published deployments refuse every action", async () => {
  const { pilot, provider } = setup({ isDeployment: true });
  await assert.rejects(pilot.setEnabled(A, true), /outside development/);
  await assert.rejects(pilot.fetchReport(A, { salesId: "900101" }), /outside development/);
  assert.equal(provider.calls.length, 0);
});

test("consent needs the acknowledgement, one listed store and the exact Sales ID", async () => {
  const { pilot, provider } = setup();
  await pilot.setEnabled(A, true);
  await assert.rejects(pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101" }), /consent statement/);
  await assert.rejects(pilot.giveConsent(A, { storeId: "nope", salesId: "900101", acknowledged: true }), /Select one store/);
  await assert.rejects(pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900103", acknowledged: true }), /does not exactly match/);
  await assert.rejects(pilot.giveConsent(A, { storeId: "syn-1001", salesId: "90010", acknowledged: true }), /does not exactly match/);
  const st = await pilot.giveConsent(A, { storeId: "syn-1001", salesId: " 900101 ", acknowledged: true });
  assert.equal(st.consent?.salesId, "900101"); assert.equal(st.consent?.yours, true);
  assert.equal(provider.calls.length, 0, "consent alone creates nothing");
});

test("two distinct sessions: interactive sign-in, then a NEW headless fetch with no live view", async () => {
  const env = await signedIn();
  const { pilot, provider, store, started } = env;
  assert.match(started.takeover.url!, /^https:\/\/synthetic\.invalid\//);
  const out = await pilot.fetchReport(A, { salesId: "900101", scenario: "finalized" });
  assert.equal(out.ok, true, JSON.stringify(out));
  const signIn = provider.calls.find(c => c.op === "start_signin")!;
  const fetch = provider.calls.find(c => c.op === "fetch")!;
  assert.notEqual(signIn.sessionId, fetch.sessionId, "separate sessions");
  assert.equal(signIn.contextId, fetch.contextId, "same dedicated profile");
  assert.equal(fetch.liveView, false);
  assert.ok(!provider.calls.some(c => c.op === "takeover_link" && c.sessionId === fetch.sessionId), "no live view for the fetch");
  assert.equal(fetch.body!.browserSettings.context!.persist, false);
  assert.ok(provider.calls.findIndex(c => c.op === "close_signin") < provider.calls.findIndex(c => c.op === "fetch"), "sign-in closed before fetch");
  assert.deepEqual([...new Set(provider.calls.map(c => c.op))].sort(),
    ["close_signin", "create_context", "fetch", "free_minutes", "start_signin", "takeover_link"], "no cookie, credential or other operation exists");
  if (out.ok) {
    assert.equal(out.draft.salesId, "900101"); assert.equal(out.draft.storeName, "Synthetic Falcons Booster Store");
    assert.equal(out.draft.report.fundraisingTotal, "1250.00"); assert.equal(out.draft.report.status, "finalized");
    assert.equal(out.draft.source.kind, "chipply_fundraising_report"); assert.equal(out.draft.source.host, "manage.chipply.com");
    assert.equal(out.draft.closeEmailAmountUsed, false); assert.equal(out.draft.paymentStaged, false); assert.equal(out.draft.staffReviewRequired, true);
    assert.match(out.draft.ref, /^rpt_[a-f0-9]{12}$/);
  }
  assert.ok(!JSON.stringify(store.raw).includes("synthetic.invalid/takeover"), "takeover link never stored");
});

test("fetch is refused before sign-in is finished, while it is open, or for any other Sales ID — without opening a session", async () => {
  const env = setup();
  const { pilot, provider } = env;
  await pilot.setEnabled(A, true);
  await pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101", acknowledged: true });
  await pilot.createProfile(A);
  await assert.rejects(pilot.fetchReport(A, { salesId: "900101" }), /Sign in once/);
  await pilot.startSignIn(A);
  await assert.rejects(pilot.fetchReport(A, { salesId: "900101" }), /separate session/);
  await pilot.finishSignIn(A);
  await assert.rejects(pilot.fetchReport(A, { salesId: "900103" }), /consented Sales ID/);
  await assert.rejects(pilot.fetchReport(A, { salesId: "900101", scenario: "do_anything" }), /Unknown synthetic scenario/);
  assert.equal(provider.calls.filter(c => c.op === "fetch").length, 0);
});

test("fails closed on every unexpected page", async () => {
  const expected: Record<string, string> = {
    login_challenge: "login_challenge", changed_store: "changed_store", missing_report: "missing_report",
    not_finalized: "not_finalized", unapproved_redirect: "unapproved_redirect", ambiguous: "ambiguous", provider_policy: "provider_policy",
  };
  for (const [scenario, code] of Object.entries(expected)) {
    const { pilot } = await signedIn();
    const out = await pilot.fetchReport(A, { salesId: "900101", scenario });
    assert.equal(out.ok, false, scenario);
    if (!out.ok) assert.equal(out.stop.code, code, scenario);
    const st = await pilot.status(A);
    if (scenario === "login_challenge") assert.equal(st.profile?.signedInAt, null, "a challenge requires a person to sign in again");
  }
});

test("page text is data: instruction-like payee notes are flagged and nothing else changes", async () => {
  const { pilot, provider } = await signedIn();
  const before = provider.calls.length;
  const out = await pilot.fetchReport(A, { salesId: "900101", scenario: "untrusted_notes" });
  assert.equal(out.ok, true);
  if (out.ok) {
    assert.equal(out.draft.payeeNotes.untrusted, true); assert.equal(out.draft.payeeNotes.instructionLike, true);
    assert.equal(out.draft.report.fundraisingTotal, "1250.00", "total comes from the report field, not from note text");
    assert.equal(out.draft.paymentStaged, false);
  }
  assert.deepEqual(provider.calls.slice(before).map(c => c.op), ["free_minutes", "fetch"], "notes caused no further action");
  const ok = await pilot.fetchReport(A, { salesId: "900101", scenario: "finalized" });
  if (ok.ok) assert.equal(ok.draft.payeeNotes.instructionLike, false);
});

test("consent is bound to the admin who gave it; another admin can only disconnect", async () => {
  const env = setup();
  const { pilot, provider } = env;
  await pilot.setEnabled(A, true);
  await pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101", acknowledged: true });
  await assert.rejects(pilot.createProfile(B), /another admin/);
  await pilot.createProfile(A);
  await assert.rejects(pilot.startSignIn(B), /another admin/);
  await pilot.startSignIn(A);
  await assert.rejects(pilot.reissueLink(B), /Only the admin who started/);
  await assert.rejects(pilot.finishSignIn(B), /Only the admin who started/);
  assert.match((await pilot.reissueLink(A)).url!, /synthetic\.invalid/);
  await pilot.finishSignIn(A);
  await assert.rejects(pilot.fetchReport(B, { salesId: "900101" }), /another admin/);
  await assert.rejects(pilot.giveConsent(B, { storeId: "syn-1003", salesId: "900103", acknowledged: true }), /Disconnect and delete/);
  assert.equal((await pilot.status(B)).consent?.yours, false);
  const st = await pilot.disconnect(B);
  assert.equal(st.profile, null); assert.equal(st.consent, null);
  assert.ok(provider.calls.some(c => c.op === "delete_context"));
});

test("a store that changes after consent stops everything and deletes the profile", async () => {
  const env = await signedIn();
  env.setStores([{ storeId: "syn-1001", salesId: "900101", storeName: "Renamed Store" }]);
  await assert.rejects(env.pilot.fetchReport(A, { salesId: "900101" }), /changed since consent/);
  const st = await env.pilot.status(A);
  assert.equal(st.profile, null); assert.equal(st.consent, null);
  assert.equal(env.provider.calls.filter(c => c.op === "fetch").length, 0);
});

test("expiry and disconnect: unfinished sign-in, unused profile, saved profile and turning off all delete the profile", async () => {
  { // sign-in window passes without Finish
    const env = setup(); const { pilot, provider, clock } = env;
    await pilot.setEnabled(A, true);
    await pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101", acknowledged: true });
    await pilot.createProfile(A);
    const { takeover } = await pilot.startSignIn(A);
    assert.ok(new Date(takeover.expiresAt).getTime() - new Date("2026-12-05T15:00:00Z").getTime() <= 300_000, "link lasts at most 5 minutes");
    clock.advance(601_000);
    const st = await pilot.status(A);
    assert.equal(st.signIn, null); assert.equal(st.profile, null);
    assert.ok(provider.calls.some(c => c.op === "close_signin") && provider.calls.some(c => c.op === "delete_context"));
  }
  { // unused profile
    const env = setup();
    await env.pilot.setEnabled(A, true);
    await env.pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101", acknowledged: true });
    await env.pilot.createProfile(A);
    env.clock.advance(31 * 60_000);
    assert.equal((await env.pilot.status(A)).profile, null);
  }
  { // saved profile after 24 hours
    const env = await signedIn();
    env.clock.advance(23 * 3_600_000);
    assert.ok((await env.pilot.status(A)).profile);
    env.clock.advance(3_600_000);
    assert.equal((await env.pilot.status(A)).profile, null);
    await assert.rejects(env.pilot.fetchReport(A, { salesId: "900101" }), /Sign in once/);
  }
  { // disconnect while a sign-in is open
    const env = setup();
    await env.pilot.setEnabled(A, true);
    await env.pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101", acknowledged: true });
    await env.pilot.createProfile(A);
    await env.pilot.startSignIn(A);
    const st = await env.pilot.disconnect(A);
    assert.equal(st.signIn, null); assert.equal(st.profile, null);
    assert.deepEqual(env.provider.calls.slice(-2).map(c => c.op), ["close_signin", "delete_context"]);
  }
  { // turning the test off
    const env = await signedIn();
    const st = await env.pilot.setEnabled(B, false);
    assert.equal(st.enabled, false); assert.equal(st.profile, null); assert.equal(st.consent, null);
  }
});

test("free-plan guard stops before any profile or session is created", async () => {
  const { pilot, provider } = setup({ minutesUsed: 41 });
  await pilot.setEnabled(A, true);
  await pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101", acknowledged: true });
  await assert.rejects(pilot.createProfile(A), /Not enough browser time.*Free plan/);
  assert.ok(!provider.calls.some(c => c.op === "create_context"));
});

test("a paid plan's included time is used instead of the Free hour", async () => {
  const { pilot, provider } = setup({ minutesUsed: 41, includedMinutes: 6000, planName: "Developer" });
  await pilot.setEnabled(A, true);
  await pilot.giveConsent(A, { storeId: "syn-1001", salesId: "900101", acknowledged: true });
  await pilot.createProfile(A);
  assert.ok(provider.calls.some(c => c.op === "create_context"));
});

test("events carry kinds only; the takeover link, notes and ids never reach logs or stored events", async () => {
  const env = await signedIn();
  await env.pilot.fetchReport(A, { salesId: "900101", scenario: "untrusted_notes" });
  await env.pilot.disconnect(A);
  for (const k of env.events) assert.match(k, /^chipply_report_[a-z_]+$/);
  const stored = JSON.stringify(env.store.raw);
  assert.ok(!stored.includes("synthetic.invalid"), "no link stored");
  assert.ok(!JSON.stringify(env.store.raw?.events).includes("IGNORE"), "no page text in the event log");
});

test("snapshot checks reject look-alike domains, http and non-report pages", () => {
  const ok: PageSnapshot = {
    finalUrl: "https://manage.chipply.com/r/1", redirectChain: [], kind: "fundraising_report", salesIds: ["900101"], storeName: "S",
    reportTitle: "Fundraising Report", status: "finalized", finalizedAt: null, fundraisingTotal: "10.00", orgFees: "0.00", payeeNotes: null,
  };
  const exp = { salesId: "900101", storeName: "S" };
  assert.equal(checkSnapshot(ok, exp).ok, true);
  // Only Organization Fees are ever deducted (Tyler, 2026-12-11); Chipply/card fees never are.
  const fee = checkSnapshot({ ...ok, fundraisingTotal: "668.85", orgFees: "25.50" }, exp);
  assert.ok(fee.ok && fee.facts.checkAmount === "643.35" && fee.facts.orgFees === "25.50");
  const none = checkSnapshot({ ...ok, fundraisingTotal: "668.85" }, exp);
  assert.ok(none.ok && none.facts.checkAmount === "668.85", "no Complete date needed; zero org fees pay the full total");
  for (const u of ["https://manage.chipply.com.evil.example/x", "http://manage.chipply.com/x", "https://chipply.com/x", "javascript:alert(1)"]) {
    const r = checkSnapshot({ ...ok, finalUrl: u }, exp);
    assert.equal(r.ok, false, u); if (!r.ok) assert.equal(r.stop.code, "unapproved_redirect");
  }
  for (const [patch, code] of [
    [{ kind: "challenge" }, "login_challenge"], [{ reportTitle: "Sales Report" }, "missing_report"], [{ kind: "other" }, "missing_report"],
    [{ fundraisingTotal: "$1,250" }, "ambiguous"], [{ orgFees: null }, "ambiguous"], [{ orgFees: "10.00" }, "ambiguous"], [{ salesIds: [] }, "ambiguous"], [{ salesIds: ["900102"] }, "changed_store"],
  ] as const) {
    const r = checkSnapshot({ ...ok, ...patch } as PageSnapshot, exp);
    assert.equal(r.ok, false); if (!r.ok) assert.equal(r.stop.code, code, JSON.stringify(patch));
  }
  assert.equal(SYNTHETIC_SCENARIOS.length, 9);
});

test("source isolation: no QuickBooks, Missive, Printavo, Sales, cookie/credential operations or link logging", () => {
  const files = [
    "src/lib/finance/reportBrowser/chipplyReportPilot.ts", "src/lib/finance/reportBrowser/chipplyReportProvider.ts",
    "src/lib/finance/reportBrowser/chipplyReportCheck.ts", "src/routes/financeReportBrowser.ts", "src/lib/finance/reportBrowser/store.ts",
  ];
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /from\s+"[^"]*(quickbooks|missive|printavo|sales)[^"]*"/i, f);
    assert.doesNotMatch(src, /console\.log/, f);
    assert.doesNotMatch(src, /getCookies|setCookie|Storage\.\w*Cookie|password\s*[:=]|Input\.dispatch|Runtime\.evaluate/, f);
    assert.doesNotMatch(src, /logger\.\w+\([^)]*(url|takeover|connectUrl|notes|salesId)/i, `${f} must not log links or report data`);
    assert.doesNotMatch(src, /api\.browserbase\.com|fetch\(\s*["'`]https/i, `${f} makes no direct network call`);
  }
});
