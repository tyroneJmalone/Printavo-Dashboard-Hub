/**
 * QuickBooks Online PRODUCTION connection — reviewable development implementation.
 *
 * Status (2026-12-05): prepared for review only. It is OFF everywhere:
 *  - PRODUCTION_CONNECTION_REVIEWED is false in code, so no environment variable can enable it;
 *  - it is enabled only inside the published Hub (REPLIT_DEPLOYMENT=1), and its routes are
 *    currently mounted only in the development workspace, so the two conditions never meet;
 *  - it also needs its own flag, its own Intuit production app keys, its own token
 *    encryption key and an explicit published-host redirect URI.
 *
 * Separation from the sandbox connection (lib/quickbooks/sandbox.ts):
 *  - different routes (/api/auth/quickbooks/* vs /api/auth/quickbooks-sandbox/*), browser-binding
 *    cookie, storage keys, environment variables and token encryption key (no SESSION_SECRET fallback);
 *  - tokens are sealed with a different key-derivation context and realm label, so a sandbox
 *    token blob can never be opened as a production one (or vice versa);
 *  - the only accounting host is quickbooks.api.intuit.com; the sandbox host is never called here.
 *
 * Read-only by construction: this module has exactly two accounting calls, both GET —
 * CompanyInfo and the Account list (metadata only; balances are dropped before returning).
 * There is no POST/update/delete helper. Note: Intuit's OAuth scope
 * (com.intuit.quickbooks.accounting) itself permits writes; read-only is enforced by this code.
 *
 * Tokens and provider responses are never logged or returned to the browser.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { openSecret, QB_AUTHORIZE_URL, QB_REVOKE_URL, QB_SCOPE, QB_TOKEN_URL, safeEqual, sealSecret, sha256, type PendingState } from "./sandbox";
import type { ConnectionStore } from "./sandboxStore";

/** Flip only in a reviewed code change after Tyler's explicit approval. */
export const PRODUCTION_CONNECTION_REVIEWED = false;

export const QB_PRODUCTION_API_BASE = "https://quickbooks.api.intuit.com";
export const QB_PROD_ROUTE_BASE = "/api/auth/quickbooks";
export const QB_PROD_CALLBACK_PATH = `${QB_PROD_ROUTE_BASE}/callback`;
export const QB_PROD_BINDING_COOKIE = "hub_qb_prod_bind";
export const QB_PROD_SETTINGS_PATH = "/settings?group=connections&section=quickbooks";
export const QB_PROD_STORE_PREFIX = "quickbooks_production";
export const PROD_STATE_TTL_MS = 10 * 60_000;
const ACCESS_RENEW_MARGIN_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;
const SEAL_CONTEXT = "hub-quickbooks-production";
const MINOR_VERSION = "75";

/**
 * Items Intuit's production review asks about that are NOT confirmed. They stay
 * "unknown" until Tyler supplies confirmed facts; nothing here is a placeholder policy.
 */
export const PRODUCTION_READINESS_GAPS = [
  { id: "privacy-policy-url", label: "Privacy policy URL", state: "unknown", note: "No approved privacy policy exists or is published." },
  { id: "terms-url", label: "End-user license agreement / terms URL", state: "unknown", note: "No approved terms exist or are published." },
  { id: "hosting-region", label: "Hosting / data region", state: "unknown", note: "Not visible to the agent; confirm in the Publishing tool (Advanced) before answering Intuit." },
  { id: "compliance-questionnaire", label: "Intuit compliance questionnaire answers", state: "unknown", note: "Not drafted or submitted; answers need confirmed facts." },
  { id: "production-keys", label: "Intuit production app keys", state: "unknown", note: "Not set in any environment." },
  { id: "redirect-registered", label: "Production redirect URI registered at Intuit", state: "unknown", note: "Not confirmed." },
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
    "reauthorization_required" | "renewal_failed" | "read_failed" | "request_not_allowed", message: string) { super(message); }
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
function maskRealm(realmId: string) { return realmId.length <= 4 ? "••••" : `••••${realmId.slice(-4)}`; }

export interface ProductionDeps { config: ProductionConfig; store: ProductionStore; fetch: typeof fetch; now?: () => Date }

let localChain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = localChain.then(fn, fn);
  localChain = run.catch(() => undefined);
  return run;
}

export function createProductionService(deps: ProductionDeps) {
  const { config, store } = deps;
  const now = deps.now ?? (() => new Date());
  const aad = (realmId: string) => `quickbooks-production:${realmId}`;
  const requireEnabled = () => { if (!config.enabled) throw new QuickBooksProductionError("disabled", "The QuickBooks production connection is disabled"); };
  const basic = () => `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`;
  /** Every outbound request passes here: Intuit OAuth endpoints or the two allowlisted reads. */
  const send = (url: string, init: RequestInit, realmId?: string) => {
    const oauth = init.method === "POST" && (url === QB_TOKEN_URL || url === QB_REVOKE_URL);
    if (!oauth && !(realmId && isAllowedProductionRead(init.method ?? "GET", url, realmId))) {
      throw new QuickBooksProductionError("request_not_allowed", "That QuickBooks request is not permitted");
    }
    return deps.fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  };

  async function exchange(body: URLSearchParams) {
    let res: Response;
    try {
      res = await send(QB_TOKEN_URL, { method: "POST", body, headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" } });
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
      };
    },
    async startAuthorization(staffId: string) {
      requireEnabled();
      const state = randomBytes(32).toString("base64url");
      const binding = randomBytes(32).toString("base64url");
      await store.putState({ stateHash: sha256(state), bindingHash: sha256(binding), staffId, expiresAt: new Date(now().getTime() + PROD_STATE_TTL_MS).toISOString() } satisfies PendingState);
      const url = new URL(QB_AUTHORIZE_URL);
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
    /** Revocation is best effort; the local production connection is always removed. Never touches the sandbox. */
    async disconnect() {
      return serialize(() => store.withConnectionLock(async (current, tx) => {
        if (!current) return { removed: false, revoked: false };
        let revoked = false;
        if (config.enabled) {
          try {
            const { refreshToken } = tokensOf(current);
            const res = await send(QB_REVOKE_URL, { method: "POST", headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ token: refreshToken }) });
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
