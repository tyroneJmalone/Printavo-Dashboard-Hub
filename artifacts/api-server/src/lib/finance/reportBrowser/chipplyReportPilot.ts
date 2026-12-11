import { FREE_PLAN, ReportBrowserError } from "./browserbase";
import { checkSnapshot, draftReference, type ReportFacts, type Stop } from "./chipplyReportCheck";
import {
  FETCH_SESSION_SECONDS, PILOT_ALLOWED_DOMAINS, SIGNIN_SESSION_SECONDS, SYNTHETIC_SCENARIOS,
  type PilotProvider, type SyntheticScenario,
} from "./chipplyReportProvider";
import { SEARCH_CONTROL_LABEL, SEARCH_FIELD_LABEL, type Inspection } from "./chipplyReportPage";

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
/** Both sessions plus margin must fit inside the plan's included monthly time. */
export const pilotMaxMinutesUsed = (includedMinutes: number) => includedMinutes - SIGNIN_SESSION_SECONDS / 60 - FETCH_SESSION_SECONDS / 60 - 8;
export const PILOT_MAX_MINUTES_USED = pilotMaxMinutesUsed(FREE_PLAN.browserMinutesPerMonth);

export const PILOT_SAFEGUARDS = [
  "Off by default; development and admins only; Live mode is chosen explicitly when turning it on",
  "Live mode: the first read is a read-only inspection; nothing is staged until you approve what it saw",
  "One store and one exact Sales ID per consent; consent belongs to the admin who gave it",
  "Dedicated saved profile for Mint's Chipply only (manage.chipply.com); encrypted at rest by Browserbase",
  "Two separate sessions: you sign in, then a new headless session reads one report",
  "Recording, session logs, captcha solving, stealth and proxies off",
  "No passwords, cookies or credentials are copied; the takeover link is never saved or logged",
  "Stops on sign-in/MFA/CAPTCHA, a different store, a missing or unfinalized report, an unapproved redirect, provider refusal or anything ambiguous",
  "Page text is data, not instructions; the close-email amount is never used",
  "Only site links carrying the exact Sales ID are followed — no guessed report address, no name-only match, no Chipply setting changed",
  "Expiry is enforced by the Hub whenever this page or its API is used (no background timer); Browserbase never expires profiles on its own",
  "Disconnect deletes the profile at Browserbase and then checks it is gone; an unconfirmed deletion is shown and retried",
  "Browserbase has no autofill switch: the profile starts empty and the Hub never enters credentials, so nothing is autofilled by the Hub",
  "The only typing is the separately allowed search step: the consented Sales ID digits into the \"Name or Sale Order Number\" field of Chipply's \"Find A Store Or Batch\" card (never \"Find An Order\") — no Enter, no submit, no other control, and only a single result carrying that exact Sales ID is opened",
  "The only click is the separately allowed, single-use selection step: when the search shows the Sales ID as text, the one verified option carrying exactly that ID is selected once, after a fresh re-check; the destination must show the same Sales ID. The read then stops for review, or — only if the admin also allowed opening the report — follows site links carrying that exact Sales ID to the Fundraising page, with no further clicks",
  "An approved read repeats the search and selection only when the approved inspection used them and reached the report through them",
  "Nothing is downloaded: the read only counts which Sales report and Export/Download links the pages show, to design the later download step",
  "No payment, vendor or check is created, and QuickBooks is never called",
];

export interface PilotStoreOption { storeId: string; salesId: string; storeName: string }

export interface DraftReference {
  ref: string;
  storeId: string;
  salesId: string;
  storeName: string;
  source: { kind: "chipply_fundraising_report"; host: string; mode: "synthetic" | "live"; fetchedAt: string; fetchSessionRef: string; path: string | null; pathApprovedBy: string | null };
  report: { title: string; status: "finalized"; finalizedAt: string | null; fundraisingTotal: string; orgFees?: string; checkAmount?: string };
  payeeNotes: ReportFacts["payeeNotes"];
  closeEmailAmountUsed: false;
  staffReviewRequired: true;
  paymentStaged: false;
}

export type FetchOutcome =
  | { ok: true; at: string; draft: DraftReference }
  | { ok: false; at: string; salesId: string; stop: Stop; fetchSessionRef: string | null };

export interface InspectionRecord { at: string; by: string; salesId: string; fetchSessionRef: string | null; result: Inspection }
export interface PathApproval { by: string; at: string; salesId: string; /** Always null for new approvals: Chipply pages show no dealer/account name (Tyler, 2026-12-11). */ accountMarker: string | null; inspectionAt: string; usedSearch?: boolean; usedSelect?: boolean; usedStoreOpen?: boolean; usedMenuOpen?: boolean }

export interface PilotRecord {
  mode?: "synthetic" | "live";
  enabled: boolean;
  enabledBy: string | null;
  enabledAt: string | null;
  consent: { by: string; at: string; storeId: string; salesId: string; storeName: string } | null;
  context: { contextId: string; createdBy: string; createdAt: string; signedInAt: string | null; expiresAt: string; signInSessionIds: string[] } | null;
  signIn: { sessionId: string; startedBy: string; startedAt: string; expiresAt: string } | null;
  lastResult: FetchOutcome | null;
  /** Audit trail of reads (newest first, last 10). */
  history?: FetchOutcome[];
  inspection?: InspectionRecord | null;
  approval?: PathApproval | null;
  /** Admin permission for the one search step (typing the consented Sales ID into "Find a store or batch"). */
  searchConsent?: { by: string; at: string; salesId: string } | null;
  /**
   * Separate, single-use admin permission for the result-selection step (next
   * inspection only): select the one verified search option carrying the
   * consented Sales ID, verify the destination, then stop for review.
   */
  selectConsent?: { by: string; at: string; salesId: string; openReport?: boolean; openStore?: boolean; openMenu?: boolean } | null;
  /** Profiles whose deletion Browserbase has not yet confirmed; retried lazily. */
  pendingDeletes?: Array<{ contextId: string; mode: "synthetic" | "live"; since: string; lastTry: string }>;
  events: Array<{ at: string; by: string; action: string }>;
}

export interface PilotStore { load(): Promise<PilotRecord | null>; save(r: PilotRecord): Promise<void> }

export interface PilotDeps {
  /** Synthetic provider (always available). */
  provider: PilotProvider;
  /** Live provider; absent when Browserbase is not configured. */
  live?: PilotProvider | null;
  store: PilotStore;
  stores: () => Promise<PilotStoreOption[]>;
  /** Real Hub stores with a staff-confirmed Sales ID (live mode). */
  liveStores?: () => Promise<PilotStoreOption[]>;
  isDeployment?: boolean;
  now?: () => Date;
  /** Receives event KINDS only — never links, notes, ids or amounts. */
  onEvent?: (kind: string) => void;
}

const empty = (): PilotRecord => ({ mode: "synthetic", enabled: false, enabledBy: null, enabledAt: null, consent: null, context: null, signIn: null, lastResult: null, history: [], inspection: null, approval: null, pendingDeletes: [], events: [] });
const ref = (id: string | null | undefined) => (id ? id.slice(-6) : null);
const err = (code: string, message: string, status = 409) => new ReportBrowserError(code, message, status);
const PENDING_RETRY_MS = 60_000;
const normText = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

export function createChipplyReportPilot(deps: PilotDeps) {
  const now = deps.now ?? (() => new Date());
  const emit = (k: string) => deps.onEvent?.(`chipply_report_${k}`);
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn); chain = p.catch(() => undefined); return p; };

  const modeOf = (r: PilotRecord) => r.mode ?? "synthetic";
  const providerFor = (mode: "synthetic" | "live"): PilotProvider => {
    if (mode === "live") { if (!deps.live) throw err("live_unavailable", "Live mode is not available (Browserbase is not configured in development)"); return deps.live; }
    return deps.provider;
  };
  const prov = (r: PilotRecord) => providerFor(modeOf(r));
  const storesFor = async (r: PilotRecord) => (modeOf(r) === "live" ? (deps.liveStores ? await deps.liveStores() : []) : await deps.stores());

  const log = (r: PilotRecord, by: string, action: string) => { r.events = [{ at: now().toISOString(), by, action }, ...r.events].slice(0, 30); };
  const past = (iso: string) => now().getTime() >= new Date(iso).getTime();

  async function deleteAt(r: PilotRecord, mode: "synthetic" | "live", contextId: string): Promise<boolean> {
    let confirmed = false;
    try { confirmed = (await providerFor(mode).deleteContext(contextId)).confirmed; } catch { confirmed = false; }
    const rest = (r.pendingDeletes ?? []).filter(p => p.contextId !== contextId);
    const t = now().toISOString();
    r.pendingDeletes = confirmed ? rest : [...rest, { contextId, mode, since: (r.pendingDeletes ?? []).find(p => p.contextId === contextId)?.since ?? t, lastTry: t }];
    if (!confirmed) emit("delete_unconfirmed");
    return confirmed;
  }

  async function dropContext(r: PilotRecord, by: string, why: string) {
    const p = prov(r);
    if (r.signIn) { try { await p.closeSignIn(r.signIn.sessionId); } catch { emit("close_failed"); } r.signIn = null; }
    if (r.context) {
      const id = r.context.contextId; r.context = null;
      const ok = await deleteAt(r, modeOf(r), id);
      log(r, by, `${why} — ${ok ? "deletion confirmed at the provider" : "deletion NOT yet confirmed; the Hub will retry"}`);
    }
    r.approval = null;
  }

  /** Lazy expiry and cleanup on every request (no background job). */
  async function load(): Promise<PilotRecord> {
    const r = { ...empty(), ...((await deps.store.load()) ?? {}) } as PilotRecord;
    let changed = false;
    for (const pd of [...(r.pendingDeletes ?? [])]) {
      if (now().getTime() - new Date(pd.lastTry).getTime() < PENDING_RETRY_MS) continue;
      const ok = await deleteAt(r, pd.mode, pd.contextId);
      if (ok) log(r, "system", "Earlier profile deletion now confirmed at the provider");
      changed = true;
    }
    if (r.signIn && !past(r.signIn.expiresAt) && !prov(r).isSignInOpen(r.signIn.sessionId)) {
      await dropContext(r, "system", "Sign-in browser connection ended (closed or Hub restarted) before Finish; saved profile deleted");
      changed = true;
    }
    if (r.signIn && past(r.signIn.expiresAt)) {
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
  async function needFreeTime(r: PilotRecord) {
    const t = await prov(r).browserTime();
    if (t.used > pilotMaxMinutesUsed(t.included)) throw err("free_allocation_low", `Not enough browser time left this month (${t.used} of ${t.included} minutes used on the Browserbase ${t.plan} plan)${t.plan === "Free" ? ". Browserbase still reports the Free plan for this API key" : ""}`);
  }
  /** The consented store must still be the same store with the same Sales ID. */
  async function needSameStore(r: PilotRecord, by: string) {
    const c = r.consent!;
    const cur = (await storesFor(r)).find(s => s.storeId === c.storeId);
    if (!cur || cur.salesId !== c.salesId || cur.storeName !== c.storeName) {
      await dropContext(r, by, "Store changed since consent; saved profile deleted and consent cleared");
      r.consent = null; r.inspection = null;
      await deps.store.save(r);
      throw err("changed_store", "The selected store changed since consent. Consent was cleared; start again.");
    }
  }

  function view(r: PilotRecord, adminId: string) {
    const mode = modeOf(r);
    const liveAvailable = !!deps.live && !deps.isDeployment;
    return {
      mode,
      liveAvailable,
      liveBlockedReason: liveAvailable ? null : "Live mode needs BROWSERBASE_API_KEY in development Secrets",
      enabled: r.enabled, enabledBy: r.enabledBy, enabledAt: r.enabledAt,
      consent: r.consent ? { ...r.consent, yours: r.consent.by === adminId } : null,
      profile: r.context ? {
        ref: ref(r.context.contextId), createdAt: r.context.createdAt, createdBy: r.context.createdBy,
        signedInAt: r.context.signedInAt, expiresAt: r.context.expiresAt, signInSessions: r.context.signInSessionIds.length,
      } : null,
      signIn: r.signIn ? { sessionRef: ref(r.signIn.sessionId), startedAt: r.signIn.startedAt, expiresAt: r.signIn.expiresAt, startedByYou: r.signIn.startedBy === adminId } : null,
      lastResult: r.lastResult,
      history: (r.history ?? []).slice(0, 10),
      inspection: r.inspection ?? null,
      approval: r.approval ?? null,
      searchStep: mode === "live" ? {
        label: SEARCH_FIELD_LABEL,
        allowed: searchOk(r),
        at: searchOk(r) ? r.searchConsent!.at : null,
        controlLabel: SEARCH_CONTROL_LABEL,
        description: `Inside Chipply's "${SEARCH_FIELD_LABEL}" card only, type the consented Sales ID digits into its single "${SEARCH_CONTROL_LABEL}" field, then open only a single result link carrying that exact Sales ID. Never the "Find An Order" field. No Enter, no click, no form submit, no other text or control, no other stores.`,
      } : null,
      selectStep: mode === "live" ? {
        allowed: selectOk(r),
        at: selectOk(r) ? r.selectConsent!.at : null,
        requiresSearchStep: !searchOk(r),
        openReport: selectOk(r) ? r.selectConsent!.openReport === true : false,
        openStore: selectOk(r) ? r.selectConsent!.openStore === true : false,
        openMenu: selectOk(r) ? r.selectConsent!.openMenu === true : false,
        description: `Next inspection only: if Chipply's "${SEARCH_FIELD_LABEL}" results show the consented Sales ID as text rather than a link, re-check right before acting that exactly one visible option carries that whole Sales ID inside this search's own list, then select that one option once. The page it opens must stay on manage.chipply.com, not ask to sign in, and show the same Sales ID. Then either stop for your review, or (if you also allow opening the report) follow only site links carrying that exact Sales ID to its Fundraising page and read it without staging anything. If you also allow opening the store, and the selection lands on Chipply's Online Stores list filtered to that one store with no link carrying the Sales ID, click that store's name in its one row once (never the row's Preview, Production or Copy buttons) and accept the page only if it is labeled with the same Sales ID. If you also allow the Fundraising menu, and that store page offers no link carrying the Sales ID, click its one menu item named exactly "Fundraising" once and accept only Chipply's Fundraising page for the same store. Nothing else is clicked or typed, nothing is downloaded, and the permission is used up by that inspection.`,
      } : null,
      inspectionRequired: mode === "live" && !(r.approval && r.consent && r.approval.salesId === r.consent.salesId),
      pendingDeletes: (r.pendingDeletes ?? []).map(p => ({ ref: ref(p.contextId), since: p.since, lastTry: p.lastTry })),
      expiryNote: "Expiry is checked whenever this page or its API is used — there is no background timer. If nobody opens the Hub, an expired profile stays at Browserbase until the next visit or a Disconnect; Browserbase never deletes it on its own.",
      events: r.events,
      allowedDomains: [...PILOT_ALLOWED_DOMAINS],
      limits: { signInMinutes: SIGNIN_SESSION_SECONDS / 60, fetchMinutes: FETCH_SESSION_SECONDS / 60, takeoverLinkMinutes: TAKEOVER_LINK_SECONDS / 60, unusedProfileMinutes: UNUSED_PROFILE_MINUTES, savedProfileHours: SAVED_PROFILE_HOURS },
      scenarios: mode === "synthetic" ? SYNTHETIC_SCENARIOS : [],
      safeguards: PILOT_SAFEGUARDS,
    };
  }

  async function status(adminId: string) {
    return serial(async () => { const r = await load(); return { ...view(r, adminId), stores: await storesFor(r) }; });
  }

  async function setEnabled(adminId: string, enabled: boolean, mode: unknown = "synthetic") {
    devOnly();
    return serial(async () => {
      const r = await load();
      if (!enabled) { await dropContext(r, adminId, "Saved profile deleted (test turned off)"); r.consent = null; r.signIn = null; r.inspection = null; }
      else {
        const m = mode === "live" ? "live" : "synthetic";
        if (m === "live") providerFor("live");
        if (r.enabled && modeOf(r) !== m) throw err("mode_locked", "Turn the test off before switching between Synthetic and Live");
        if (modeOf(r) !== m) { r.consent = null; r.inspection = null; r.approval = null; r.lastResult = null; }
        r.mode = m;
      }
      r.enabled = enabled; r.enabledBy = enabled ? adminId : null; r.enabledAt = enabled ? now().toISOString() : null;
      log(r, adminId, enabled ? `Turned the test on (${modeOf(r) === "live" ? "Live" : "Synthetic"})` : "Turned the test off");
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
      const store = (await storesFor(r)).find(s => s.storeId === storeId);
      if (!store) throw err("bad_store", "Select one store", 400);
      if (!/^\d{5,7}$/.test(salesId) || salesId !== store.salesId) throw err("sales_id_mismatch", "The typed Sales ID does not exactly match the selected store", 400);
      if ((await storesFor(r)).filter(s => s.salesId === salesId).length > 1) throw err("ambiguous_store", "More than one Hub store uses this Sales ID; fix the store records first", 409);
      r.consent = { by: adminId, at: now().toISOString(), storeId, salesId, storeName: store.storeName };
      r.lastResult = null; r.inspection = null; r.approval = null;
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
      await needFreeTime(r);
      const contextId = await prov(r).createContext();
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
      await needFreeTime(r);
      let sessionId: string;
      try { ({ sessionId } = await prov(r).startSignIn(r.context.contextId)); }
      catch (e) { await dropContext(r, adminId, "Sign-in could not open; saved profile deleted"); await deps.store.save(r); emit("signin_failed"); throw e; }
      const startedAt = now();
      r.signIn = { sessionId, startedBy: adminId, startedAt: startedAt.toISOString(), expiresAt: new Date(startedAt.getTime() + SIGNIN_SESSION_SECONDS * 1000).toISOString() };
      r.context!.signInSessionIds = [...r.context!.signInSessionIds, sessionId].slice(-5);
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
    const url = await prov(r).takeoverLink(sessionId, TAKEOVER_LINK_SECONDS);
    const expiresAt = new Date(Math.min(now().getTime() + TAKEOVER_LINK_SECONDS * 1000, new Date(r.signIn!.expiresAt).getTime())).toISOString();
    return { url, expiresAt, synthetic: prov(r).mode === "synthetic" };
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

  /** Closes session 1. The provider saves the profile when the session ends; the Hub cannot see whether sign-in succeeded — the read finds out. */
  async function finishSignIn(adminId: string) {
    devOnly();
    return serial(async () => {
      const r = await load();
      if (!r.signIn) throw err("not_active", "No sign-in session is open", 404);
      if (r.signIn.startedBy !== adminId) throw err("forbidden", "Only the admin who started this sign-in can finish it", 403);
      const { ended } = await prov(r).closeSignIn(r.signIn.sessionId);
      r.signIn = null;
      const t = now();
      r.context!.signedInAt = t.toISOString();
      r.context!.expiresAt = new Date(t.getTime() + SAVED_PROFILE_HOURS * 3_600_000).toISOString();
      log(r, adminId, ended ? "Sign-in session closed; the provider confirmed it ended and saved the profile"
        : "Sign-in session close requested; the provider has not confirmed it ended yet — the first read will show whether the sign-in was saved");
      await deps.store.save(r); emit("signin_finished");
      return view(r, adminId);
    });
  }

  /** The search-step permission counts only for the current consent: same admin, same Sales ID, given after it. */
  function searchOk(r: PilotRecord): boolean {
    const s = r.searchConsent, c = r.consent;
    return !!s && !!c && s.by === c.by && s.salesId === c.salesId && s.at >= c.at;
  }

  /**
   * Live mode: the consenting admin permits ONE narrow search step for the
   * consented Sales ID — type exactly its digits into Chipply's verified
   * "Find a store or batch" field and open only a result carrying that exact ID.
   */
  async function allowSearchStep(adminId: string, input: { acknowledged?: unknown }) {
    devOnly();
    return serial(async () => {
      const r = await load(); needEnabled(r);
      if (modeOf(r) !== "live") throw err("live_only", "The search step applies only to Live mode");
      const consent = needOwner(r, adminId);
      if (input.acknowledged !== true) throw err("not_acknowledged", "Tick the search-step permission first", 400);
      r.searchConsent = { by: adminId, at: now().toISOString(), salesId: consent.salesId };
      log(r, adminId, `Allowed the one store-search step for Sales ID ${consent.salesId} ("${SEARCH_CONTROL_LABEL}" under "${SEARCH_FIELD_LABEL}", digits only)`);
      await deps.store.save(r); emit("search_step_allowed");
      return view(r, adminId);
    });
  }

  /** Counts only for the current consent and search permission: same admin, same Sales ID, given after both. */
  function selectOk(r: PilotRecord): boolean {
    const s = r.selectConsent, c = r.consent;
    return searchOk(r) && !!s && !!c && s.by === c.by && s.salesId === c.salesId && s.at >= c.at && s.at >= r.searchConsent!.at;
  }

  /** Live mode: the consenting admin permits the single-use result-selection step for the next inspection. */
  async function allowResultSelection(adminId: string, input: { acknowledged?: unknown; openReport?: unknown; openStore?: unknown; openMenu?: unknown }) {
    devOnly();
    return serial(async () => {
      const r = await load(); needEnabled(r);
      if (modeOf(r) !== "live") throw err("live_only", "The selection step applies only to Live mode");
      const consent = needOwner(r, adminId);
      if (!searchOk(r)) throw err("search_consent_required", "Allow the store-search step first; selection only follows that search");
      if (input.acknowledged !== true) throw err("not_acknowledged", "Tick the selection-step permission first", 400);
      const openReport = input.openReport === true;
      if (input.openStore === true && !openReport) throw err("open_report_required", "Opening the store from the Online Stores list also needs \"Also open the report\"", 400);
      const openStore = openReport && input.openStore === true;
      if (input.openMenu === true && !openStore) throw err("open_store_required", "Clicking the Fundraising menu also needs \"Also open the store\"", 400);
      const openMenu = openStore && input.openMenu === true;
      r.selectConsent = { by: adminId, at: now().toISOString(), salesId: consent.salesId, openReport, openStore, openMenu };
      const then = openReport ? `then opens its Fundraising page through site links${openStore ? `, clicking the store's name on the Online Stores list once if needed${openMenu ? " and the store page's Fundraising menu item once if needed" : ""}` : ""}` : "stops for review before the report";
      log(r, adminId, `Allowed the one result-selection step for Sales ID ${consent.salesId} (next inspection only; ${then})`);
      await deps.store.save(r); emit("select_step_allowed");
      return view(r, adminId);
    });
  }

  const record = (r: PilotRecord, o: FetchOutcome) => { r.lastResult = o; r.history = [o, ...(r.history ?? [])].slice(0, 10); };

  /** Session 2: a new headless session reads one exact Sales ID. No live view, no person involved. */
  async function fetchReport(adminId: string, input: { salesId?: unknown; scenario?: unknown; mode?: unknown }) {
    devOnly();
    return serial(async () => {
      const r = await load(); needEnabled(r);
      const consent = needOwner(r, adminId);
      const salesId = typeof input.salesId === "string" ? input.salesId.trim() : "";
      if (salesId !== consent.salesId) throw err("sales_id_mismatch", "Type the consented Sales ID exactly to fetch", 400);
      if (r.signIn) throw err("signin_open", "Finish the sign-in session first; the fetch always uses a separate session");
      if (!r.context?.signedInAt) throw err("signin_required", "Sign in once and Finish before fetching");
      const live = modeOf(r) === "live";
      let scenario: SyntheticScenario | null = null;
      if (!live) {
        scenario = (SYNTHETIC_SCENARIOS.map(s => s.value) as string[]).includes(String(input.scenario ?? "finalized"))
          ? (String(input.scenario ?? "finalized") as SyntheticScenario) : null;
        if (!scenario) throw err("bad_scenario", "Unknown synthetic scenario", 400);
      }
      const mode: "inspect" | "extract" = input.mode === "inspect" ? "inspect" : "extract";
      const approval = r.approval && r.approval.salesId === salesId ? r.approval : null;
      if (live && mode === "extract" && !approval) throw err("inspection_required", "Run the read-only inspection and approve what it saw before reading the report");
      if (live && mode === "inspect" && !searchOk(r)) throw err("search_consent_required", "Allow the one store-search step first; the next inspection needs it");
      await needSameStore(r, adminId);
      await needFreeTime(r);

      const at = now().toISOString();
      let fetchSessionId: string | null = null;
      // Single use: consumed (and saved) before the browser opens, so a crash or provider error cannot reuse it.
      const inspectSelect = live && mode === "inspect" && selectOk(r);
      const openAfterSelect = inspectSelect ? r.selectConsent!.openReport === true : true;
      const openStoreRow = inspectSelect ? r.selectConsent!.openStore === true : approval?.usedStoreOpen === true;
      const openMenu = inspectSelect ? r.selectConsent!.openMenu === true : approval?.usedMenuOpen === true;
      // An approved read repeats the selection only when the approved inspection reached the report through it.
      const allowSelect = inspectSelect || (live && mode === "extract" && approval?.usedSelect === true && searchOk(r));
      if (inspectSelect) { r.selectConsent = null; log(r, adminId, "Result-selection permission used by this inspection"); await deps.store.save(r); }
      const fail = (stop: Stop): FetchOutcome => ({ ok: false, at, salesId, fetchSessionRef: ref(fetchSessionId), stop });
      try {
        const res = await prov(r).fetchReport(r.context.contextId, {
          salesId, storeName: consent.storeName, mode, accountMarker: approval?.accountMarker ?? null,
          allowSearch: live && searchOk(r) && (mode === "inspect" || approval?.usedSearch === true),
          allowSelect, openAfterSelect: allowSelect && openAfterSelect, openStoreRow: allowSelect && openAfterSelect && openStoreRow, openFundraisingMenu: allowSelect && openAfterSelect && openStoreRow && openMenu, scenario,
        });
        fetchSessionId = res.sessionId;
        if (r.context.signInSessionIds.includes(res.sessionId)) {
          const o = fail({ code: "session_reuse", message: "The read did not run in a new session. Stopped." });
          record(r, o); log(r, adminId, "Read stopped: session_reuse"); await deps.store.save(r); emit("fetch_stopped");
          return o;
        }
        if (mode === "inspect") {
          r.inspection = { at, by: adminId, salesId, fetchSessionRef: ref(res.sessionId), result: res.inspection };
          r.approval = null;
          if (res.inspection.stop?.code === "login_challenge") r.context.signedInAt = null;
          log(r, adminId, res.inspection.stop ? `Inspection stopped: ${res.inspection.stop.code}` : `Read-only inspection reached the Fundraising page for Sales ID ${salesId}`);
          await deps.store.save(r); emit(res.inspection.stop ? "inspect_stopped" : "inspect_ok");
          return { inspected: true as const, at, salesId, inspection: r.inspection };
        }
        let outcome: FetchOutcome;
        if (!res.snapshot) outcome = fail(res.inspection.stop ?? { code: "path_not_verified", message: "The Fundraising page was not reached. Stopped." });
        else {
          const checked = checkSnapshot(res.snapshot, { salesId, storeName: consent.storeName, requireAccount: live && !!approval?.accountMarker });
          if (!checked.ok) outcome = fail(checked.stop);
          else {
            const f = checked.facts;
            outcome = {
              ok: true, at,
              draft: {
                ref: draftReference(f), storeId: consent.storeId, salesId: f.salesId, storeName: f.storeName,
                source: {
                  kind: "chipply_fundraising_report", host: PILOT_ALLOWED_DOMAINS[0], mode: prov(r).mode, fetchedAt: at, fetchSessionRef: ref(res.sessionId)!,
                  path: res.inspection.steps.length ? res.inspection.steps[res.inspection.steps.length - 1].page : null,
                  pathApprovedBy: approval ? `${approval.by} ${approval.at}` : null,
                },
                report: { title: f.reportTitle, status: "finalized", finalizedAt: f.finalizedAt, fundraisingTotal: f.fundraisingTotal, orgFees: f.orgFees, checkAmount: f.checkAmount },
                payeeNotes: f.payeeNotes, closeEmailAmountUsed: false, staffReviewRequired: true, paymentStaged: false,
              },
            };
          }
        }
        if (!outcome.ok && outcome.stop.code === "login_challenge") r.context.signedInAt = null; // saved state no longer works
        record(r, outcome);
        log(r, adminId, outcome.ok ? `Fetched Fundraising Report draft for Sales ID ${salesId}` : `Fetch stopped: ${outcome.stop.code}`);
        await deps.store.save(r); emit(outcome.ok ? "fetch_ok" : "fetch_stopped");
        return outcome;
      } catch (e) {
        const code = e instanceof ReportBrowserError && ["provider_policy", "plan_limit", "rate_limited", "unauthorized"].includes(e.code) ? "provider_policy" : "provider_error";
        const o = fail({ code, message: code === "provider_policy" ? "The browser provider refused the session (policy or limit). Stopped." : "The browser provider failed. Stopped." });
        record(r, o);
        log(r, adminId, `${mode === "inspect" ? "Inspection" : "Fetch"} stopped: ${code}`);
        await deps.store.save(r); emit("fetch_stopped");
        return o;
      }
    });
  }

  /**
   * Live mode: after reviewing the inspection, the consenting admin confirms
   * the page is the right report for this Sales ID and names the dealer/account
   * text shown on it. Every later read must see that text again.
   */
  async function approveInspection(adminId: string, input: { accountMarker?: unknown; confirmed?: unknown }) {
    devOnly();
    return serial(async () => {
      const r = await load(); needEnabled(r);
      const consent = needOwner(r, adminId);
      const ins = r.inspection;
      if (!ins || ins.salesId !== consent.salesId) throw err("inspection_required", "Run the read-only inspection for this Sales ID first");
      if (input.confirmed !== true) throw err("not_confirmed", "Tick the confirmation first", 400);
      const res = ins.result;
      if (!res.reachedReport || res.stop) throw err("inspection_incomplete", "The inspection did not reach the Fundraising page cleanly; it cannot be approved");
      if (!res.parsed || res.parsed.salesIds.length !== 1 || res.parsed.salesIds[0] !== consent.salesId) {
        throw err("inspection_identity", "The inspection did not show exactly this Sales ID on the page; it cannot be approved");
      }
      // Tyler (2026-12-11): no dealer/account-name check. Chipply pages never show the
      // account name; the account is established by the admin's own saved sign-in, and
      // every read must still match the exact Sales ID, store name and Complete status.
      const marker = null;
      r.approval = { by: adminId, at: now().toISOString(), salesId: consent.salesId, accountMarker: marker, inspectionAt: ins.at, usedSearch: !!res.search, usedSelect: res.search?.selection?.destinationVerified === true, usedStoreOpen: res.search?.storeOpen?.destinationVerified === true, usedMenuOpen: res.search?.menuOpen?.destinationVerified === true };
      log(r, adminId, `Approved the inspected report path for Sales ID ${consent.salesId}`);
      await deps.store.save(r); emit("inspection_approved");
      return view(r, adminId);
    });
  }

  /** Any admin may disconnect: closes any open session, deletes the profile (verified at the provider) and clears consent. */
  async function disconnect(adminId: string) {
    devOnly();
    return serial(async () => {
      const r = await load();
      await dropContext(r, adminId, "Disconnected; saved profile deleted");
      if (r.consent) { r.consent = null; r.inspection = null; log(r, adminId, "Consent cleared"); }
      r.searchConsent = null; r.selectConsent = null;
      await deps.store.save(r); emit("disconnected");
      return view(r, adminId);
    });
  }

  return { status, setEnabled, giveConsent, createProfile, startSignIn, reissueLink, finishSignIn, fetchReport, approveInspection, allowSearchStep, allowResultSelection, disconnect };
}
