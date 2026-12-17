/**
 * QuickBooks Online PRODUCTION connection — reviewable development implementation.
 *
 * Status (2026-12-05): go-live approved by Tyler. Enabled only when ALL of these hold:
 *  - PRODUCTION_CONNECTION_REVIEWED is true in code (flipping it back off disables it everywhere);
 *  - it runs inside the published Hub (REPLIT_DEPLOYMENT=1) — the development workspace always
 *    reports disabled, so it can never connect to the real books;
 *  - its own flag, its own Intuit production app keys, its own token encryption key and an
 *    explicit published-host redirect URI are set.
 *
 * Separation from the sandbox connection (lib/quickbooks/sandbox.ts):
 *  - different routes (/api/auth/quickbooks/* vs /api/auth/quickbooks-sandbox/*), browser-binding
 *    cookie, storage keys, environment variables and token encryption key (no SESSION_SECRET fallback);
 *  - tokens are sealed with a different key-derivation context and realm label, so a sandbox
 *    token blob can never be opened as a production one (or vice versa);
 *  - the only accounting host is quickbooks.api.intuit.com; the sandbox host is never called here.
 *
 * The connect/verify path is read-only by construction: exactly two accounting calls, both GET —
 * CompanyInfo and the Account list (metadata only; balances are dropped before returning).
 * Note: Intuit's OAuth scope (com.intuit.quickbooks.accounting) itself permits writes; read-only
 * is enforced by this code.
 *
 * The ONLY write path is `checksAccounting()` for Finance → Chipply Checks (reviewed 2026-12-05).
 * It is separate from the verify path, uses the same fixed allowlist as the sandbox (vendor /
 * account / bill / purchase / bill-payment reads; create vendor; create Print Later check — never
 * an update, delete, void, send or bill payment), and refuses every POST unless the caller passes
 * the Chipply Checks production-writes switch (CHIPPLY_CHECKS_PRODUCTION_WRITES, off by default).
 *
 * Tokens and provider responses are never logged or returned to the browser.
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { isAllowedAccountingRequest, openSecret, QB_SCOPE, safeEqual, sealSecret, sha256, type PendingState } from "./sandbox";
import type { ConnectionStore } from "./sandboxStore";

/** Approved by Tyler for go-live on 2026-12-05 (read-only connect, verify, disconnect). */
export const PRODUCTION_CONNECTION_REVIEWED = true;

export const QB_PRODUCTION_API_BASE = "https://quickbooks.api.intuit.com";
export const QB_PROD_ROUTE_BASE = "/api/auth/quickbooks";
export const QB_PROD_CALLBACK_PATH = `${QB_PROD_ROUTE_BASE}/callback`;
export const QB_PROD_BINDING_COOKIE = "hub_qb_prod_bind";
export const QB_PROD_SETTINGS_PATH = "/settings?group=connections&section=quickbooks";
export const QB_PROD_STORE_PREFIX = "quickbooks_production";
export const PROD_STATE_TTL_MS = 10 * 60_000;
const ACCESS_RENEW_MARGIN_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;

/**
 * Intuit's OpenID discovery document (production). The OAuth sign-in, token and revoke
 * addresses come from it rather than being typed into the code. It is public (no keys).
 * Fetched only when the connection is enabled, cached for 24 hours, and fails closed:
 * if it can't be read or holds a non-Intuit address, the action stops with an error.
 */
export const QB_PRODUCTION_DISCOVERY_URL = "https://developer.api.intuit.com/.well-known/openid_configuration";
export const DISCOVERY_CACHE_MS = 24 * 60 * 60 * 1000;
export type OAuthEndpoints = { authorize: string; token: string; revoke: string };
const DiscoveryDocument = z.object({
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  revocation_endpoint: z.string(),
});
/** HTTPS, default port, no credentials, and a host on intuit.com itself. */
export function isIntuitEndpoint(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  return u.protocol === "https:" && u.port === "" && !u.username && !u.password && !u.hash &&
    (u.hostname === "intuit.com" || u.hostname.endsWith(".intuit.com"));
}
let discoveryCache: { endpoints: OAuthEndpoints; fetchedAt: number } | null = null;
export function resetDiscoveryCacheForTests() { discoveryCache = null; }
const SEAL_CONTEXT = "hub-quickbooks-production";
const MINOR_VERSION = "75";

/**
 * Items Intuit's production review asks about that are NOT confirmed. They stay
 * "unknown" until Tyler supplies confirmed facts; nothing here is a placeholder policy.
 */
export const PRODUCTION_READINESS_GAPS = [
  { id: "hosting-region", label: "Hosting / data region", state: "unknown", note: "Not visible to the agent; confirm in the Publishing tool (Advanced)." },
  { id: "redirect-registered", label: "Production redirect URI registered at Intuit", state: "unknown", note: "Confirm the exact callback address is saved under the Intuit app's Production settings." },
] as const;

export type Env = Record<string, string | undefined>;
export interface ProductionConfig {
  enabled: boolean;
  disabledReasons: string[];
  clientId: string;
  clientSecret: string;
  redirectUri: string | null;
  encryptionSecret: string | null;
}

const CALLBACK_RE = /^https:\/\/([a-z0-9.-]+)\/api\/auth\/quickbooks\/callback$/i;

/** Every gate must pass. Reasons name settings only — never values. */
export function readProductionConfig(env: Env = process.env, reviewed: boolean = PRODUCTION_CONNECTION_REVIEWED): ProductionConfig {
  const reasons: string[] = [];
  if (!reviewed) reasons.push("Production connection code has not been reviewed and approved (code gate off)");
  if (env.REPLIT_DEPLOYMENT !== "1") reasons.push("Runs only in the published Hub; this is the development workspace");
  if (env.QUICKBOOKS_PRODUCTION_ENABLED !== "true") reasons.push("QUICKBOOKS_PRODUCTION_ENABLED is not true");
  const clientId = env.QUICKBOOKS_PRODUCTION_CLIENT_ID ?? "";
  const clientSecret = env.QUICKBOOKS_PRODUCTION_CLIENT_SECRET ?? "";
  if (!clientId) reasons.push("QUICKBOOKS_PRODUCTION_CLIENT_ID is not set");
  if (!clientSecret) reasons.push("QUICKBOOKS_PRODUCTION_CLIENT_SECRET is not set");
  if (clientId && clientId === env.QUICKBOOKS_SANDBOX_CLIENT_ID) reasons.push("Production client ID must differ from the sandbox client ID");
  const key = env.QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY || null;
  if (!key) reasons.push("QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY is not set (no fallback)");
  else if (key.length < 32) reasons.push("QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY is too short");
  else if (key === env.QUICKBOOKS_TOKEN_ENCRYPTION_KEY || key === env.SESSION_SECRET) reasons.push("Production token key must not reuse the sandbox or session key");
  const redirectUri = env.QUICKBOOKS_PRODUCTION_REDIRECT_URI || null;
  if (!redirectUri) reasons.push("QUICKBOOKS_PRODUCTION_REDIRECT_URI is not set (no development fallback)");
  else {
    const m = CALLBACK_RE.exec(redirectUri);
    const host = m?.[1]?.toLowerCase() ?? "";
    if (!m) reasons.push("Redirect URI must be an https URL ending in /api/auth/quickbooks/callback");
    else if (host.endsWith(".replit.dev") || host === (env.REPLIT_DEV_DOMAIN ?? "").toLowerCase() || host === "localhost" || /^[\d.]+$/.test(host)) {
      reasons.push("Redirect URI must use the published Hub host, not a development or local host");
    }
  }
  return { enabled: reasons.length === 0, disabledReasons: reasons, clientId, clientSecret, redirectUri, encryptionSecret: key };
}

export interface ProductionConnection {
  environment: "production";
  realmId: string;
  sealedTokens: string;
  accessExpiresAt: string;
  refreshExpiresAt: string | null;
  connectedAt: string;
  connectedBy: string;
  renewedAt: string | null;
  reauthorizationRequired: boolean;
}
export type ProductionStore = ConnectionStore<ProductionConnection>;

export class QuickBooksProductionError extends Error {
  constructor(public code: "disabled" | "state_invalid" | "denied" | "exchange_failed" | "not_connected" |
    "reauthorization_required" | "renewal_failed" | "read_failed" | "request_not_allowed" | "discovery_failed" | "write_uncertain",
    message: string, public intuitTid: string | null = null) { super(message); }
}

const TokenResponse = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().positive(),
  x_refresh_token_expires_in: z.number().positive().optional(), token_type: z.string().optional(),
});
const CompanyInfoResponse = z.object({
  CompanyInfo: z.object({ CompanyName: z.string(), LegalName: z.string().optional(), Country: z.string().optional() }),
});
const AccountQueryResponse = z.object({
  QueryResponse: z.object({
    Account: z.array(z.object({
      Id: z.string(), Name: z.string(), AccountType: z.string().optional(), AccountSubType: z.string().optional(),
      Classification: z.string().optional(), Active: z.boolean().optional(),
    })).optional(),
  }),
});

/** The complete set of accounting requests the production connection may make. */
export function isAllowedProductionRead(method: string, url: string, realmId: string): boolean {
  if (method !== "GET" || !/^\d{1,20}$/.test(realmId)) return false;
  const base = `${QB_PRODUCTION_API_BASE}/v3/company/${realmId}`;
  return url === `${base}/companyinfo/${realmId}?minorversion=${MINOR_VERSION}` || url === accountQueryUrl(realmId);
}
function accountQueryUrl(realmId: string) {
  return `${QB_PRODUCTION_API_BASE}/v3/company/${realmId}/query?query=${encodeURIComponent("select * from Account startposition 1 maxresults 1000")}&minorversion=${MINOR_VERSION}`;
}
/**
 * Chipply Checks allowlist on the production host: the same fixed list as the sandbox, and
 * no POST at all unless the production-writes switch is on.
 */
export function isAllowedProductionChecksRequest(method: string, path: string, body: unknown, writesEnabled: boolean): boolean {
  if (method === "POST" && !writesEnabled) return false;
  return isAllowedAccountingRequest(method, path, body);
}
function maskRealm(realmId: string) { return realmId.length <= 4 ? "••••" : `••••${realmId.slice(-4)}`; }

/**
 * Intuit troubleshooting IDs. When an Intuit response is not OK, the value of its `intuit_tid` header is kept
 * with the time, the step and the HTTP status, so an admin can quote it to Intuit support. Bodies, tokens,
 * company data and URLs are never recorded. Only the newest TID_HISTORY_LIMIT entries are kept.
 */
export const TID_HISTORY_LIMIT = 10;
export type IntuitStep = "discovery" | "token" | "revoke" | "company_info" | "accounts" | "chipply_checks";
export type IntuitFailure = { at: string; step: IntuitStep; httpStatus: number; intuitTid: string | null };
export interface IntuitTidLog { record(entry: IntuitFailure): Promise<void>; recent(): Promise<IntuitFailure[]> }
/** Accepts only plain ID characters so a header can never inject text into the screen or storage. */
export function cleanIntuitTid(raw: string | null): string | null {
  return raw && /^[A-Za-z0-9._-]{1,100}$/.test(raw) ? raw : null;
}
export function memoryIntuitTidLog(): IntuitTidLog {
  let list: IntuitFailure[] = [];
  return { async record(e) { list = [e, ...list].slice(0, TID_HISTORY_LIMIT); }, async recent() { return list; } };
}

export interface ProductionDeps { config: ProductionConfig; store: ProductionStore; fetch: typeof fetch; now?: () => Date; tidLog?: IntuitTidLog }

let localChain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = localChain.then(fn, fn);
  localChain = run.catch(() => undefined);
  return run;
}

export function createProductionService(deps: ProductionDeps) {
  const { config, store } = deps;
  const now = deps.now ?? (() => new Date());
  const tidLog = deps.tidLog ?? memoryIntuitTidLog();
  /** Records the intuit_tid of a failed Intuit response. Never blocks or breaks the action itself. */
  const noteFailure = async (step: IntuitStep, res: Response) => {
    if (res.ok) return;
    try { await tidLog.record({ at: now().toISOString(), step, httpStatus: res.status, intuitTid: cleanIntuitTid(res.headers.get("intuit_tid")) }); }
    catch { /* diagnostics must never affect the QuickBooks action */ }
  };
  const stepFor = (url: string, oauth?: OAuthEndpoints): IntuitStep =>
    oauth && url === oauth.revoke ? "revoke" : oauth && url === oauth.token ? "token" : url.includes("/companyinfo/") ? "company_info" : "accounts";
  const aad = (realmId: string) => `quickbooks-production:${realmId}`;
  const requireEnabled = () => { if (!config.enabled) throw new QuickBooksProductionError("disabled", "The QuickBooks production connection is disabled"); };
  const basic = () => `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`;
  /** Latest OAuth endpoints from Intuit's discovery document (cached 24h; never guessed). */
  async function endpoints(): Promise<OAuthEndpoints> {
    if (discoveryCache && now().getTime() - discoveryCache.fetchedAt < DISCOVERY_CACHE_MS) return discoveryCache.endpoints;
    let body: unknown = null;
    try {
      const res = await deps.fetch(QB_PRODUCTION_DISCOVERY_URL, { method: "GET", headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      await noteFailure("discovery", res);
      if (res.ok) body = await res.json().catch(() => null);
    } catch { body = null; }
    const d = DiscoveryDocument.safeParse(body);
    if (!d.success) throw new QuickBooksProductionError("discovery_failed", "Could not read Intuit's OAuth discovery document; try again later");
    const e = { authorize: d.data.authorization_endpoint, token: d.data.token_endpoint, revoke: d.data.revocation_endpoint };
    if (![e.authorize, e.token, e.revoke].every(isIntuitEndpoint)) {
      throw new QuickBooksProductionError("discovery_failed", "Intuit's discovery document listed an unexpected address; nothing was sent");
    }
    discoveryCache = { endpoints: e, fetchedAt: now().getTime() };
    return e;
  }
  /** Every outbound request passes here: discovered Intuit OAuth endpoints or the two allowlisted reads. */
  const send = (url: string, init: RequestInit, realmId?: string, oauth?: OAuthEndpoints) => {
    const isOAuth = init.method === "POST" && !!oauth && (url === oauth.token || url === oauth.revoke);
    if (!isOAuth && !(realmId && isAllowedProductionRead(init.method ?? "GET", url, realmId))) {
      throw new QuickBooksProductionError("request_not_allowed", "That QuickBooks request is not permitted");
    }
    return deps.fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
      .then(async res => { await noteFailure(stepFor(url, isOAuth ? oauth : undefined), res); return res; });
  };

  async function exchange(body: URLSearchParams) {
    let res: Response;
    try {
      const ep = await endpoints();
      res = await send(ep.token, { method: "POST", body, headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" } }, undefined, ep);
    } catch { return { ok: false as const, invalidGrant: false }; }
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { error?: string } | null;
      return { ok: false as const, invalidGrant: res.status === 400 && err?.error === "invalid_grant" };
    }
    const parsed = TokenResponse.safeParse(await res.json().catch(() => null));
    return parsed.success ? { ok: true as const, tokens: parsed.data } : { ok: false as const, invalidGrant: false };
  }
  function build(realmId: string, t: z.infer<typeof TokenResponse>, base: Partial<ProductionConnection>): ProductionConnection {
    const at = now();
    return {
      environment: "production", realmId,
      sealedTokens: sealSecret(config.encryptionSecret!, JSON.stringify({ accessToken: t.access_token, refreshToken: t.refresh_token }), aad(realmId), SEAL_CONTEXT),
      accessExpiresAt: new Date(at.getTime() + t.expires_in * 1000).toISOString(),
      refreshExpiresAt: t.x_refresh_token_expires_in ? new Date(at.getTime() + t.x_refresh_token_expires_in * 1000).toISOString() : null,
      connectedAt: base.connectedAt ?? at.toISOString(), connectedBy: base.connectedBy ?? "unknown",
      renewedAt: base.renewedAt ?? null, reauthorizationRequired: false,
    };
  }
  const tokensOf = (c: ProductionConnection): { accessToken: string; refreshToken: string } =>
    JSON.parse(openSecret(config.encryptionSecret!, c.sealedTokens, aad(c.realmId), SEAL_CONTEXT));

  async function accessToken(force = false): Promise<{ token: string; realmId: string }> {
    const outcome = await serialize(() => store.withConnectionLock(async (current, tx): Promise<{ token: string; realmId: string } | { failure: QuickBooksProductionError }> => {
      if (!current || current.environment !== "production") throw new QuickBooksProductionError("not_connected", "QuickBooks production is not connected");
      if (current.reauthorizationRequired) throw new QuickBooksProductionError("reauthorization_required", "Reconnect QuickBooks");
      const tokens = tokensOf(current);
      if (!force && new Date(current.accessExpiresAt).getTime() - now().getTime() > ACCESS_RENEW_MARGIN_MS) return { token: tokens.accessToken, realmId: current.realmId };
      const r = await exchange(new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refreshToken }));
      if (!r.ok) {
        if (r.invalidGrant) {
          await tx.save({ ...current, reauthorizationRequired: true });
          return { failure: new QuickBooksProductionError("reauthorization_required", "QuickBooks rejected the saved authorization; reconnect") };
        }
        throw new QuickBooksProductionError("renewal_failed", "QuickBooks token renewal failed; try again later");
      }
      await tx.save(build(current.realmId, r.tokens, { ...current, renewedAt: now().toISOString() }));
      return { token: r.tokens.access_token, realmId: current.realmId };
    }));
    if ("failure" in outcome) throw outcome.failure;
    return outcome;
  }
  async function readJson(url: (realmId: string) => string) {
    const go = async (force: boolean) => {
      const { token, realmId } = await accessToken(force);
      try { return await send(url(realmId), { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }, realmId); }
      catch (e) { if (e instanceof QuickBooksProductionError) throw e; throw new QuickBooksProductionError("read_failed", "Could not reach QuickBooks"); }
    };
    let res = await go(false);
    if (res.status === 401) res = await go(true);
    if (!res.ok) throw new QuickBooksProductionError("read_failed", `QuickBooks returned ${res.status}`);
    return res.json().catch(() => null);
  }

  return {
    async status() {
      const c = await store.read();
      return {
        enabled: config.enabled, disabledReasons: config.disabledReasons, environment: "production" as const,
        redirectUri: config.redirectUri, connected: !!c, reauthorizationRequired: c?.reauthorizationRequired ?? false,
        realm: c ? maskRealm(c.realmId) : null, connectedAt: c?.connectedAt ?? null, connectedBy: c?.connectedBy ?? null,
        renewedAt: c?.renewedAt ?? null, accessExpiresAt: c?.accessExpiresAt ?? null, refreshExpiresAt: c?.refreshExpiresAt ?? null,
        readinessGaps: PRODUCTION_READINESS_GAPS, writeCapability: false as const,
        intuitFailures: await tidLog.recent().catch(() => [] as IntuitFailure[]),
      };
    },
    async startAuthorization(staffId: string) {
      requireEnabled();
      const ep = await endpoints(); // before any state is stored, so a discovery failure consumes nothing
      const state = randomBytes(32).toString("base64url");
      const binding = randomBytes(32).toString("base64url");
      await store.putState({ stateHash: sha256(state), bindingHash: sha256(binding), staffId, expiresAt: new Date(now().getTime() + PROD_STATE_TTL_MS).toISOString() } satisfies PendingState);
      const url = new URL(ep.authorize);
      url.search = new URLSearchParams({ client_id: config.clientId, response_type: "code", scope: QB_SCOPE, redirect_uri: config.redirectUri!, state }).toString();
      return { authorizeUrl: url.toString(), binding };
    },
    async completeAuthorization(input: { state?: string; code?: string; realmId?: string; error?: string; staffId: string; binding?: string }) {
      requireEnabled();
      const pending = await store.takeState();
      if (!pending || !input.state || !input.binding || new Date(pending.expiresAt).getTime() <= now().getTime() ||
        !safeEqual(pending.stateHash, sha256(input.state)) || !safeEqual(pending.bindingHash, sha256(input.binding)) || pending.staffId !== input.staffId) {
        throw new QuickBooksProductionError("state_invalid", "The QuickBooks authorization request was not recognized or has expired");
      }
      if (input.error) throw new QuickBooksProductionError("denied", "QuickBooks authorization was not granted");
      if (!input.code || !input.realmId || !/^\d{1,20}$/.test(input.realmId)) throw new QuickBooksProductionError("exchange_failed", "QuickBooks returned an incomplete authorization");
      const r = await exchange(new URLSearchParams({ grant_type: "authorization_code", code: input.code, redirect_uri: config.redirectUri! }));
      if (!r.ok) throw new QuickBooksProductionError("exchange_failed", "QuickBooks authorization could not be completed");
      const realmId = input.realmId;
      await serialize(() => store.withConnectionLock(async (_c, tx) => { await tx.save(build(realmId, r.tokens, { connectedBy: input.staffId })); }));
      return { realm: maskRealm(realmId) };
    },
    /** First live verification: company identity + account metadata. GET only; balances dropped; nothing stored. */
    async verifyIdentity() {
      requireEnabled();
      const info = CompanyInfoResponse.safeParse(await readJson(r => `${QB_PRODUCTION_API_BASE}/v3/company/${r}/companyinfo/${r}?minorversion=${MINOR_VERSION}`));
      if (!info.success) throw new QuickBooksProductionError("read_failed", "Unexpected QuickBooks company response");
      const acc = AccountQueryResponse.safeParse(await readJson(accountQueryUrl));
      if (!acc.success) throw new QuickBooksProductionError("read_failed", "Unexpected QuickBooks account response");
      const accounts = (acc.data.QueryResponse.Account ?? []).map(a => ({
        id: a.Id, name: a.Name, type: a.AccountType ?? null, subType: a.AccountSubType ?? null,
        classification: a.Classification ?? null, active: a.Active ?? null,
      })).sort((a, b) => a.name.localeCompare(b.name));
      const c = info.data.CompanyInfo;
      return { environment: "production" as const, checkedAt: now().toISOString(),
        company: { name: c.CompanyName, legalName: c.LegalName ?? null, country: c.Country ?? null },
        accounts, accountCount: accounts.length, writeCapability: false as const };
    },
    /**
     * Finance → Chipply Checks accounting client (published Hub only). Separate from the
     * read-only verify path. Creates carry a requestid (Intuit's idempotency key) and never
     * Id/SyncToken. A create whose outcome is unknown throws `write_uncertain`; callers must
     * reconcile by reading, never by resending. Every response's intuit_tid is returned.
     */
    checksAccounting(opts: { writesEnabled: boolean }) {
      let pinnedRealm: string | undefined;
      return {
        async companyKey() {
          const current = await store.read();
          if (!current || (pinnedRealm && pinnedRealm !== current.realmId)) throw new QuickBooksProductionError("read_failed", "QuickBooks company changed");
          pinnedRealm = current.realmId;
          return createHash("sha256").update(`production:${pinnedRealm}`).digest("hex");
        },
        async request(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: unknown; intuitTid: string | null }> {
          requireEnabled();
          if (!isAllowedProductionChecksRequest(method, path, body, opts.writesEnabled)) {
            throw new QuickBooksProductionError("request_not_allowed", "That QuickBooks request is not permitted");
          }
          const go = async (force: boolean) => {
            const { token, realmId } = await accessToken(force);
            if (pinnedRealm && pinnedRealm !== realmId) throw new QuickBooksProductionError("read_failed", "QuickBooks company changed");
            const sep = path.includes("?") ? "&" : "?";
            const url = `${QB_PRODUCTION_API_BASE}/v3/company/${encodeURIComponent(realmId)}${path}${sep}minorversion=${MINOR_VERSION}`;
            return deps.fetch(url, { method, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), headers: {
              Authorization: `Bearer ${token}`, Accept: "application/json",
              ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
          };
          let res: Response;
          try {
            res = await go(false);
            // 401 means the request was not processed, so one renewal + resend is safe.
            if (res.status === 401) res = await go(true);
          } catch (e) {
            if (e instanceof QuickBooksProductionError) throw e;
            if (method === "POST") throw new QuickBooksProductionError("write_uncertain", "QuickBooks did not confirm the result");
            throw new QuickBooksProductionError("read_failed", "Could not reach QuickBooks");
          }
          await noteFailure("chipply_checks", res);
          const intuitTid = cleanIntuitTid(res.headers.get("intuit_tid"));
          if (method === "POST" && res.status >= 500) throw new QuickBooksProductionError("write_uncertain", "QuickBooks did not confirm the result", intuitTid);
          const parsed = await res.json().catch(() => null);
          if (method === "POST" && res.ok && parsed === null) throw new QuickBooksProductionError("write_uncertain", "QuickBooks did not confirm the result", intuitTid);
          return { status: res.status, body: parsed, intuitTid };
        },
        /** The connected company's name (same CompanyInfo read as verify). */
        async companyName(): Promise<string> {
          requireEnabled();
          const info = CompanyInfoResponse.safeParse(await readJson(r => `${QB_PRODUCTION_API_BASE}/v3/company/${r}/companyinfo/${r}?minorversion=${MINOR_VERSION}`));
          if (!info.success) throw new QuickBooksProductionError("read_failed", "Unexpected QuickBooks company response");
          return info.data.CompanyInfo.CompanyName;
        },
      };
    },
    /** Revocation is best effort; the local production connection is always removed. Never touches the sandbox. */
    async disconnect() {
      return serialize(() => store.withConnectionLock(async (current, tx) => {
        if (!current) return { removed: false, revoked: false };
        let revoked = false;
        if (config.enabled) {
          try {
            const { refreshToken } = tokensOf(current);
            const ep = await endpoints();
            const res = await send(ep.revoke, { method: "POST", headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ token: refreshToken }) }, undefined, ep);
            revoked = res.ok;
          } catch { revoked = false; }
        }
        await tx.remove();
        return { removed: true, revoked };
      }));
    },
  };
}
export type ProductionService = ReturnType<typeof createProductionService>;
