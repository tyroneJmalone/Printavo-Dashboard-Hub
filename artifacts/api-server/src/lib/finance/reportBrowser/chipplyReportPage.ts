import { scrub } from "./browserbase";
import type { Stop } from "./chipplyReportCheck";
import { PILOT_ALLOWED_DOMAINS, type PageSnapshot } from "./chipplyReportProvider";

/**
 * Pure page logic for the LIVE saved-session Chipply report test: how the
 * headless read session moves through Chipply's normal UI and what it reads.
 * No network and no browser here — the live provider feeds it page reads.
 *
 * Navigation rules (fail closed):
 *  - only links the site itself put on the page are followed — the Hub never
 *    builds a report address and never invents the site's `v` parameter;
 *  - a link is followed only if it is on manage.chipply.com over https AND
 *    carries the exact consented Sales ID as its `eventid`; a name-only match
 *    is never followed;
 *  - links whose path looks like an action (edit, delete, save, finalize…) are
 *    never followed; the read session never types, clicks buttons or submits;
 *  - more than one plausible destination is ambiguous → stop.
 *
 * Page text is data. Nothing read from a page is executed or obeyed.
 */

/** What the read-only page script returns for one page. Held in memory only. */
export interface PageRead {
  url: string;
  title: string;
  lines: string[];
  headings: string[];
  links: Array<{ href: string; text: string }>;
  passwordFields: number;
  challenge: boolean;
}

export const REPORT_PATH = "/ng/fundraising.html";
const ACTION_PATH = /(edit|delete|remove|save|update|finali[sz]e|close|cancel|approve|setting|refund|payout|submit|logout|log-?off|signout|archive|duplicate|copy|create|new|import|export|upload|email|send)/i;
const ACTION_TEXT = /^(edit|delete|remove|save|update|finali[sz]e|close|cancel|approve|submit|sign out|log out|logout|archive|duplicate|copy|create|send|email|export)\b/i;
const CHALLENGE_TEXT = /(verify you are (a )?human|are you a robot|captcha|two[- ]factor|verification code|security code|one[- ]time (pass)?code|authenticator app|unusual activity)/i;
const LOGIN_PATH = /(login|log-in|signin|sign-in|account\/log|auth)/i;

const clean = (s: string, max = 160) => scrub(s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()).slice(0, max);
const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

function parse(u: string): URL | null { try { return new URL(u); } catch { return null; } }
export function onAllowedHost(u: string): boolean {
  const x = parse(u);
  return !!x && x.protocol === "https:" && (PILOT_ALLOWED_DOMAINS as readonly string[]).includes(x.hostname.toLowerCase());
}
/** The site's own `eventid` query value, case-insensitively. */
export function eventIdOf(u: string): string | null {
  const x = parse(u); if (!x) return null;
  for (const [k, v] of x.searchParams) if (k.toLowerCase() === "eventid") return v.trim();
  return null;
}
/**
 * Safe-to-store description of an address: host + path + query NAMES. Only an
 * eventid equal to the consented Sales ID is kept; every other value (including
 * the site's `v`) is replaced, so nothing token-like is ever stored or shown.
 */
export function describeUrl(u: string, salesId: string): string {
  const x = parse(u); if (!x) return "[unreadable address]";
  if (!onAllowedHost(u)) return `${x.protocol}//${x.hostname} (outside the allowlist)`;
  const q = [...x.searchParams.keys()].map(k => `${k}=${k.toLowerCase() === "eventid" && x.searchParams.get(k) === salesId ? salesId : "…"}`);
  return `${x.hostname}${x.pathname}${q.length ? `?${q.join("&")}` : ""}${x.hash ? " #…" : ""}`.slice(0, 200);
}

export function classify(p: PageRead): "login" | "challenge" | "page" {
  if (p.challenge || p.lines.slice(0, 80).some(l => CHALLENGE_TEXT.test(l))) return "challenge";
  const x = parse(p.url);
  if (p.passwordFields > 0 || (x && LOGIN_PATH.test(x.pathname))) return "login";
  return "page";
}

export type Hop =
  | { kind: "report"; href: string; why: string }
  | { kind: "hop"; href: string; why: string }
  | { kind: "stop"; stop: Stop };

/** Picks the next site-provided link to follow, or stops. */
export function planHop(p: PageRead, salesId: string, visited: string[]): Hop & { offSiteIgnored: number } {
  let offSiteIgnored = 0;
  const own: Array<{ href: string; text: string; path: string }> = [];
  for (const l of p.links) {
    if (!onAllowedHost(l.href)) { offSiteIgnored++; continue; }
    const x = parse(l.href)!;
    if (eventIdOf(l.href) !== salesId) continue;
    if (ACTION_PATH.test(x.pathname) || ACTION_TEXT.test(l.text.trim())) continue;
    own.push({ href: l.href, text: l.text, path: x.pathname.toLowerCase() });
  }
  const done = (h: Hop) => ({ ...h, offSiteIgnored });
  const distinct = (xs: typeof own) => [...new Map(xs.map(x => [x.href, x])).values()];

  const reports = distinct(own.filter(l => l.path === REPORT_PATH));
  if (reports.length === 1) return done({ kind: "report", href: reports[0].href, why: "site link to the Fundraising page for this exact Sales ID" });
  if (reports.length > 1) return done({ kind: "stop", stop: { code: "ambiguous", message: `The page offered ${reports.length} different Fundraising links for this Sales ID. Stopped without choosing.` } });

  const fresh = own.filter(l => !visited.includes(l.href));
  for (const [re, label] of [[/fundrais/i, "Fundraising"], [/\breports?\b/i, "Reports"], [/./, "store"]] as const) {
    const group = distinct(fresh.filter(l => re.test(l.text)));
    if (group.length === 1) return done({ kind: "hop", href: group[0].href, why: `site ${label} link carrying this exact Sales ID` });
    if (group.length > 1) {
      const paths = new Set(group.map(g => g.path));
      if (paths.size === 1 && label !== "store") return done({ kind: "hop", href: group[0].href, why: `site ${label} link carrying this exact Sales ID` });
      return done({ kind: "stop", stop: { code: "ambiguous", message: `The page offered ${group.length} different ${label} links for this Sales ID. Stopped without choosing.` } });
    }
  }
  return done({ kind: "stop", stop: { code: "path_not_verified", message: "No site link carrying this exact Sales ID was found on the page, so the normal path to its Fundraising page could not be followed. Stopped (no address was guessed)." } });
}

/** Links that mention the store name but do not carry the Sales ID — never followed. */
export function countNameOnlyLinks(p: PageRead, storeName: string, salesId: string): number {
  const n = norm(storeName);
  return n.length < 3 ? 0 : p.links.filter(l => norm(l.text).includes(n) && eventIdOf(l.href) !== salesId).length;
}

const SALES_ID_LABEL = /(sales\s*id|sale\s*id|event\s*id|store\s*id|sales\s*#|event\s*#)\s*[:#]?\s*(\d{5,7})\b/gi;
const MONEY = /\$\s?(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})\b/;

export interface ParsedReport {
  salesIds: string[];
  storeName: string | null;
  status: "finalized" | "draft" | null;
  finalizedAt: string | null;
  fundraisingTotal: string | null;
  payeeNotes: string | null;
  accountMarkerSeen: boolean | null;
}

/** Reads the labeled facts from a Fundraising page (and optional Account Summary page). */
export function parseReport(report: PageRead, summary: PageRead | null, expect: { storeName: string; accountMarker: string | null }): ParsedReport {
  const lines = report.lines;
  const salesIds = new Set<string>();
  for (const l of lines) for (const m of l.matchAll(SALES_ID_LABEL)) salesIds.add(m[2]);

  const want = norm(expect.storeName);
  const named = [...report.headings, ...lines.slice(0, 60)].find(l => norm(l) === want || norm(l).replace(/\s*-\s*fundraising.*$/, "") === want);
  const storeName = named ? expect.storeName : (report.headings.find(h => !/fundrais|report/i.test(h)) ?? null);

  let status: ParsedReport["status"] = null; let finalizedAt: string | null = null;
  for (const l of lines) {
    if (/\b(not|un)\s*-?\s*finali[sz]ed\b|\bdraft\b|\bpending\b/i.test(l) && /finali|status|draft|pending/i.test(l)) { status = "draft"; break; }
    if (/\bfinali[sz]ed\b/i.test(l)) { status = "finalized"; finalizedAt = l.match(/\b(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})\b/)?.[1] ?? null; }
  }

  const totals = new Set<string>();
  for (const l of lines) {
    if (!/fundrais/i.test(l)) continue;
    const m = l.match(MONEY); if (m) totals.add(`${m[1].replace(/,/g, "")}.${m[2]}`);
  }
  const fundraisingTotal = totals.size === 1 ? [...totals][0] : null;

  const notesFrom = (p: PageRead | null) => {
    if (!p) return null;
    const i = p.lines.findIndex(l => /profit\s*check/i.test(l));
    if (i < 0) return null;
    return p.lines.slice(i, i + 3).join(" ").replace(/[\u0000-\u001f]/g, " ").slice(0, 500);
  };
  const payeeNotes = notesFrom(report) ?? notesFrom(summary);

  const marker = expect.accountMarker ? norm(expect.accountMarker) : null;
  const accountMarkerSeen = marker ? [...report.headings, ...report.lines.slice(0, 40)].some(l => norm(l).includes(marker)) : null;

  return { salesIds: [...salesIds], storeName, status, finalizedAt, fundraisingTotal, payeeNotes, accountMarkerSeen };
}

export function toSnapshot(chain: string[], report: PageRead, parsed: ParsedReport): PageSnapshot {
  const onReportPath = parse(report.url)?.pathname.toLowerCase() === REPORT_PATH;
  const titled = [report.title, ...report.headings].some(h => /\bfundrais/i.test(h));
  return {
    finalUrl: report.url, redirectChain: chain,
    kind: classify(report) === "login" ? "login" : classify(report) === "challenge" ? "challenge" : onReportPath && titled ? "fundraising_report" : "other",
    salesIds: parsed.salesIds, storeName: parsed.storeName,
    reportTitle: onReportPath && titled ? "Fundraising Report" : null,
    status: parsed.status, finalizedAt: parsed.finalizedAt, fundraisingTotal: parsed.fundraisingTotal, payeeNotes: parsed.payeeNotes,
    urlEventId: eventIdOf(report.url), accountMarkerSeen: parsed.accountMarkerSeen,
  };
}

/** Sanitized, bounded record of what the read session saw — for the admin to review. */
export interface Inspection {
  reachedReport: boolean;
  steps: Array<{ page: string; note: string }>;
  pageTitle: string | null;
  headings: string[];
  topLines: string[];
  salesIdLines: string[];
  fundraisingLines: string[];
  notesLines: string[];
  nameOnlyLinksIgnored: number;
  offSiteLinksIgnored: number;
  parsed: { salesIds: string[]; storeName: string | null; status: string | null; finalizedAt: string | null; fundraisingTotal: string | null; notesFound: boolean } | null;
  stop: Stop | null;
}

export function buildInspection(input: {
  salesId: string; steps: Inspection["steps"]; last: PageRead | null; reached: boolean; parsed: ParsedReport | null;
  stop: Stop | null; nameOnly: number; offSite: number;
}): Inspection {
  const p = input.last;
  const pick = (re: RegExp, n = 8) => (p?.lines ?? []).filter(l => re.test(l)).slice(0, n).map(l => clean(l));
  return {
    reachedReport: input.reached,
    steps: input.steps.slice(0, 8),
    pageTitle: p ? clean(p.title, 120) : null,
    headings: (p?.headings ?? []).slice(0, 12).map(h => clean(h, 120)),
    topLines: (p?.lines ?? []).slice(0, 25).map(l => clean(l)),
    salesIdLines: (p?.lines ?? []).filter(l => l.includes(input.salesId)).slice(0, 6).map(l => clean(l)),
    fundraisingLines: pick(/fundrais|finali|total|status/i),
    notesLines: pick(/profit\s*check|account summary|payable|note/i, 6),
    nameOnlyLinksIgnored: input.nameOnly,
    offSiteLinksIgnored: input.offSite,
    parsed: input.parsed ? {
      salesIds: input.parsed.salesIds, storeName: input.parsed.storeName ? clean(input.parsed.storeName, 120) : null,
      status: input.parsed.status, finalizedAt: input.parsed.finalizedAt, fundraisingTotal: input.parsed.fundraisingTotal,
      notesFound: !!input.parsed.payeeNotes,
    } : null,
    stop: input.stop,
  };
}

/**
 * Read-only page script. It returns visible text, headings, link targets, a
 * COUNT of password fields and a challenge flag. It never reads field values,
 * cookies or browser storage, and never clicks, types or submits.
 */
export const READ_PAGE_SCRIPT = `(() => {
  const t = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const body = document.body ? document.body.innerText : "";
  const lines = body.split(/\\n+/).map(t).filter(Boolean).slice(0, 400).map((s) => s.slice(0, 200));
  const headings = Array.from(document.querySelectorAll("h1,h2,h3,h4")).map((e) => t(e.textContent)).filter(Boolean).slice(0, 30).map((s) => s.slice(0, 150));
  const links = Array.from(document.querySelectorAll("a[href]")).slice(0, 800).map((a) => ({ href: String(a.href), text: t(a.textContent).slice(0, 120) }));
  const passwordFields = document.querySelectorAll("input[type=password]").length;
  const challenge = !!document.querySelector("iframe[src*=captcha],iframe[src*=hcaptcha],iframe[src*='challenges.cloudflare'],.g-recaptcha,#challenge-form,[data-sitekey]");
  return { url: String(location.href), title: t(document.title).slice(0, 150), lines, headings, links, passwordFields, challenge };
})()`;
export const READY_SCRIPT = `(() => document.readyState + "|" + (document.body ? document.body.innerText.length : 0))()`;
