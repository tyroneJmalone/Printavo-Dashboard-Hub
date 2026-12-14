/**
 * Finance → Chipply Checks → report-browser pilot (DEVELOPMENT ONLY, admin only).
 *
 * Browserbase is used through its REST API with the API key read server-side
 * from Replit Secrets (BROWSERBASE_API_KEY). The project id is inferred by
 * Browserbase from the key. Isolated from QuickBooks: nothing here imports or
 * calls the accounting code.
 *
 * Confidentiality rules enforced before any browser is created:
 *  - recording and session logs off; captcha solving, stealth/verified and
 *    proxies off; no keep-alive; short timeout;
 *  - a known plan must be confirmed first (project concurrency matches the
 *    Free, Developer or Startup plan, and usage is readable and below that
 *    plan's included time, so a paid plan never runs into overage);
 *  - the API key, connect URL, signing key and live-view URLs are never
 *    returned, stored or logged. Only a short session reference is kept.
 */

export const BROWSERBASE_API = "https://api.browserbase.com";
/** Free plan facts from Browserbase "Plans & pricing" (checked 2026-12-04). */
export const FREE_PLAN = { concurrency: 3, browserMinutesPerMonth: 60, maxSessionSeconds: 900 } as const;
/** Leave headroom inside the free allocation. */
export const FREE_MINUTES_STOP_AT = 50;
/**
 * Browserbase plans, recognised by the project's concurrency (the only plan
 * signal the API exposes). Included browser hours from "Plans & pricing"
 * (checked 2026-12-11): Free 1 h, Developer 100 h, Startup 500 h. The Hub stops
 * before the included time runs out so a paid plan never goes into overage.
 */
export const PLAN_TIERS = [
  { name: "Free", concurrency: 3, includedMinutes: 60, stopAt: FREE_MINUTES_STOP_AT },
  { name: "Developer", concurrency: 25, includedMinutes: 6000, stopAt: 5700 },
  { name: "Startup", concurrency: 100, includedMinutes: 30000, stopAt: 28500 },
] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];
export const SMOKE_TIMEOUT_SECONDS = 60;

export const SAFE_BROWSER_SETTINGS = Object.freeze({
  recordSession: false,
  logSession: false,
  solveCaptchas: false,
  blockAds: false,
});

export interface SessionBody {
  browserSettings: typeof SAFE_BROWSER_SETTINGS & { context?: { id: string; persist: boolean }; allowedDomains?: string[] };
  keepAlive: false;
  proxies: false;
  timeout: number;
  userMetadata: Record<string, string>;
}

export class ReportBrowserError extends Error {
  /** HTTP status Browserbase returned, when the error came from its API. */
  httpStatus?: number;
  constructor(public code: string, message: string, public status = 409) { super(message); }
}

/** Throws unless a session body keeps every confidentiality and free-tier rule. */
export function assertSafeSessionBody(body: unknown): asserts body is SessionBody {
  const b = body as Record<string, unknown> & { browserSettings?: Record<string, unknown> };
  const s = b?.browserSettings ?? {};
  const problems: string[] = [];
  if (s.recordSession !== false) problems.push("recording must be off");
  if (s.logSession !== false) problems.push("session logs must be off");
  if (s.solveCaptchas !== false) problems.push("captcha solving must be off");
  if ("advancedStealth" in s || "verified" in s) problems.push("stealth/verified must not be requested");
  if ("fingerprint" in s) problems.push("fingerprint overrides must not be requested");
  if (b.proxies !== false) problems.push("proxies must be off");
  if (b.keepAlive !== false) problems.push("keep-alive must be off");
  if ("projectId" in b) problems.push("project id must be inferred from the key");
  if ("region" in b) problems.push("region must stay default");
  if (typeof b.timeout !== "number" || b.timeout < 60 || b.timeout > FREE_PLAN.maxSessionSeconds) problems.push("timeout must be 60–900 seconds");
  if (s.size !== undefined && s.size !== "regular") problems.push("only the regular (free) browser size is allowed");
  if (problems.length) throw new ReportBrowserError("unsafe_session_config", `Refused: ${problems.join("; ")}`);
}

export function smokeSessionBody(): SessionBody {
  return {
    browserSettings: { ...SAFE_BROWSER_SETTINGS },
    keepAlive: false, proxies: false, timeout: SMOKE_TIMEOUT_SECONDS,
    userMetadata: { purpose: "hub_dev_blank_smoke" },
  };
}

/** Strips anything URL- or token-like from text that may be shown or stored. */
export function scrub(text: string): string {
  return text
    .replace(/\b(?:wss?|https?):\/\/\S+/gi, "[url removed]")
    .replace(/\b(?:bb_[a-z]+_[A-Za-z0-9_-]+|[A-Za-z0-9_-]{32,})\b/g, "[token removed]")
    .slice(0, 200);
}

export interface CdpSocket {
  send(data: string): void;
  close(): void;
  onMessage(fn: (data: string) => void): void;
  onError(fn: () => void): void;
  opened: Promise<void>;
}
export type OpenSocket = (url: string) => CdpSocket;

export const openGlobalWebSocket: OpenSocket = (url) => {
  const ws = new WebSocket(url);
  let onMsg: (d: string) => void = () => {};
  let onErr: () => void = () => {};
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new ReportBrowserError("connect_failed", "Could not connect to the browser")), { once: true });
  });
  ws.addEventListener("message", (e) => onMsg(typeof e.data === "string" ? e.data : ""));
  ws.addEventListener("error", () => onErr());
  ws.addEventListener("close", () => onErr());
  return {
    send: (d) => ws.send(d), close: () => { try { ws.close(); } catch { /* already closed */ } },
    onMessage: (fn) => { onMsg = fn; }, onError: (fn) => { onErr = fn; }, opened,
  };
};

export interface SmokeStep { name: string; ok: boolean; detail: string }
export interface SmokeResult {
  ok: boolean;
  at: string;
  durationMs: number;
  steps: SmokeStep[];
  plan: { confirmedFree: boolean; planName?: string | null; includedMinutes?: number | null; concurrency: number | null; browserMinutesUsed: number | null };
  browserProduct: string | null;
  /** Last 6 characters of the Browserbase session id — enough to find it, nothing more. */
  sessionRef: string | null;
  released: boolean;
  finalStatus: string | null;
  settings: { recording: "off"; sessionLogs: "off"; captchaSolving: "off"; stealth: "off"; proxies: "off"; keepAlive: "off"; timeoutSeconds: number };
  stoppedBeforeBrowser: boolean;
}

export interface BrowserbaseDeps {
  apiKey: string | undefined;
  fetch: typeof fetch;
  openSocket: OpenSocket;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  isDeployment?: boolean;
}

export function createBrowserbaseClient(deps: BrowserbaseDeps) {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));

  async function call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    if (!deps.apiKey) throw new ReportBrowserError("not_configured", "BROWSERBASE_API_KEY is not set in development Secrets");
    let res: Response;
    try {
      res = await deps.fetch(`${BROWSERBASE_API}${path}`, {
        method,
        headers: { "X-BB-API-Key": deps.apiKey, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new ReportBrowserError("network", "Browserbase could not be reached", 502);
    }
    if (res.status === 401 || res.status === 403) throw new ReportBrowserError("unauthorized", "Browserbase rejected the API key", 502);
    if (res.status === 402) throw new ReportBrowserError("plan_limit", "Browserbase reports a plan or billing limit", 502);
    if (res.status === 429) throw new ReportBrowserError("rate_limited", "Browserbase rate limit reached; try later", 502);
    if (!res.ok) {
      let msg = "";
      try { msg = scrub(String(((await res.json()) as { message?: unknown }).message ?? "")); } catch { /* no body */ }
      const e = new ReportBrowserError("api_error", `Browserbase returned ${res.status}${msg ? `: ${msg}` : ""}`, 502);
      e.httpStatus = res.status;
      throw e;
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /** Confirms a known plan and headroom inside its included time without creating anything. */
  async function checkPlan() {
    const projects = await call<Array<{ id: string; concurrency: number }>>("GET", "/v1/projects");
    if (!Array.isArray(projects) || projects.length === 0) throw new ReportBrowserError("plan_unconfirmed", "No Browserbase project is visible to this key");
    const concurrency = Math.max(...projects.map(p => Number(p.concurrency)));
    const tier = PLAN_TIERS.find(t => projects.every(p => Number(p.concurrency) === t.concurrency));
    if (!tier) {
      throw new ReportBrowserError("plan_unconfirmed", `Browserbase plan not recognised: project concurrency is ${concurrency} (Free 3, Developer 25, Startup 100)`);
    }
    let minutes = 0;
    for (const p of projects) {
      const u = await call<{ browserMinutes?: unknown }>("GET", `/v1/projects/${encodeURIComponent(p.id)}/usage`);
      if (typeof u?.browserMinutes !== "number") throw new ReportBrowserError("plan_unconfirmed", "Browserbase usage could not be read");
      minutes += u.browserMinutes;
    }
    if (minutes >= tier.stopAt) throw new ReportBrowserError("free_allocation_low", `Included browser time on the Browserbase ${tier.name} plan is nearly used (${minutes} of ${tier.includedMinutes} minutes)${tier.name === "Free" ? ". Browserbase still reports the Free plan for this API key" : ""}`);
    return { projectIds: projects.map(p => p.id), concurrency, browserMinutesUsed: minutes, planName: tier.name, includedMinutes: tier.includedMinutes };
  }

  async function release(id: string) {
    await call("POST", `/v1/sessions/${encodeURIComponent(id)}`, { status: "REQUEST_RELEASE" });
  }

  /**
   * Files the browser downloaded in one session, as the ZIP archive Browserbase
   * returns (empty buffer = nothing synced yet). Capped at 20 MB.
   */
  async function downloads(id: string): Promise<Buffer> {
    if (!deps.apiKey) throw new ReportBrowserError("not_configured", "BROWSERBASE_API_KEY is not set in Secrets");
    let res: Response;
    try {
      res = await deps.fetch(`${BROWSERBASE_API}/v1/sessions/${encodeURIComponent(id)}/downloads`, {
        method: "GET", headers: { "X-BB-API-Key": deps.apiKey }, signal: AbortSignal.timeout(30_000),
      });
    } catch { throw new ReportBrowserError("network", "Browserbase could not be reached", 502); }
    if (res.status === 404) return Buffer.alloc(0);
    if (!res.ok) throw new ReportBrowserError("api_error", `Browserbase returned ${res.status} for the downloaded files`, 502);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > 20 * 1024 * 1024) throw new ReportBrowserError("too_large", "The downloaded files are larger than 20 MB", 502);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 20 * 1024 * 1024) throw new ReportBrowserError("too_large", "The downloaded files are larger than 20 MB", 502);
    return buf;
  }

  /** One neutral blank-browser connection: create → CDP Browser.getVersion → release. Never navigates. */
  async function smokeTest(): Promise<SmokeResult> {
    const started = now();
    const body = smokeSessionBody();
    const result: SmokeResult = {
      ok: false, at: started.toISOString(), durationMs: 0, steps: [],
      plan: { confirmedFree: false, concurrency: null, browserMinutesUsed: null },
      browserProduct: null, sessionRef: null, released: false, finalStatus: null, stoppedBeforeBrowser: true,
      settings: { recording: "off", sessionLogs: "off", captchaSolving: "off", stealth: "off", proxies: "off", keepAlive: "off", timeoutSeconds: body.timeout },
    };
    const step = (name: string, ok: boolean, detail: string) => { result.steps.push({ name, ok, detail: scrub(detail) }); };
    const finish = () => { result.durationMs = now().getTime() - started.getTime(); return result; };

    if (deps.isDeployment) { step("environment", false, "Not available outside development"); return finish(); }
    if (!deps.apiKey) { step("secret", false, "BROWSERBASE_API_KEY is not set in development Secrets"); return finish(); }
    step("secret", true, "Key present in server-side Secrets (value not read out)");

    try { assertSafeSessionBody(body); step("confidentiality settings", true, "Recording, logs, captcha solving, stealth, proxies and keep-alive off"); }
    catch (e) { step("confidentiality settings", false, (e as Error).message); return finish(); }

    let plan: Awaited<ReturnType<typeof checkPlan>>;
    try {
      plan = await checkPlan();
      result.plan = { confirmedFree: plan.planName === "Free", planName: plan.planName, includedMinutes: plan.includedMinutes, concurrency: plan.concurrency, browserMinutesUsed: plan.browserMinutesUsed };
      step("plan", true, `${plan.planName} plan confirmed (concurrency ${plan.concurrency}); ${plan.browserMinutesUsed} of ${plan.includedMinutes} included minutes used`);
    } catch (e) { step("plan", false, (e as Error).message); return finish(); }

    let session: { id: string; status: string; connectUrl?: string; projectId?: string };
    try {
      session = await call("POST", "/v1/sessions", body);
      result.stoppedBeforeBrowser = false;
      result.sessionRef = session.id ? session.id.slice(-6) : null;
      if (!session.id || !session.connectUrl) throw new ReportBrowserError("bad_response", "Browserbase did not return a session to connect to");
      if (session.projectId && !plan.projectIds.includes(session.projectId)) throw new ReportBrowserError("bad_response", "Session belongs to an unexpected project");
      step("create blank browser", true, `Session created (${session.status ?? "unknown"})`);
    } catch (e) {
      step("create blank browser", false, (e as Error).message);
      return finish();
    }

    try {
      const socket = deps.openSocket(session.connectUrl!);
      try {
        await withTimeout(socket.opened, 15_000, "Browser connection timed out");
        const reply = new Promise<{ product?: string }>((resolve, reject) => {
          socket.onError(() => reject(new ReportBrowserError("connect_failed", "Browser connection failed")));
          socket.onMessage((data) => {
            try {
              const m = JSON.parse(data) as { id?: number; result?: { product?: string }; error?: unknown };
              if (m.id !== 1) return;
              if (m.error) reject(new ReportBrowserError("cdp_error", "Browser refused the version request"));
              else resolve(m.result ?? {});
            } catch { /* ignore non-JSON frames */ }
          });
        });
        socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
        const v = await withTimeout(reply, 15_000, "Browser did not answer");
        result.browserProduct = typeof v.product === "string" ? scrub(v.product).slice(0, 60) : null;
        step("connect (no navigation)", true, `Connected; browser reported ${result.browserProduct ?? "a version"}`);
      } finally { socket.close(); }
    } catch (e) {
      step("connect (no navigation)", false, (e as Error).message);
    } finally {
      try { await release(session.id); result.released = true; step("close browser", true, "Release requested"); }
      catch (e) { step("close browser", false, `${(e as Error).message}; it will end on its own within ${body.timeout} seconds`); }
    }

    for (let i = 0; i < 5; i++) {
      try {
        const s = await call<{ status: string }>("GET", `/v1/sessions/${encodeURIComponent(session.id)}`);
        result.finalStatus = s.status;
        if (s.status !== "RUNNING" && s.status !== "PENDING") break;
      } catch { break; }
      await sleep(1000);
    }
    if (result.finalStatus) step("final status", result.finalStatus === "COMPLETED", `Browserbase reports ${result.finalStatus}`);

    result.ok = result.steps.every(s => s.ok || s.name === "final status") && result.released && result.browserProduct !== null;
    return finish();
  }

  return { checkPlan, smokeTest, release, downloads, request: call };
}

async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new ReportBrowserError("timeout", message)), ms); })]);
  } finally { if (t) clearTimeout(t); }
}
