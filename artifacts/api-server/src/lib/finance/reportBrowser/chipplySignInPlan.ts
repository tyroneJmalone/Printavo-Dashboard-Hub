import { assertSafeSessionBody, FREE_PLAN, SAFE_BROWSER_SETTINGS, type SessionBody } from "./browserbase";

/**
 * PREPARED, NOT STARTED: consented Chipply sign-in through Browserbase.
 *
 * Nothing here creates a context, a session or a live-view link, and no route
 * can start it. It describes exactly what a future, separately approved start
 * would do, so the configuration can be reviewed and tested ahead of time.
 *
 *  - a dedicated Browserbase context created for this sign-in only, not
 *    persisted, and deleted when the session ends (no saved-login migration);
 *  - recording, session logs, captcha solving, stealth and proxies off;
 *  - navigation limited to Chipply domains Tyler confirms;
 *  - the interactive live-view (takeover) link is generated with a short
 *    expiry and returned only to the signed-in Hub admin who started it —
 *    never logged, stored, emailed or shown in chat;
 *  - the Hub never asks for, receives or stores a Chipply password; Tyler
 *    types credentials directly into the Chipply page inside the live view;
 *  - automation stops at any login, 2FA, captcha or access challenge and
 *    waits for the person; it never attempts to solve one;
 *  - the session ends at the free-plan maximum (15 minutes) or when the admin
 *    clicks Disconnect, whichever comes first.
 */
export const CHIPPLY_SIGNIN_STATE = "prepared_not_started" as const;
export const TAKEOVER_LINK_TTL_SECONDS = 600;

export function chipplyAllowedDomains(env: Record<string, string | undefined>): { domains: string[]; confirmed: boolean } {
  const raw = env.CHIPPLY_BROWSER_ALLOWED_DOMAINS?.trim();
  if (!raw) return { domains: [], confirmed: false };
  const domains = raw.split(",").map(d => d.trim().toLowerCase()).filter(d => /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d));
  return { domains, confirmed: domains.length > 0 && domains.every(d => /(^|\.)chipply\.com$/.test(d)) };
}

/** The exact session body a future start would send (with the new context id). */
export function chipplySignInSessionBody(contextId: string, allowedDomains: string[]): SessionBody {
  const body: SessionBody = {
    browserSettings: { ...SAFE_BROWSER_SETTINGS, context: { id: contextId, persist: false }, allowedDomains },
    keepAlive: false, proxies: false, timeout: FREE_PLAN.maxSessionSeconds,
    userMetadata: { purpose: "hub_dev_chipply_consented_signin" },
  };
  assertSafeSessionBody(body);
  return body;
}

export function chipplySignInPlan(env: Record<string, string | undefined>) {
  const allow = chipplyAllowedDomains(env);
  return {
    state: CHIPPLY_SIGNIN_STATE,
    startable: false as const,
    chipplyOpened: false as const,
    allowedDomains: allow.domains,
    domainsConfirmed: allow.confirmed,
    sessionMinutes: FREE_PLAN.maxSessionSeconds / 60,
    takeoverLinkMinutes: TAKEOVER_LINK_TTL_SECONDS / 60,
    safeguards: [
      "Dedicated browser context for this sign-in only; not saved; deleted at disconnect",
      "Recording, session logs, captcha solving, stealth and proxies off",
      "Interactive takeover link only for the signed-in Hub admin; expires in 10 minutes; never logged or sent in chat",
      "No password collection — credentials are typed into Chipply's own page",
      "Stops and waits at any login, 2FA, captcha or access challenge",
      "Ends after 15 minutes or on Disconnect",
    ],
    needs: [
      "Tyler's explicit consent to sign in to Chipply through Browserbase",
      "Tyler to confirm the Chipply sign-in domains (CHIPPLY_BROWSER_ALLOWED_DOMAINS)",
      "A separate approval to build and turn on the start/disconnect controls",
    ],
  };
}
