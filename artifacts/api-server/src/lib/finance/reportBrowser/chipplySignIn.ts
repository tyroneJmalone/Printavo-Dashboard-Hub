import {
  assertSafeSessionBody, FREE_PLAN, ReportBrowserError, SAFE_BROWSER_SETTINGS,
  type CdpSocket, type OpenSocket, type SessionBody, createBrowserbaseClient,
} from "./browserbase";

/**
 * Consented Chipply sign-in through Browserbase (DEVELOPMENT ONLY, admin only).
 * Tyler gave consent on 2026-12-04 and confirmed https://manage.chipply.com/.
 *
 *  - a dedicated Browserbase context for this sign-in only, not persisted,
 *    deleted at disconnect;
 *  - recording, session logs, captcha solving, stealth and proxies off;
 *  - top-level navigation limited to manage.chipply.com;
 *  - the Hub opens the sign-in page and then does nothing else: it never
 *    types, clicks, reads the page, retrieves reports or solves challenges —
 *    the person signs in (including any 2FA) inside the live view;
 *  - the interactive takeover link has a 10-minute expiry and is returned only
 *    to the admin who started the sign-in, never stored or logged;
 *  - the Hub never asks for, receives or stores a Chipply password;
 *  - ends after 15 minutes (free-plan maximum) or on Disconnect. Browserbase
 *    ends a non-keep-alive session when its connection drops, so the Hub holds
 *    the connection open and an API restart also ends the session.
 */
export const CHIPPLY_START_URL = "https://manage.chipply.com/";
export const CHIPPLY_ALLOWED_DOMAINS = ["manage.chipply.com"] as const;
export const TAKEOVER_LINK_TTL_SECONDS = 600;
export const SIGNIN_SESSION_SECONDS = FREE_PLAN.maxSessionSeconds;
/** A 15-minute sign-in must still fit inside the plan's included monthly time. */
export const signInMaxMinutesUsed = (includedMinutes: number) => includedMinutes - SIGNIN_SESSION_SECONDS / 60 - 5;
export const SIGNIN_MAX_MINUTES_USED = signInMaxMinutesUsed(FREE_PLAN.browserMinutesPerMonth);

export const SAFEGUARDS = [
  "Dedicated browser profile for this sign-in only; not saved; deleted at Disconnect",
  "Recording, session logs, captcha solving, stealth and proxies off",
  "Only manage.chipply.com can be opened",
  "The Hub opens the sign-in page and does nothing else — no typing, clicking, reading or reports",
  "No password collection — you type it into Chipply's own page",
  "Takeover link only for the admin who started it; expires in 10 minutes; never stored or logged",
  "Ends after 15 minutes or on Disconnect",
];

export function chipplySignInSessionBody(contextId: string): SessionBody {
  const body: SessionBody = {
    browserSettings: { ...SAFE_BROWSER_SETTINGS, context: { id: contextId, persist: false }, allowedDomains: [...CHIPPLY_ALLOWED_DOMAINS] },
    keepAlive: false, proxies: false, timeout: SIGNIN_SESSION_SECONDS,
    userMetadata: { purpose: "hub_dev_chipply_consented_signin" },
  };
  assertSafeSessionBody(body);
  return body;
}

/** Persisted (sanitized) record so an interrupted sign-in can be cleaned up after a restart. */
export interface SignInRecord { sessionId: string; contextId: string | null; startedBy: string; startedAt: string; expiresAt: string }
export interface SignInStore {
  load(): Promise<SignInRecord | null>;
  save(r: SignInRecord): Promise<void>;
  clear(): Promise<void>;
}

export interface SignInDeps {
  apiKey: string | undefined;
  fetch: typeof fetch;
  openSocket: OpenSocket;
  store: SignInStore;
  isDeployment?: boolean;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  onEvent?: (kind: string) => void;
}

export interface SignInStatus {
  active: boolean;
  startedAt: string | null;
  expiresAt: string | null;
  startedByYou: boolean;
  sessionRef: string | null;
  lastEnded: { at: string; reason: string } | null;
}

/** One request/response CDP call over the browser-level socket. */
function cdp(socket: CdpSocket, pending: Map<number, (m: any) => void>, nextId: () => number,
  method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
  const id = nextId();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new ReportBrowserError("timeout", "Browser did not answer")); }, 15_000);
    pending.set(id, (m) => { clearTimeout(t); m.error ? reject(new ReportBrowserError("cdp_error", "Browser refused a command")) : resolve(m.result ?? {}); });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

export function createChipplySignIn(deps: SignInDeps) {
  const now = deps.now ?? (() => new Date());
  const setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return { cancel: () => clearTimeout(t) }; });
  const bb = createBrowserbaseClient({ apiKey: deps.apiKey, fetch: deps.fetch, openSocket: deps.openSocket });
  const emit = (k: string) => deps.onEvent?.(k);

  let active: (SignInRecord & { socket: CdpSocket | null; timer: { cancel(): void } | null }) | null = null;
  let starting = false;
  let lastEnded: { at: string; reason: string } | null = null;

  async function cleanup(rec: { sessionId: string; contextId: string | null }) {
    try { await bb.release(rec.sessionId); } catch { emit("release_failed"); }
    if (rec.contextId) { try { await bb.request("DELETE", `/v1/contexts/${encodeURIComponent(rec.contextId)}`); } catch { emit("context_delete_failed"); } }
  }

  /** Ends any sign-in left over from before an API restart. */
  async function recoverOrphan() {
    if (active) return;
    const rec = await deps.store.load();
    if (!rec) return;
    await cleanup(rec);
    await deps.store.clear();
    lastEnded = { at: now().toISOString(), reason: "Ended after the Hub restarted" };
    emit("orphan_cleaned");
  }

  async function end(reason: string) {
    const a = active; if (!a) return;
    active = null;
    a.timer?.cancel();
    try { a.socket?.close(); } catch { /* closed */ }
    await cleanup(a);
    await deps.store.clear();
    lastEnded = { at: now().toISOString(), reason };
    emit("ended");
  }

  async function status(adminId: string): Promise<SignInStatus> {
    await recoverOrphan();
    return {
      active: !!active, startedAt: active?.startedAt ?? null, expiresAt: active?.expiresAt ?? null,
      startedByYou: !!active && active.startedBy === adminId, sessionRef: active ? active.sessionId.slice(-6) : null, lastEnded,
    };
  }

  async function liveLink(sessionId: string): Promise<{ url: string; expiresAt: string }> {
    const links = await bb.request<{ debuggerFullscreenUrl?: string }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/debug?expiresIn=${TAKEOVER_LINK_TTL_SECONDS}`);
    if (!links?.debuggerFullscreenUrl || !/^https:\/\//.test(links.debuggerFullscreenUrl)) throw new ReportBrowserError("bad_response", "Browserbase did not return a takeover link", 502);
    return { url: links.debuggerFullscreenUrl, expiresAt: new Date(now().getTime() + TAKEOVER_LINK_TTL_SECONDS * 1000).toISOString() };
  }

  /** Starts the consented sign-in. Returns the takeover link to the caller only. */
  async function start(adminId: string): Promise<{ takeover: { url: string; expiresAt: string }; status: SignInStatus }> {
    if (deps.isDeployment) throw new ReportBrowserError("unavailable", "Not available outside development", 404);
    if (!deps.apiKey) throw new ReportBrowserError("not_configured", "BROWSERBASE_API_KEY is not set in development Secrets");
    await recoverOrphan();
    if (active || starting) throw new ReportBrowserError("busy", "A Chipply sign-in is already open. Disconnect it first.");
    starting = true;
    let rec: { sessionId: string | null; contextId: string | null } = { sessionId: null, contextId: null };
    let socket: CdpSocket | null = null;
    try {
      const plan = await bb.checkPlan();
      if (plan.browserMinutesUsed > signInMaxMinutesUsed(plan.includedMinutes)) {
        throw new ReportBrowserError("free_allocation_low", `Not enough browser time left this month for a 15-minute sign-in (${plan.browserMinutesUsed} of ${plan.includedMinutes} minutes used on the Browserbase ${plan.planName} plan)${plan.planName === "Free" ? ". Browserbase still reports the Free plan for this API key" : ""}`);
      }
      const ctx = await bb.request<{ id?: string }>("POST", "/v1/contexts", {});
      if (!ctx?.id) throw new ReportBrowserError("bad_response", "Browserbase did not create a browser profile", 502);
      rec.contextId = ctx.id;
      const session = await bb.request<{ id?: string; connectUrl?: string; projectId?: string }>("POST", "/v1/sessions", chipplySignInSessionBody(ctx.id));
      if (!session?.id) throw new ReportBrowserError("bad_response", "Browserbase did not create a browser", 502);
      rec.sessionId = session.id;
      if (!session.connectUrl) throw new ReportBrowserError("bad_response", "Browserbase did not return a connection", 502);
      if (session.projectId && !plan.projectIds.includes(session.projectId)) throw new ReportBrowserError("bad_response", "Browser belongs to an unexpected project", 502);

      const startedAt = now();
      const record: SignInRecord = {
        sessionId: session.id, contextId: ctx.id, startedBy: adminId, startedAt: startedAt.toISOString(),
        expiresAt: new Date(startedAt.getTime() + SIGNIN_SESSION_SECONDS * 1000).toISOString(),
      };
      await deps.store.save(record);

      // Hold the connection open (closing it would end the session) and open only the sign-in page.
      socket = deps.openSocket(session.connectUrl);
      const pending = new Map<number, (m: any) => void>();
      let n = 0;
      socket.onMessage((data) => {
        try { const m = JSON.parse(data); if (typeof m.id === "number") { pending.get(m.id)?.(m); pending.delete(m.id); } } catch { /* ignore */ }
      });
      await socket.opened;
      const targets = await cdp(socket, pending, () => ++n, "Target.getTargets");
      const page = (targets.targetInfos ?? []).find((t: { type?: string }) => t.type === "page");
      if (!page?.targetId) throw new ReportBrowserError("cdp_error", "Browser has no tab to open");
      const { sessionId: tab } = await cdp(socket, pending, () => ++n, "Target.attachToTarget", { targetId: page.targetId, flatten: true });
      await cdp(socket, pending, () => ++n, "Page.navigate", { url: CHIPPLY_START_URL }, tab);
      // From here on the Hub sends nothing else to the browser.
      const sock = socket;
      sock.onError(() => { if (active?.socket === sock) void end("The browser connection dropped"); });

      const takeover = await liveLink(session.id);
      active = { ...record, socket, timer: null };
      active.timer = setTimer(() => { void end("Ended after 15 minutes"); }, SIGNIN_SESSION_SECONDS * 1000);
      emit("started");
      return { takeover, status: await status(adminId) };
    } catch (e) {
      try { socket?.close(); } catch { /* closed */ }
      if (rec.sessionId || rec.contextId) await cleanup({ sessionId: rec.sessionId ?? "", contextId: rec.contextId }).catch(() => undefined);
      if (rec.sessionId) await deps.store.clear().catch(() => undefined);
      emit("start_failed");
      throw e;
    } finally { starting = false; }
  }

  /** New takeover link for the same admin, e.g. after closing the tab. */
  async function reissue(adminId: string) {
    if (!active) throw new ReportBrowserError("not_active", "No Chipply sign-in is open", 404);
    if (active.startedBy !== adminId) throw new ReportBrowserError("forbidden", "Only the admin who started this sign-in can open it", 403);
    return liveLink(active.sessionId);
  }

  async function disconnect(adminId: string) {
    await recoverOrphan();
    if (!active) return status(adminId);
    await end("Disconnected by an admin");
    return status(adminId);
  }

  return { start, reissue, disconnect, status, end };
}
