/**
 * Development-only QuickBooks Online SANDBOX connection.
 *
 * Hard boundaries (fundraiser-check project, prepared 2026-12-04):
 *  - never active in a published deployment (REPLIT_DEPLOYMENT=1);
 *  - disabled unless QUICKBOOKS_SANDBOX_DEV_ENABLED=true AND app credentials exist;
 *  - only the sandbox accounting host is ever called; there is no production base URL here;
 *  - accounting calls go through a fixed allowlist: CompanyInfo, read-only queries, and
 *    (for the Finance → Chipply Checks sandbox workflow only) vendor creation and
 *    Print Later check creation. No updates, deletes, voids, bill payments or sends —
 *    existing sandbox records can never be modified;
 *  - no scheduled jobs: tokens renew only on demand, serialized;
 *  - tokens and provider responses are never logged or returned to the browser.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod/v4";

export const QB_AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
export const QB_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
export const QB_REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
export const QB_SANDBOX_API_BASE = "https://sandbox-quickbooks.api.intuit.com";
export const QB_SCOPE = "com.intuit.quickbooks.accounting";
export const QB_ROUTE_BASE = "/api/auth/quickbooks-sandbox";
export const QB_CALLBACK_PATH = `${QB_ROUTE_BASE}/callback`;
export const QB_BINDING_COOKIE = "hub_qb_sandbox_bind";
export const STATE_TTL_MS = 10 * 60_000;
/** Renew this long before the access token's stated expiry. */
export const ACCESS_RENEW_MARGIN_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;

export type Env = Record<string, string | undefined>;
export interface SandboxConfig {
  enabled: boolean;
  disabledReasons: string[];
  clientId: string;
  clientSecret: string;
  redirectUri: string | null;
  encryptionSecret: string | null;
}

/** Reasons are configuration NAMES only — never values. */
export function readSandboxConfig(env: Env = process.env): SandboxConfig {
  const reasons: string[] = [];
  if (env.REPLIT_DEPLOYMENT === "1") reasons.push("Not available in a published deployment");
  if (env.QUICKBOOKS_SANDBOX_DEV_ENABLED !== "true") reasons.push("QUICKBOOKS_SANDBOX_DEV_ENABLED is not true");
  if (!env.QUICKBOOKS_SANDBOX_CLIENT_ID) reasons.push("QUICKBOOKS_SANDBOX_CLIENT_ID is not set");
  if (!env.QUICKBOOKS_SANDBOX_CLIENT_SECRET) reasons.push("QUICKBOOKS_SANDBOX_CLIENT_SECRET is not set");
  const encryptionSecret = env.QUICKBOOKS_TOKEN_ENCRYPTION_KEY || env.SESSION_SECRET || null;
  if (!encryptionSecret) reasons.push("No token encryption key (QUICKBOOKS_TOKEN_ENCRYPTION_KEY or SESSION_SECRET)");
  const explicit = env.QUICKBOOKS_SANDBOX_REDIRECT_URI;
  const devDomain = env.REPLIT_DEV_DOMAIN;
  const redirectUri = explicit || (devDomain ? `https://${devDomain}${QB_CALLBACK_PATH}` : null);
  if (!redirectUri) reasons.push("No redirect URI (QUICKBOOKS_SANDBOX_REDIRECT_URI or REPLIT_DEV_DOMAIN)");
  else if (!/^https:\/\/[^/?#]+\/api\/auth\/quickbooks-sandbox\/callback$/.test(redirectUri)) {
    reasons.push("Redirect URI must be an https URL ending in /api/auth/quickbooks-sandbox/callback");
  }
  return {
    enabled: reasons.length === 0, disabledReasons: reasons,
    clientId: env.QUICKBOOKS_SANDBOX_CLIENT_ID ?? "", clientSecret: env.QUICKBOOKS_SANDBOX_CLIENT_SECRET ?? "",
    redirectUri, encryptionSecret,
  };
}

// ---------- token sealing ----------
/** `context` separates key derivation per connection kind; the sandbox keeps its original context. */
function sealKey(secret: string, context: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, context, "token-seal:v1", 32));
}
/** AES-256-GCM; `aad` binds the ciphertext to its realm so a sealed blob cannot be swapped between connections. */
export function sealSecret(secret: string, plaintext: string, aad: string, context = "hub-quickbooks-sandbox"): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey(secret, context), iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), data].map(p => typeof p === "string" ? p : p.toString("base64url")).join(".");
}
export function openSecret(secret: string, sealed: string, aad: string, context = "hub-quickbooks-sandbox"): string {
  const [version, iv, tag, data] = sealed.split(".");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Unsupported sealed token format");
  const decipher = createDecipheriv("aes-256-gcm", sealKey(secret, context), Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}
export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------- persisted shapes ----------
export interface PendingState { stateHash: string; bindingHash: string; staffId: string; expiresAt: string }
export interface StoredConnection {
  environment: "sandbox";
  realmId: string;
  sealedTokens: string; // sealed JSON { accessToken, refreshToken }
  accessExpiresAt: string;
  refreshExpiresAt: string | null;
  connectedAt: string;
  connectedBy: string;
  renewedAt: string | null;
  /** Set when Intuit rejects the refresh token; only a new authorization clears it. */
  reauthorizationRequired: boolean;
}

/** Persistence boundary. The PostgreSQL store serializes `withConnectionLock` across processes. */
export interface SandboxStore {
  putState(state: PendingState): Promise<void>;
  /** Single use: returns and deletes the pending state atomically. */
  takeState(): Promise<PendingState | null>;
  read(): Promise<StoredConnection | null>;
  /** Runs `fn` holding an exclusive lock on the connection; `save`/`remove` write inside that lock. */
  withConnectionLock<T>(fn: (current: StoredConnection | null, tx: {
    save(next: StoredConnection): Promise<void>; remove(): Promise<void>;
  }) => Promise<T>): Promise<T>;
}

const TokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  x_refresh_token_expires_in: z.number().positive().optional(),
  token_type: z.string().optional(),
});
const CompanyInfoResponse = z.object({
  CompanyInfo: z.object({ CompanyName: z.string() }),
});

export class QuickBooksSandboxError extends Error {
  constructor(public code: "disabled" | "state_invalid" | "denied" | "exchange_failed" | "not_connected" |
    "reauthorization_required" | "renewal_failed" | "read_failed" | "request_not_allowed" | "write_uncertain", message: string) { super(message); }
}

export interface SandboxDeps {
  config: SandboxConfig;
  store: SandboxStore;
  fetch: typeof fetch;
  now?: () => Date;
}

/** Process-local queue in front of the store lock, so one server never stacks renewals on itself. */
let localChain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = localChain.then(fn, fn);
  localChain = run.catch(() => undefined);
  return run;
}

async function timedFetch(f: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  return f(url, { ...init, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
}
function basicAuth(config: SandboxConfig) {
  return `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`;
}
function requireEnabled(config: SandboxConfig) {
  if (!config.enabled) throw new QuickBooksSandboxError("disabled", "QuickBooks sandbox connection is disabled");
}
function maskRealm(realmId: string) { return realmId.length <= 4 ? "••••" : `••••${realmId.slice(-4)}`; }

export function createSandboxService(deps: SandboxDeps) {
  const { config, store } = deps;
  const now = deps.now ?? (() => new Date());
  const aad = (realmId: string) => `quickbooks-sandbox:development:${realmId}`;

  async function exchange(body: URLSearchParams) {
    let res: Response;
    try {
      res = await timedFetch(deps.fetch, QB_TOKEN_URL, { method: "POST", body, headers: {
        Authorization: basicAuth(config), Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      } });
    } catch { return { ok: false as const, invalidGrant: false }; }
    // Provider bodies are inspected only for the error code; never logged or echoed.
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { error?: string } | null;
      return { ok: false as const, invalidGrant: res.status === 400 && err?.error === "invalid_grant" };
    }
    const parsed = TokenResponse.safeParse(await res.json().catch(() => null));
    return parsed.success ? { ok: true as const, tokens: parsed.data } : { ok: false as const, invalidGrant: false };
  }

  function buildConnection(realmId: string, t: z.infer<typeof TokenResponse>, base: Partial<StoredConnection>): StoredConnection {
    const at = now();
    return {
      environment: "sandbox", realmId,
      sealedTokens: sealSecret(config.encryptionSecret!, JSON.stringify({ accessToken: t.access_token, refreshToken: t.refresh_token }), aad(realmId)),
      accessExpiresAt: new Date(at.getTime() + t.expires_in * 1000).toISOString(),
      refreshExpiresAt: t.x_refresh_token_expires_in ? new Date(at.getTime() + t.x_refresh_token_expires_in * 1000).toISOString() : null,
      connectedAt: base.connectedAt ?? at.toISOString(), connectedBy: base.connectedBy ?? "unknown",
      renewedAt: base.renewedAt ?? null, reauthorizationRequired: false,
    };
  }
  function tokensOf(c: StoredConnection): { accessToken: string; refreshToken: string } {
    return JSON.parse(openSecret(config.encryptionSecret!, c.sealedTokens, aad(c.realmId)));
  }

  /** Serialized: concurrent callers wait, then reuse the token the first renewal stored. */
  async function accessToken(force = false): Promise<{ token: string; realmId: string }> {
    const outcome = await serialize(() => store.withConnectionLock(async (current, tx): Promise<
      { token: string; realmId: string } | { failure: QuickBooksSandboxError }> => {
      if (!current) throw new QuickBooksSandboxError("not_connected", "QuickBooks sandbox is not connected");
      if (current.reauthorizationRequired) throw new QuickBooksSandboxError("reauthorization_required", "Reconnect the QuickBooks sandbox");
      const tokens = tokensOf(current);
      const fresh = new Date(current.accessExpiresAt).getTime() - now().getTime() > ACCESS_RENEW_MARGIN_MS;
      if (fresh && !force) return { token: tokens.accessToken, realmId: current.realmId };
      const result = await exchange(new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refreshToken }));
      if (!result.ok) {
        if (result.invalidGrant) {
          // Returned, not thrown, so the flag commits instead of rolling back.
          await tx.save({ ...current, reauthorizationRequired: true });
          return { failure: new QuickBooksSandboxError("reauthorization_required", "QuickBooks rejected the saved authorization; reconnect the sandbox") };
        }
        // Transient failure: stored tokens are untouched (Intuit keeps the old refresh token valid).
        throw new QuickBooksSandboxError("renewal_failed", "QuickBooks token renewal failed; try again later");
      }
      // Intuit may rotate the refresh token: the new pair replaces the old one inside the same lock.
      const next = buildConnection(current.realmId, result.tokens, { ...current, renewedAt: now().toISOString() });
      await tx.save(next);
      return { token: result.tokens.access_token, realmId: current.realmId };
    }));
    if ("failure" in outcome) throw outcome.failure;
    return outcome;
  }

  return {
    async status() {
      const c = await store.read();
      return {
        enabled: config.enabled,
        disabledReasons: config.disabledReasons,
        environment: "sandbox" as const,
        hubEnvironment: "development" as const,
        redirectUri: config.redirectUri,
        connected: !!c,
        reauthorizationRequired: c?.reauthorizationRequired ?? false,
        realm: c ? maskRealm(c.realmId) : null,
        connectedAt: c?.connectedAt ?? null,
        connectedBy: c?.connectedBy ?? null,
        renewedAt: c?.renewedAt ?? null,
        accessExpiresAt: c?.accessExpiresAt ?? null,
        refreshExpiresAt: c?.refreshExpiresAt ?? null,
      };
    },

    /** Returns the Intuit URL plus an opaque browser-binding value for an HttpOnly cookie. */
    async startAuthorization(staffId: string) {
      requireEnabled(config);
      const state = randomBytes(32).toString("base64url");
      const binding = randomBytes(32).toString("base64url");
      await store.putState({ stateHash: sha256(state), bindingHash: sha256(binding), staffId,
        expiresAt: new Date(now().getTime() + STATE_TTL_MS).toISOString() });
      const url = new URL(QB_AUTHORIZE_URL);
      url.search = new URLSearchParams({ client_id: config.clientId, response_type: "code", scope: QB_SCOPE,
        redirect_uri: config.redirectUri!, state }).toString();
      return { authorizeUrl: url.toString(), binding };
    },

    async completeAuthorization(input: { state?: string; code?: string; realmId?: string; error?: string;
      staffId: string; binding?: string }) {
      requireEnabled(config);
      // Consumed before any other check, so a state value can never be replayed.
      const pending = await store.takeState();
      if (!pending || !input.state || !input.binding ||
        new Date(pending.expiresAt).getTime() <= now().getTime() ||
        !safeEqual(pending.stateHash, sha256(input.state)) ||
        !safeEqual(pending.bindingHash, sha256(input.binding)) ||
        pending.staffId !== input.staffId) {
        throw new QuickBooksSandboxError("state_invalid", "The QuickBooks authorization request was not recognized or has expired");
      }
      if (input.error) throw new QuickBooksSandboxError("denied", "QuickBooks authorization was not granted");
      if (!input.code || !input.realmId || !/^\d{1,20}$/.test(input.realmId)) {
        throw new QuickBooksSandboxError("exchange_failed", "QuickBooks returned an incomplete authorization");
      }
      const result = await exchange(new URLSearchParams({ grant_type: "authorization_code", code: input.code,
        redirect_uri: config.redirectUri! }));
      if (!result.ok) throw new QuickBooksSandboxError("exchange_failed", "QuickBooks authorization could not be completed");
      const realmId = input.realmId;
      await serialize(() => store.withConnectionLock(async (_current, tx) => {
        await tx.save(buildConnection(realmId, result.tokens, { connectedBy: input.staffId }));
      }));
      return { realm: maskRealm(realmId) };
    },

    /** The ONLY accounting read: the sandbox company's name. */
    async verifyCompany() {
      requireEnabled(config);
      const read = async (force: boolean) => {
        const { token, realmId } = await accessToken(force);
        const url = `${QB_SANDBOX_API_BASE}/v3/company/${encodeURIComponent(realmId)}/companyinfo/${encodeURIComponent(realmId)}?minorversion=75`;
        try {
          return await timedFetch(deps.fetch, url, { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
        } catch { throw new QuickBooksSandboxError("read_failed", "Could not reach the QuickBooks sandbox"); }
      };
      let res = await read(false);
      if (res.status === 401) res = await read(true); // token revoked/expired early: renew once
      if (!res.ok) throw new QuickBooksSandboxError("read_failed", `QuickBooks sandbox returned ${res.status}`);
      const parsed = CompanyInfoResponse.safeParse(await res.json().catch(() => null));
      if (!parsed.success) throw new QuickBooksSandboxError("read_failed", "Unexpected QuickBooks sandbox response");
      return { companyName: parsed.data.CompanyInfo.CompanyName, environment: "sandbox" as const,
        hubEnvironment: "development" as const, checkedAt: now().toISOString() };
    },

    /**
     * Allowlisted accounting call against the SANDBOX host only. Creates are
     * POSTs with a requestid (Intuit's idempotency key) and must not carry
     * Id/SyncToken, so they can never update an existing record.
     * A create whose outcome is unknown throws `write_uncertain`; callers must
     * reconcile by reading, never by retrying blindly.
     */
    async accountingRequest(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
      requireEnabled(config);
      if (!isAllowedAccountingRequest(method, path, body)) {
        throw new QuickBooksSandboxError("request_not_allowed", "That QuickBooks request is not permitted");
      }
      const send = async (force: boolean) => {
        const { token, realmId } = await accessToken(force);
        const sep = path.includes("?") ? "&" : "?";
        const url = `${QB_SANDBOX_API_BASE}/v3/company/${encodeURIComponent(realmId)}${path}${sep}minorversion=75`;
        return timedFetch(deps.fetch, url, { method, headers: {
          Authorization: `Bearer ${token}`, Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      };
      let res: Response;
      try {
        res = await send(false);
        // 401 means the request was not processed, so one renewal + resend is safe.
        if (res.status === 401) res = await send(true);
      } catch (error) {
        if (error instanceof QuickBooksSandboxError) throw error;
        if (method === "POST") throw new QuickBooksSandboxError("write_uncertain", "The QuickBooks sandbox did not confirm the result");
        throw new QuickBooksSandboxError("read_failed", "Could not reach the QuickBooks sandbox");
      }
      if (method === "POST" && res.status >= 500) {
        throw new QuickBooksSandboxError("write_uncertain", "The QuickBooks sandbox did not confirm the result");
      }
      const parsed = await res.json().catch(() => null);
      if (method === "POST" && res.ok && parsed === null) {
        throw new QuickBooksSandboxError("write_uncertain", "The QuickBooks sandbox did not confirm the result");
      }
      return { status: res.status, body: parsed };
    },

    /** Revocation is best effort; the local connection is always removed. */
    async disconnect() {
      return serialize(() => store.withConnectionLock(async (current, tx) => {
        if (!current) return { removed: false, revoked: false };
        let revoked = false;
        if (config.enabled) {
          try {
            const { refreshToken } = tokensOf(current);
            const res = await timedFetch(deps.fetch, QB_REVOKE_URL, { method: "POST", headers: {
              Authorization: basicAuth(config), Accept: "application/json", "Content-Type": "application/json",
            }, body: JSON.stringify({ token: refreshToken }) });
            revoked = res.ok;
          } catch { revoked = false; }
        }
        await tx.remove();
        return { removed: true, revoked };
      }));
    },
  };
}
export type SandboxService = ReturnType<typeof createSandboxService>;

const READ_ENTITIES = "(?:Vendor|Account|Bill|Purchase|BillPayment)";
/** The complete list of accounting calls this Hub may make. */
export function isAllowedAccountingRequest(method: string, path: string, body?: unknown): boolean {
  if (method === "GET") {
    if (body !== undefined) return false;
    if (/^\/(?:vendor|purchase)\/\d{1,20}$/.test(path)) return true;
    const m = /^\/query\?query=([^&]+)$/.exec(path);
    if (!m) return false;
    let q: string;
    try { q = decodeURIComponent(m[1]); } catch { return false; }
    return new RegExp(`^select \\* from ${READ_ENTITIES}\\b`, "i").test(q) && !/;/.test(q);
  }
  if (method === "POST") {
    if (!/^\/(?:vendor|purchase)\?requestid=[A-Za-z0-9_-]{8,50}$/.test(path)) return false;
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    const b = body as Record<string, unknown>;
    if ("Id" in b || "SyncToken" in b || "sparse" in b) return false; // never an update
    if (path.startsWith("/purchase")) {
      // Print Later checks only — never another payment type, never marked printed or sent.
      return b.PaymentType === "Check" && b.PrintStatus === "NeedToPrint";
    }
    return true;
  }
  return false;
}
