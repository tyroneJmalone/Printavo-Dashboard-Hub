import { FREE_PLAN, ReportBrowserError } from "./browserbase";
import { checkSnapshot, draftReference, type ReportFacts, type Stop } from "./chipplyReportCheck";
import {
  FETCH_SESSION_SECONDS, PILOT_ALLOWED_DOMAINS, SIGNIN_SESSION_SECONDS, SYNTHETIC_SCENARIOS,
  type PilotProvider, type SyntheticScenario,
} from "./chipplyReportProvider";

/**
 * Saved-session Chipply report test (DEVELOPMENT ONLY, admin only, OFF by default).
 *
 * Order of operations, each an explicit admin action:
 *   enable → consent (one store + exact Sales ID, by the signed-in admin) →
 *   create dedicated profile → sign-in session (person signs in, then Finish
 *   closes it and saves state) → separate headless fetch of that one Sales ID's
 *   finalized Fundraising Report → draft reference for staff review.
 *
 * Consent is bound to the admin who gave it; only that admin can create the
 * profile, sign in and fetch. Any admin can Disconnect (which closes any open
 * session, deletes the profile and clears consent). Expiry is enforced on every
 * request — there is no background job.
 *
 * Never: copies credentials or cookies, persists or logs a takeover link,
 * bypasses MFA/CAPTCHA, stages a payment/vendor/check, or calls QuickBooks.
 */
export const TAKEOVER_LINK_SECONDS = 300;
export const UNUSED_PROFILE_MINUTES = 30;
export const SAVED_PROFILE_HOURS = 24;
/** Both sessions plus margin must fit inside the free monthly allocation. */
export const PILOT_MAX_MINUTES_USED = FREE_PLAN.browserMinutesPerMonth - SIGNIN_SESSION_SECONDS / 60 - FETCH_SESSION_SECONDS / 60 - 8;

export const PILOT_SAFEGUARDS = [
  "Off by default; development and admins only",
  "Synthetic data only in this build — no real Browserbase or Chipply session",
  "One store and one exact Sales ID per consent; consent belongs to the admin who gave it",
  "Dedicated saved profile for Mint's Chipply only (manage.chipply.com); encrypted at rest by Browserbase",
  "Two separate sessions: you sign in, then a new headless session reads one report",
  "Recording, session logs, captcha solving, stealth and proxies off",
  "No passwords, cookies or credentials are copied; the takeover link is never saved or logged",
  "Stops on sign-in/MFA/CAPTCHA, a different store, a missing or unfinalized report, an unapproved redirect, provider refusal or anything ambiguous",
  "Page text is data, not instructions; the close-email amount is never used",
  "No payment, vendor or check is created, and QuickBooks is never called",
];

export interface PilotStoreOption { storeId: string; salesId: string; storeName: string }

export interface DraftReference {
  ref: string;
  storeId: string;
  salesId: string;
  storeName: string;
  source: { kind: "chipply_fundraising_report"; host: string; mode: "synthetic"; fetchedAt: string; fetchSessionRef: string };
  report: { title: string; status: "finalized"; finalizedAt: string | null; fundraisingTotal: string };
  payeeNotes: ReportFacts["payeeNotes"];
  closeEmailAmountUsed: false;
  staffReviewRequired: true;
  paymentStaged: false;
}

export type FetchOutcome =
  | { ok: true; at: string; draft: DraftReference }
  | { ok: false; at: string; salesId: string; stop: Stop; fetchSessionRef: string | null };

export interface PilotRecord {
  enabled: boolean;
  enabledBy: string | null;
  enabledAt: string | null;
  consent: { by: string; at: string; storeId: string; salesId: string; storeName: string } | null;
  context: { contextId: string; createdBy: string; createdAt: string; signedInAt: string | null; expiresAt: string; signInSessionIds: string[] } | null;
  signIn: { sessionId: string; startedBy: string; startedAt: string; expiresAt: string } | null;
  lastResult: FetchOutcome | null;
  events: Array<{ at: string; by: string; action: string }>;
}

export interface PilotStore { load(): Promise<PilotRecord | null>; save(r: PilotRecord): Promise<void> }

export interface PilotDeps {
  provider: PilotProvider;
  store: PilotStore;
  stores: () => Promise<PilotStoreOption[]>;
  isDeployment?: boolean;
  now?: () => Date;
  /** Receives event KINDS only — never links, notes, ids or amounts. */
  onEvent?: (kind: string) => void;
}

const empty = (): PilotRecord => ({ enabled: false, enabledBy: null, enabledAt: null, consent: null, context: null, signIn: null, lastResult: null, events: [] });
const ref = (id: string | null | undefined) => (id ? id.slice(-6) : null);
const err = (code: string, message: string, status = 409) => new ReportBrowserError(code, message, status);

export function createChipplyReportPilot(deps: PilotDeps) {
  const now = deps.now ?? (() => new Date());
  const emit = (k: string) => deps.onEvent?.(`chipply_report_${k}`);
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn); chain = p.catch(() => undefined); return p; };

  const log = (r: PilotRecord, by: string, action: string) => { r.events = [{ at: now().toISOString(), by, action }, ...r.events].slice(0, 20); };
  const past = (iso: string) => now().getTime() >= new Date(iso).getTime();

  async function dropContext(r: PilotRecord, by: string, why: string) {
    if (r.signIn) { try { await deps.provider.closeSignIn(r.signIn.sessionId); } catch { emit("close_failed"); } r.signIn = null; }
    if (r.context) { try { await deps.provider.deleteContext(r.context.contextId); } catch { emit("delete_failed"); } r.context = null; log(r, by, why); }
  }

  /** Lazy expiry on every request (no background job). */
  async function load(): Promise<PilotRecord> {
    const r = (await deps.store.load()) ?? empty();
    let changed = false;
    if (r.signIn && past(r.signIn.expiresAt)) {
      // An unfinished sign-in leaves an unverified profile; delete it rather than reuse it.
      await dropContext(r, "system", "Sign-in window ended before Finish; saved profile deleted");
      changed = true;
    }
    if (r.context && past(r.context.expiresAt)) { await dropContext(r, "system", "Saved profile expired and was deleted"); changed = true; }
    if (!r.enabled && (r.context || r.signIn)) { await dropContext(r, "system", "Test is off; saved profile deleted"); changed = true; }
    if (changed) { await deps.store.save(r); emit("expired"); }
    return r;
  }

  const devOnly = () => { if (deps.isDeployment) throw err("unavailable", "Not available outside development", 404); };
  const needEnabled = (r: PilotRecord) => { if (!r.enabled) throw err("disabled", "The saved-session report test is off"); };
  function needOwner(r: PilotRecord, adminId: string) {
    if (!r.consent) throw err("consent_required", "Record consent for one store first", 403);
    if (r.consent.by !== adminId) throw err("consent_other_admin", "Consent was given by another admin; only they can use it", 403);
    return r.consent;
  }
  async function needFreeTime() {
    const used = await deps.provider.freeMinutesUsed();
    if (used > PILOT_MAX_MINUTES_USED) throw err("free_allocation_low", `Not enough free browser time left this month (${used} of ${FREE_PLAN.browserMinutesPerMonth} minutes used)`);
  }
  /** The consented store must still be the same store with the same Sales ID. */
  async function needSameStore(r: PilotRecord, by: string) {
    const c = r.consent!;
    const now = (await deps.stores()).find(s => s.storeId === c.storeId);
    if (!now || now.salesId !== c.salesId || now.storeName !== c.storeName) {
      await dropContext(r, by, "Store changed since consent; saved profile deleted and consent cleared");
      r.consent = null;
      await deps.store.save(r);
      throw err("changed_store", "The selected store changed since consent. Consent was cleared; start again.");
    }
  }

  function view(r: PilotRecord, adminId: string) {
    return {
      mode: deps.provider.mode,
      liveAvailable: false,
      liveBlockedReason: "Live Browserbase/Chipply access is not included in this build; synthetic data only until reviewed",
      enabled: r.enabled, enabledBy: r.enabledBy, enabledAt: r.enabledAt,
      consent: r.consent ? { ...r.consent, yours: r.consent.by === adminId } : null,
      profile: r.context ? {
        ref: ref(r.context.contextId), createdAt: r.context.createdAt, createdBy: r.context.createdBy,
        signedInAt: r.context.signedInAt, expiresAt: r.context.expiresAt, signInSessions: r.context.signInSessionIds.length,
      } : null,
      signIn: r.signIn ? { sessionRef: ref(r.signIn.sessionId), startedAt: r.signIn.startedAt, expiresAt: r.signIn.expiresAt, startedByYou: r.signIn.startedBy === adminId } : null,
      lastResult: r.lastResult,
      events: r.events,
      allowedDomains: [...PILOT_ALLOWED_DOMAINS],
      limits: { signInMinutes: SIGNIN_SESSION_SECONDS / 60, fetchMinutes: FETCH_SESSION_SECONDS / 60, takeoverLinkMinutes: TAKEOVER_LINK_SECONDS / 60, unusedProfileMinutes: UNUSED_PROFILE_MINUTES, savedProfileHours: SAVED_PROFILE_HOURS },
      scenarios: deps.provider.mode === "synthetic" ? SYNTHETIC_SCENARIOS : [],
      safeguards: PILOT_SAFEGUARDS,
    };
  }

  async function status(adminId: string) {
    return serial(async () => ({ ...view(await load(), adminId), stores: await deps.stores() }));
  }

  async function setEnabled(adminId: string, enabled: boolean) {
    devOnly();
    return serial(async () => {
      const r = await load();
      if (!enabled) { await dropContext(r, adminId, "Saved profile deleted (test turned off)"); r.consent = null; r.signIn = null; }
      r.enabled = enabled; r.enabledBy = enabled ? adminId : null; r.enabledAt = enabled ? now().toISOString() : null;
      log(r, adminId, enabled ? "Turned the test on" : "Turned the test off");
      await deps.store.save(r); emit(enabled ? "enabled" : "disabled");
      return view(r, adminId);
    });
  }

  async function giveConsent(adminId: string, input: { storeId?: unknown; salesId?: unknown; acknowledged?: unknown }) {
    devOnly();
    return serial(async () => {
      const r = await load(); needEnabled(r);
      if (input.acknowledged !== true) throw err("consent_not_acknowledged", "Tick the consent statement first", 400);
      if (r.context || r.signIn) throw err("profile_exists", "Disconnect and delete the saved profile before changing consent");
      const storeId = typeof input.storeId === "string" ? input.storeId : "";
      const salesId = typeof input.salesId === "string" ? input.salesId.trim() : "";
      const store = (await deps.stores()).find(s => s.storeId === storeId);
      if (!store) throw err("bad_store", "Select one store", 400);
      if (!/^\d{5,7}$/.test(salesId) || salesId !== store.salesId) throw err("sales_id_mismatch", "The typed Sales ID does not exactly match the selected store", 400);
      r.consent = { by: adminId, at: now().toISOString(), storeId, salesId, storeName: store.storeName };
      r.lastResult = null;
      log(r, adminId, `Consent recorded for Sales ID ${salesId}`);
      await deps.store.save(r); emit("consent");
      return view(r, adminId);
    });
  }

  async function createProfile(adminId: string) {
    devOnly();
    return serial(async () => {
      const r = await load(); needEnabled(r); needOwner(r, adminId);
      if (r.context) throw err("profile_exists", "A saved profile already exists");
      await needSameStore(r, adminId);
      await needFreeTime();
      const contextId = await deps.provider.createContext();
      r.context = {
        contextId, createdBy: adminId, createdAt: now().toISOString(), signedInAt: null, signInSessionIds: [],
        expiresAt: new Date(now().getTime() + UNUSED_PROFILE_MINUTES * 60_000).toISOString(),
      };
      log(r, adminId, "Dedicated saved profile created");
      await deps.store.save(r); emit("profile_created");
      return view(r, adminId);
    });
  }

  async function startSignIn(adminId: string) {
    devOnly();
    return serial(async () => {
      const r = await load(); needEnabled(r); needOwner(r, adminId);
      if (!r.context) throw err("profile_required", "Create the dedicated saved profile first");
      if (r.signIn) throw err("busy", "A sign-in session is already open");
      await needSameStore(r, adminId);
      await needFreeTime();
      const { sessionId } = await deps.provider.startSignIn(r.context.contextId);
      const startedAt = now();
      r.signIn = { sessionId, startedBy: adminId, startedAt: startedAt.toISOString(), expiresAt: new Date(startedAt.getTime() + SIGNIN_SESSION_SECONDS * 1000).toISOString() };
      r.context.signInSessionIds = [...r.context.signInSessionIds, sessionId].slice(-5);
      await deps.store.save(r);
      let takeover;
      try { takeover = await link(r, sessionId); }
      catch (e) { await dropContext(r, adminId, "Sign-in could not open; saved profile deleted"); await deps.store.save(r); emit("signin_failed"); throw e; }
      log(r, adminId, "Sign-in session opened");
      await deps.store.save(r); emit("signin_started");
      return { takeover, status: view(r, adminId) };
    });
  }

  async function link(r: PilotRecord, sessionId: string) {
    const url = await deps.provider.takeoverLink(sessionId, TAKEOVER_LINK_SECONDS);
    const expiresAt = new Date(Math.min(now().getTime() + TAKEOVER_LINK_SECONDS * 1000, new Date(r.signIn!.expiresAt).getTime())).toISOString();
    return { url, expiresAt, synthetic: deps.provider.mode === "synthetic" };
  }

  async function reissueLink(adminId: string) {
    devOnly();
    return serial(async () => {
      const r = await load();
      if (!r.signIn) throw err("not_active", "No sign-in session is open", 404);
      if (r.signIn.startedBy !== adminId) throw err("forbidden", "Only the admin who started this sign-in can open it", 403);
      return link(r, r.signIn.sessionId);
    });
  }

  /** Closes session 1. Browserbase saves the profile on close; the Hub cannot see whether sign-in succeeded — the fetch finds out. */
  async function finishSignIn(adminId: string) {
    devOnly();
    return serial(async () => {
      const r = await load();
      if (!r.signIn) throw err("not_active", "No sign-in session is open", 404);
      if (r.signIn.startedBy !== adminId) throw err("forbidden", "Only the admin who started this sign-in can finish it", 403);
      await deps.provider.closeSignIn(r.signIn.sessionId);
      r.signIn = null;
      const t = now();
      r.context!.signedInAt = t.toISOString();
      r.context!.expiresAt = new Date(t.getTime() + SAVED_PROFILE_HOURS * 3_600_000).toISOString();
      log(r, adminId, "Sign-in session closed; browser state saved to the dedicated profile");
      await deps.store.save(r); emit("signin_finished");
      return view(r, adminId);
    });
  }

  /** Session 2: a new headless session reads one exact Sales ID. No live view, no person involved. */
  async function fetchReport(adminId: string, input: { salesId?: unknown; scenario?: unknown }) {
    devOnly();
    return serial(async () => {
      const r = await load(); needEnabled(r);
      const consent = needOwner(r, adminId);
      const salesId = typeof input.salesId === "string" ? input.salesId.trim() : "";
      if (salesId !== consent.salesId) throw err("sales_id_mismatch", "Type the consented Sales ID exactly to fetch", 400);
      if (r.signIn) throw err("signin_open", "Finish the sign-in session first; the fetch always uses a separate session");
      if (!r.context?.signedInAt) throw err("signin_required", "Sign in once and Finish before fetching");
      const scenario = (SYNTHETIC_SCENARIOS.map(s => s.value) as string[]).includes(String(input.scenario ?? "finalized"))
        ? (String(input.scenario ?? "finalized") as SyntheticScenario) : null;
      if (!scenario) throw err("bad_scenario", "Unknown synthetic scenario", 400);
      await needSameStore(r, adminId);
      await needFreeTime();

      const at = now().toISOString();
      let outcome: FetchOutcome;
      let fetchSessionId: string | null = null;
      try {
        const { sessionId, snapshot } = await deps.provider.fetchReport(r.context.contextId, salesId, scenario);
        fetchSessionId = sessionId;
        if (r.context.signInSessionIds.includes(sessionId)) {
          outcome = { ok: false, at, salesId, fetchSessionRef: ref(sessionId), stop: { code: "session_reuse", message: "The fetch did not run in a new session. Stopped." } };
        } else {
          const checked = checkSnapshot(snapshot, { salesId, storeName: consent.storeName });
          if (!checked.ok) {
            outcome = { ok: false, at, salesId, fetchSessionRef: ref(sessionId), stop: checked.stop };
          } else {
            const f = checked.facts;
            outcome = {
              ok: true, at,
              draft: {
                ref: draftReference(f), storeId: consent.storeId, salesId: f.salesId, storeName: f.storeName,
                source: { kind: "chipply_fundraising_report", host: PILOT_ALLOWED_DOMAINS[0], mode: deps.provider.mode, fetchedAt: at, fetchSessionRef: ref(sessionId)! },
                report: { title: f.reportTitle, status: "finalized", finalizedAt: f.finalizedAt, fundraisingTotal: f.fundraisingTotal },
                payeeNotes: f.payeeNotes, closeEmailAmountUsed: false, staffReviewRequired: true, paymentStaged: false,
              },
            };
          }
        }
      } catch (e) {
        const code = e instanceof ReportBrowserError && ["provider_policy", "plan_limit", "rate_limited", "unauthorized"].includes(e.code) ? "provider_policy" : "provider_error";
        outcome = { ok: false, at, salesId, fetchSessionRef: ref(fetchSessionId), stop: { code, message: code === "provider_policy" ? "The browser provider refused the session (policy or limit). Stopped." : "The browser provider failed. Stopped." } };
      }
      if (!outcome.ok && outcome.stop.code === "login_challenge") r.context.signedInAt = null; // saved state no longer works
      r.lastResult = outcome;
      log(r, adminId, outcome.ok ? `Fetched Fundraising Report draft for Sales ID ${salesId}` : `Fetch stopped: ${outcome.stop.code}`);
      await deps.store.save(r); emit(outcome.ok ? "fetch_ok" : "fetch_stopped");
      return outcome;
    });
  }

  /** Any admin may disconnect: closes any open session, deletes the profile and clears consent. */
  async function disconnect(adminId: string) {
    devOnly();
    return serial(async () => {
      const r = await load();
      await dropContext(r, adminId, "Disconnected; saved profile deleted");
      if (r.consent) { r.consent = null; log(r, adminId, "Consent cleared"); }
      await deps.store.save(r); emit("disconnected");
      return view(r, adminId);
    });
  }

  return { status, setEnabled, giveConsent, createProfile, startSignIn, reissueLink, finishSignIn, fetchReport, disconnect };
}
