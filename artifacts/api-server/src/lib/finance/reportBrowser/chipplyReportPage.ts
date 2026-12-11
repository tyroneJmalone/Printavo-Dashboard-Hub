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
 *  - store search (Tyler verified the UI 2026-12-04): when the first signed-in
 *    page has NO link carrying the Sales ID, and only with the admin's explicit
 *    search-step permission, the read focuses the ONE visible, empty field
 *    labeled exactly "Find a store or batch", types only the Sales ID digits
 *    (no Enter, no submit, no other text or control), and then follows only a
 *    single result link carrying that exact Sales ID. Anything else stops.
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

/**
 * Chipply's Account Dashboard store search, as Tyler saw it in the live UI
 * (sanitized): a card headed "Find A Store Or Batch" whose field reads
 * "Name or Sale Order Number". The neighbouring "Find An Order" card (field
 * "Order Number or Name") and "Edit Your Account" card must never be used.
 */
export const SEARCH_FIELD_LABEL = "Find a store or batch";
export const SEARCH_CONTROL_LABEL = "Name or Sale Order Number";
export const SEARCH_FOREIGN_HEADINGS = ["Find an order", "Edit your account"] as const;

/** Fixed category vocabulary for sanitized diagnostics (anything else is dropped). */
export const SEARCH_CONTROL_CATEGORIES = [
  "text-input", "search-input", "combobox-input", "other-input", "hidden-input", "select", "textarea", "editable-region", "combobox-widget", "button",
] as const;
export const SEARCH_LABEL_SOURCES = ["placeholder", "aria-placeholder", "aria-label", "label-for", "aria-labelledby", "visible-text"] as const;

/** Sanitized structure only — counts and fixed categories, never markup, text values, addresses or attributes. */
export interface SearchDiagnostics {
  headingsFound: number;
  containerIsolated: boolean;
  foreignHeadingsInContainer: number;
  controlTextSeen: boolean;
  visibleEligible: number;
  labelMatched: number;
  categories: Partial<Record<(typeof SEARCH_CONTROL_CATEGORIES)[number], { visible: number; hidden: number }>>;
  labelSources: Array<(typeof SEARCH_LABEL_SOURCES)[number]>;
  emptyConfirmed: boolean;
  focused: boolean;
}

/** Normalizes whatever the page script returned into the fixed diagnostics shape. */
export function sanitizeSearchDiagnostics(x: unknown): SearchDiagnostics {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  const num = (v: unknown) => Math.max(0, Math.min(99, Math.floor(Number(v) || 0)));
  const cats: SearchDiagnostics["categories"] = {};
  const rc = (o.categories && typeof o.categories === "object" ? o.categories : {}) as Record<string, unknown>;
  for (const k of SEARCH_CONTROL_CATEGORIES) {
    const v = rc[k] as Record<string, unknown> | undefined;
    if (v && typeof v === "object") cats[k] = { visible: num(v.visible), hidden: num(v.hidden) };
  }
  const srcs = Array.isArray(o.labelSources) ? o.labelSources.filter((v): v is (typeof SEARCH_LABEL_SOURCES)[number] => (SEARCH_LABEL_SOURCES as readonly unknown[]).includes(v)) : [];
  return {
    headingsFound: num(o.headingsFound), containerIsolated: o.containerIsolated === true, foreignHeadingsInContainer: num(o.foreignHeadingsInContainer),
    controlTextSeen: o.controlTextSeen === true, visibleEligible: num(o.visibleEligible), labelMatched: num(o.labelMatched),
    categories: cats, labelSources: [...new Set(srcs)], emptyConfirmed: o.emptyConfirmed === true, focused: o.focused === true,
  };
}

/** Plain-language reason the search step could not type, from diagnostics (null = safe to type). */
export function searchBlocker(d: SearchDiagnostics): { code: "ambiguous" | "search_not_verified"; message: string } | null {
  const H = `"${SEARCH_FIELD_LABEL}"`, C = `"${SEARCH_CONTROL_LABEL}"`;
  if (d.headingsFound === 0) return { code: "search_not_verified", message: `The ${H} heading was not found (unknown layout). Stopped without typing.` };
  if (d.headingsFound > 1) return { code: "ambiguous", message: `${d.headingsFound} ${H} headings were found. Stopped without typing.` };
  if (!d.containerIsolated) return { code: "search_not_verified", message: `The ${H} card could not be isolated from the neighbouring cards. Stopped without typing.` };
  if (d.labelMatched > 1) return { code: "ambiguous", message: `${d.labelMatched} ${C} fields were found under ${H}. Stopped without typing.` };
  if (d.labelMatched === 0) return { code: "search_not_verified", message: `No visible, typeable ${C} search field was recognized under ${H} (${d.visibleEligible} visible text field(s) there). It may be a custom dropdown that opens only on click, which the Hub does not do. Stopped without typing.` };
  if (!d.emptyConfirmed) return { code: "search_not_verified", message: `The ${C} field could not be confirmed empty. Stopped without typing.` };
  if (!d.focused) return { code: "search_not_verified", message: `The ${C} field could not be focused. Stopped without typing.` };
  return null;
}

export type SearchResultPlan =
  | { kind: "hop"; href: string; why: string; otherResults: number }
  | { kind: "wait"; otherResults: number }
  | { kind: "stop"; stop: Stop; otherResults: number; idShownAsText?: true };

/**
 * After the Sales ID digits were typed into the search field: only a single
 * site result link carrying exactly this Sales ID may be opened. Results for
 * other stores are counted, never followed or recorded.
 */
export function planSearchResult(p: PageRead, salesId: string): SearchResultPlan {
  const exact = new Map<string, string>();
  let otherResults = 0;
  for (const l of p.links) {
    if (!onAllowedHost(l.href)) continue;
    const id = eventIdOf(l.href);
    if (id === null) continue;
    if (id !== salesId) { otherResults++; continue; }
    const x = parse(l.href)!;
    if (ACTION_PATH.test(x.pathname) || ACTION_TEXT.test(l.text.trim())) continue;
    exact.set(l.href, l.text);
  }
  if (exact.size > 1) return { kind: "stop", otherResults, stop: { code: "ambiguous", message: `The search offered ${exact.size} different results carrying this Sales ID. Stopped without choosing.` } };
  if (exact.size === 1) return { kind: "hop", otherResults, href: [...exact.keys()][0], why: "the single search result carrying this exact Sales ID" };
  const idAsText = new RegExp(`(^|\\D)${salesId}(\\D|$)`);
  if (p.lines.some(l => idAsText.test(l))) {
    return { kind: "stop", otherResults, idShownAsText: true, stop: { code: "search_not_verified", message: "The Sales ID appears in the search results, but not as a link carrying it. The Hub does not click other controls; stopped (unknown layout)." } };
  }
  return { kind: "wait", otherResults };
}

/**
 * Locates the store-search control inside the "Find A Store Or Batch" card only,
 * and focuses it when — and only when — it is unique and safe:
 *  - exactly one visible element whose own text is the heading;
 *  - its card = nearest ancestor (≤6 levels) holding a form control, which must
 *    NOT also hold the "Find An Order" / "Edit Your Account" headings;
 *  - eligible = visible, enabled, writable <input> of type text/search (incl.
 *    role=combobox/searchbox inputs) — never select, textarea, editable regions,
 *    buttons or the neighbouring cards' fields;
 *  - its label must be exactly "Name or Sale Order Number" (placeholder,
 *    aria-placeholder, aria-label, <label for>, aria-labelledby, or the visible
 *    placeholder text of its own small widget wrapper);
 *  - emptiness is proven by a shown placeholder or the widget's visible
 *    placeholder text (field values are never read).
 * Returns sanitized counts/categories only. Never clicks, presses keys or submits.
 */
export const FOCUS_SEARCH_SCRIPT = `(() => {
  const HEAD = ${JSON.stringify(SEARCH_FIELD_LABEL.toLowerCase())};
  const CTRL = ${JSON.stringify(SEARCH_CONTROL_LABEL.toLowerCase())};
  const FOREIGN = ${JSON.stringify(SEARCH_FOREIGN_HEADINGS.map(h => h.toLowerCase()))};
  const n = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();
  const shown = (e) => {
    for (let x = e; x && x.nodeType === 1; x = x.parentElement) {
      const cs = getComputedStyle(x);
      if (cs.display === "none" || cs.visibility === "hidden" || x.hidden) return false;
    }
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const d = { headingsFound: 0, containerIsolated: false, foreignHeadingsInContainer: 0, controlTextSeen: false, visibleEligible: 0, labelMatched: 0, categories: {}, labelSources: [], emptyConfirmed: false, focused: false };
  const leafWith = (root, text) => Array.from(root.querySelectorAll("*")).filter((e) => n(e.textContent) === text && !Array.from(e.children).some((c) => n(c.textContent) === text));
  const heads = leafWith(document.body, HEAD).filter(shown);
  d.headingsFound = heads.length;
  if (heads.length !== 1) return d;
  const SEL = "input,select,textarea,[contenteditable],[role=combobox],[role=searchbox],[role=textbox],button,[role=button]";
  let box = null;
  for (let c = heads[0].parentElement, i = 0; c && c !== document.body && i < 6; c = c.parentElement, i++) {
    if (c.querySelector("input,select,textarea,[contenteditable],[role=combobox],[role=searchbox],[role=textbox]")) { box = c; break; }
  }
  if (!box) return d;
  d.foreignHeadingsInContainer = FOREIGN.reduce((k, f) => k + leafWith(box, f).length, 0);
  d.containerIsolated = d.foreignHeadingsInContainer === 0 && leafWith(box, HEAD).length === 1;
  if (!d.containerIsolated) return d;
  d.controlTextSeen = leafWith(box, CTRL).some(shown);
  const cat = (e) => {
    const tag = e.tagName.toLowerCase(), role = n(e.getAttribute("role")), type = n(e.getAttribute("type") || "text");
    if (tag === "input") {
      if (type === "hidden") return "hidden-input";
      if (role === "combobox" || role === "searchbox") return "combobox-input";
      return type === "text" ? "text-input" : type === "search" ? "search-input" : "other-input";
    }
    if (tag === "select") return "select";
    if (tag === "textarea") return "textarea";
    if (tag === "button" || role === "button") return "button";
    if (role === "combobox") return "combobox-widget";
    return "editable-region";
  };
  const controls = Array.from(box.querySelectorAll(SEL));
  for (const e of controls) {
    const k = cat(e); const v = shown(e) && k !== "hidden-input";
    const slot = d.categories[k] || (d.categories[k] = { visible: 0, hidden: 0 });
    if (v) slot.visible++; else slot.hidden++;
  }
  const eligible = controls.filter((e) => {
    const k = cat(e);
    if (k !== "text-input" && k !== "search-input" && k !== "combobox-input") return false;
    if (e.tagName.toLowerCase() !== "input") return false;
    const t = n(e.getAttribute("type") || "text");
    if (t !== "text" && t !== "search") return false;
    return shown(e) && !e.disabled && !e.readOnly && e.getAttribute("aria-disabled") !== "true" && e.getAttribute("aria-readonly") !== "true";
  });
  d.visibleEligible = eligible.length;
  const wrapperText = (e) => {
    for (let w = e.parentElement, i = 0; w && w !== box && i < 3; w = w.parentElement, i++) {
      if (w.querySelectorAll("input").length !== 1) return false;
      if (leafWith(w, CTRL).some(shown)) return true;
    }
    return false;
  };
  const matched = [];
  for (const e of eligible) {
    const src = [];
    if (n(e.getAttribute("placeholder")) === CTRL) src.push("placeholder");
    if (n(e.getAttribute("aria-placeholder")) === CTRL) src.push("aria-placeholder");
    if (n(e.getAttribute("aria-label")) === CTRL) src.push("aria-label");
    if (e.id && Array.from(box.querySelectorAll("label")).some((l) => l.htmlFor === e.id && n(l.textContent) === CTRL)) src.push("label-for");
    const by = e.getAttribute("aria-labelledby");
    if (by && by.split(/\\s+/).some((id) => { const x = document.getElementById(id); return !!x && box.contains(x) && n(x.textContent) === CTRL; })) src.push("aria-labelledby");
    if (wrapperText(e)) src.push("visible-text");
    if (src.length) matched.push({ e, src });
  }
  d.labelMatched = matched.length;
  for (const m of matched) for (const s of m.src) if (!d.labelSources.includes(s)) d.labelSources.push(s);
  if (matched.length !== 1) return d;
  const f = matched[0].e, src = matched[0].src;
  d.emptyConfirmed = (src.includes("placeholder") && f.matches(":placeholder-shown")) || src.includes("visible-text");
  if (!d.emptyConfirmed) return d;
  f.focus();
  d.focused = document.activeElement === f;
  return d;
})()`;

// ── No-click diagnostic for a search result shown as text (not as a link carrying the Sales ID) ──

/** Fixed vocabularies for the result-row diagnostic (anything else is dropped). */
export const RESULT_ROW_KINDS = ["listbox-option", "menu-item", "table-row", "list-item", "link", "button", "plain-text", "other"] as const;
export const RESULT_CONTAINERS = ["listbox", "menu", "grid-or-table", "list", "none"] as const;
export const RESULT_CONTROL_KINDS = [
  "link-same-site-with-id", "link-same-site-other-id", "link-same-site-no-id", "link-off-site", "link-script-or-hash",
  "button", "role-button", "role-link", "role-option", "role-menuitem", "click-handler-attr", "focusable-tabindex",
  /** List-page diagnostics only: the element shows a pointer cursor (a likely script click target). Never selectable. */
  "pointer-cursor",
] as const;
/** Control kinds that could never back a future selection step (wrong store, off-site, or a script/hash target). */
const UNSUPPORTED_RESULT_CONTROLS: ReadonlySet<string> = new Set(["link-same-site-other-id", "link-off-site", "link-script-or-hash"]);

/** Sanitized structure of the row showing the Sales ID — counts and fixed categories only. Never text, markup, ids or addresses. */
export interface ResultRowDiagnostics {
  /** Visible rows whose own text carries the Sales ID as a whole number (5534981 does not count for 553498). */
  rowsWithId: number;
  hiddenRowsWithId: number;
  /** Other 5–7 digit numbers inside the verified row (another store's ID sharing the row = ambiguous). */
  otherIdsInRow: number;
  /** Visible sibling rows in the same result list carrying other IDs (counted, never read). */
  otherRowsInList: number;
  rowKind: (typeof RESULT_ROW_KINDS)[number] | null;
  container: (typeof RESULT_CONTAINERS)[number] | null;
  /** Row sits in a list the search box points at (aria-controls / aria-owns / active descendant). */
  linkedToSearchControl: boolean;
  /** Row sits inside the isolated "Find A Store Or Batch" card. */
  insideSearchCard: boolean;
  /** Row sits inside "Find An Order" or "Edit Your Account". */
  insideForeignCard: boolean;
  /** Distinct actionable elements on the row (the row itself, its near ancestors up to the list, and its descendants). */
  actionableCount: number;
  controlKinds: Array<(typeof RESULT_CONTROL_KINDS)[number]>;
}

export function sanitizeResultDiagnostics(x: unknown): ResultRowDiagnostics {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  const num = (v: unknown) => Math.max(0, Math.min(99, Math.floor(Number(v) || 0)));
  const pick = <T extends string>(v: unknown, list: readonly T[]): T | null => ((list as readonly unknown[]).includes(v) ? (v as T) : null);
  const kinds = Array.isArray(o.controlKinds) ? o.controlKinds.filter((v): v is (typeof RESULT_CONTROL_KINDS)[number] => (RESULT_CONTROL_KINDS as readonly unknown[]).includes(v)) : [];
  return {
    rowsWithId: num(o.rowsWithId), hiddenRowsWithId: num(o.hiddenRowsWithId), otherIdsInRow: num(o.otherIdsInRow), otherRowsInList: num(o.otherRowsInList),
    rowKind: pick(o.rowKind, RESULT_ROW_KINDS), container: pick(o.container, RESULT_CONTAINERS),
    linkedToSearchControl: o.linkedToSearchControl === true, insideSearchCard: o.insideSearchCard === true, insideForeignCard: o.insideForeignCard === true,
    actionableCount: num(o.actionableCount), controlKinds: [...new Set(kinds)],
  };
}

/**
 * Whether the verified row would be a candidate for a FUTURE one-result
 * selection step. Advisory only: nothing here clicks or selects. Any real
 * selection needs its own code, its own admin permission and Tyler's approval.
 */
export function resultSelectionVerdict(d: ResultRowDiagnostics): { candidate: boolean; reason: string } {
  if (d.rowsWithId === 0) return { candidate: false, reason: "No visible row carries this exact Sales ID as a whole number." };
  if (d.rowsWithId > 1) return { candidate: false, reason: `${d.rowsWithId} visible rows carry this Sales ID; ambiguous.` };
  if (d.otherIdsInRow > 0) return { candidate: false, reason: "The row also shows another 5–7 digit number; ambiguous." };
  if (d.insideForeignCard) return { candidate: false, reason: "The row is inside \"Find An Order\" or \"Edit Your Account\"." };
  if (!d.linkedToSearchControl && !d.insideSearchCard) return { candidate: false, reason: "The row could not be tied to the \"Find A Store Or Batch\" search." };
  if (d.actionableCount === 0) return { candidate: false, reason: "The row has no actionable control (plain text)." };
  if (d.actionableCount > 1) return { candidate: false, reason: `The row has ${d.actionableCount} actionable controls; not uniquely actionable.` };
  const k = d.controlKinds.find(c => UNSUPPORTED_RESULT_CONTROLS.has(c));
  if (k) return { candidate: false, reason: `The row's control is unsupported (${k.replace(/-/g, " ")}).` };
  if (!d.controlKinds.length) return { candidate: false, reason: "The row's control type was not recognized." };
  return { candidate: true, reason: `One row, one control (${d.controlKinds.join(", ").replace(/-/g, " ")}). Selecting it still needs a separately approved step.` };
}

const RESULT_DIAG_MARK = "/*chipply-result-diagnostics*/";
const RESULT_SELECT_MARK = "/*chipply-result-select*/";
export const isResultDiagnosticsScript = (expr: string) => expr.startsWith(RESULT_DIAG_MARK);
export const isResultSelectScript = (expr: string) => expr.startsWith(RESULT_SELECT_MARK);

/**
 * Control kinds the approved selection step may activate. Links are allowed only
 * when they stay on manage.chipply.com AND carry this exact Sales ID; same-site
 * links without an ID, off-site, other-ID, script/hash links and bare tabindex
 * elements are never activated.
 */
export const SELECTABLE_RESULT_CONTROLS: ReadonlySet<string> = new Set([
  "role-option", "role-menuitem", "button", "role-button", "role-link", "click-handler-attr", "link-same-site-with-id",
]);

/** Stricter than the advisory verdict: also no hidden duplicate and every control kind selectable. */
export function selectionAllowedVerdict(d: ResultRowDiagnostics): { ok: boolean; reason: string } {
  const v = resultSelectionVerdict(d);
  if (!v.candidate) return { ok: false, reason: v.reason };
  if (d.hiddenRowsWithId > 0) return { ok: false, reason: `${d.hiddenRowsWithId} hidden row(s) also carry this Sales ID; ambiguous.` };
  const bad = d.controlKinds.find(k => !SELECTABLE_RESULT_CONTROLS.has(k));
  if (bad) return { ok: false, reason: `The row's control (${bad.replace(/-/g, " ")}) is not one the selection step may use.` };
  return { ok: true, reason: v.reason };
}

/** Sanitized outcome of the select script: the same row diagnostics plus whether it clicked. */
export function sanitizeSelectResult(x: unknown): { row: ResultRowDiagnostics; clicked: boolean } {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  return { row: sanitizeResultDiagnostics(o), clicked: o.clicked === true };
}

export type DestinationCheck = { kind: "verified" } | { kind: "wait" } | { kind: "stop"; stop: Stop };

/**
 * After the one selection: the destination must stay on manage.chipply.com, must
 * not be a sign-in or challenge page, must carry exactly this Sales ID in its
 * address, must show it as a whole number, and must not label any other Sales ID.
 */
export function checkSelectionDestination(p: PageRead, salesId: string, fromUrl?: string): DestinationCheck {
  if (!onAllowedHost(p.url)) return { kind: "stop", stop: { code: "unapproved_redirect", message: "The selection led outside manage.chipply.com. Stopped without reading it." } };
  const k = classify(p);
  if (k !== "page") return { kind: "stop", stop: { code: "login_challenge", message: "Chipply asked to sign in or verify after the selection. Stopped; it is never bypassed." } };
  const id = eventIdOf(p.url);
  if (id === null) return listDestination(p, salesId, fromUrl);
  if (id !== salesId) return { kind: "stop", stop: { code: "changed_store", message: "The selection opened a page for a different Sales ID. Stopped." } };
  const labeled = [...p.lines.join("\n").matchAll(new RegExp(SALES_ID_LABEL.source, "gi"))].map(m => m[2]);
  if (labeled.some(v => v !== salesId)) return { kind: "stop", stop: { code: "changed_store", message: "The destination page labels a different Sales ID. Stopped." } };
  const whole = new RegExp(`(^|\\D)${salesId}(\\D|$)`);
  if (![p.title, ...p.headings, ...p.lines].some(l => whole.test(l))) return { kind: "wait" };
  return { kind: "verified" };
}

/**
 * Chipply's real selection (live run 2026-12-11) opens its "Online Stores"
 * list (/ng/store-and-catalog-batch.html) filtered to the one store, with no
 * eventid in the address. Accept it only when the page actually changed away
 * from the search page, a line shows "Name (<Sales ID>)", every table row that
 * starts with a Sales-ID-like number starts with THIS ID, and no "(NNNNNN)" or
 * labeled Sales ID names another store.
 */
const ROW_ID = /^(\d{5,7})\s/;
const PAREN_ID = /\((\d{5,7})\)/g;
function listDestination(p: PageRead, salesId: string, fromUrl?: string): DestinationCheck {
  const path = (u: string) => parse(u)?.pathname.toLowerCase() ?? "";
  if (!fromUrl || path(p.url) === path(fromUrl)) return { kind: "wait" };
  const lines = [p.title, ...p.headings, ...p.lines];
  const labeled = [...p.lines.join("\n").matchAll(new RegExp(SALES_ID_LABEL.source, "gi"))].map(m => m[2]);
  const parens = lines.flatMap(l => [...l.matchAll(PAREN_ID)].map(m => m[1]));
  const rows = p.lines.map(l => ROW_ID.exec(l.trim())?.[1]).filter((v): v is string => !!v);
  if ([...labeled, ...parens, ...rows].some(v => v !== salesId)) return { kind: "stop", stop: { code: "changed_store", message: "The page the selection opened lists another store's Sales ID. Stopped." } };
  if (!parens.includes(salesId) || !rows.includes(salesId)) return { kind: "wait" };
  return { kind: "verified" };
}

/**
 * Read-only script: finds visible rows whose own text carries the Sales ID as a
 * whole number and describes ONLY the structure of that row. It never clicks,
 * focuses, scrolls, types or reads field contents, and returns no text, markup,
 * element ids or addresses (link targets are reduced to a fixed category).
 */
export function resultDiagnosticsScript(salesId: string, opts: { listRow?: boolean } = {}): string {
  return rowScript(salesId, false, opts.listRow === true);
}

/**
 * The approved selection step. Re-runs the SAME row checks in the same page turn
 * and, only if exactly one visible row carries this exact Sales ID inside the
 * store search's list, with no hidden duplicate, no other ID in the row, and
 * exactly one control of a selectable kind, calls click() on that one control
 * once. Nothing else is clicked, focused, typed or submitted. Returns the same
 * sanitized structure plus clicked=true/false.
 */
export function resultSelectScript(salesId: string): string {
  return rowScript(salesId, true);
}

/** Only the select variant carries this; the diagnostics script has no click code at all. */
const SELECT_TAIL = `  const ok = d.rowsWithId === 1 && d.hiddenRowsWithId === 0 && d.otherIdsInRow === 0 && !d.insideForeignCard
    && (d.linkedToSearchControl || d.insideSearchCard) && count === 1 && acts.length === 1
    && d.controlKinds.length > 0 && d.controlKinds.every((k) => SELECTABLE.includes(k));
  if (!ok) return Object.assign(d, { clicked: false });
  acts[0].click();
  return Object.assign(d, { clicked: true });`;

/**
 * listRow (diagnostics only, on the store list a selection opened): only rows
 * whose text STARTS with the Sales ID count, so the "Name (ID)" filter label
 * is not a second row; pointer cursors are reported as a hint.
 */
function rowScript(salesId: string, select: boolean, listRow = false): string {
  if (select && listRow) throw new Error("list-row mode is diagnostics only");
  if (!/^\d{5,7}$/.test(salesId)) throw new Error("Sales ID must be 5–7 digits");
  return `${select ? RESULT_SELECT_MARK : RESULT_DIAG_MARK}(() => {
  const SELECTABLE = ${JSON.stringify(select ? [...SELECTABLE_RESULT_CONTROLS] : [])};
  const ID = ${JSON.stringify(salesId)};
  const HOST = ${JSON.stringify(PILOT_ALLOWED_DOMAINS[0])};
  const HEAD = ${JSON.stringify(SEARCH_FIELD_LABEL.toLowerCase())};
  const FOREIGN = ${JSON.stringify(SEARCH_FOREIGN_HEADINGS.map(h => h.toLowerCase()))};
  const n = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();
  const shown = (e) => {
    for (let x = e; x && x.nodeType === 1; x = x.parentElement) {
      const cs = getComputedStyle(x);
      if (cs.display === "none" || cs.visibility === "hidden" || x.hidden) return false;
    }
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const tokens = (s) => (String(s || "").match(/\\d+/g) || []).filter((t) => t.length >= 5 && t.length <= 7);
  /** Per text node: table cells rendered side by side ("9/21/2026" + "10/25/2026") must not merge into a fake 6-digit number. */
  const textTokens = (root) => { const out = []; const w = document.createTreeWalker(root, 4); while (w.nextNode()) out.push(...tokens(w.currentNode.textContent)); return out; };
  const firstText = (root) => { const w = document.createTreeWalker(root, 4); while (w.nextNode()) { const t = n(w.currentNode.textContent); if (t) return t; } return ""; };
  const hasId = (s) => tokens(s).includes(ID);
  const d = { rowsWithId: 0, hiddenRowsWithId: 0, otherIdsInRow: 0, otherRowsInList: 0, rowKind: null, container: null, linkedToSearchControl: false, insideSearchCard: false, insideForeignCard: false, actionableCount: 0, controlKinds: [] };
  const ROW = "[role=option],[role=menuitem],[role=row],tr,li,a[href],button,[role=button],[role=link]";
  const LIST = "[role=listbox],[role=menu],[role=grid],[role=table],table,ul,ol";
  const rows = new Set();
  for (const e of Array.from(document.body.querySelectorAll("*"))) {
    if (/^(script|style|input|textarea|select|option)$/i.test(e.tagName)) continue;
    const own = Array.from(e.childNodes).filter((c) => c.nodeType === 3).map((c) => c.textContent).join(" ");
    if (!hasId(own)) continue;
    rows.add(e.closest(ROW) || e);
  }
  const LISTROW = ${listRow ? "true" : "false"};
  const startsWithId = (r) => (firstText(r).match(/^\\d+/) || [""])[0] === ID;
  const vis = Array.from(rows).filter(shown).filter((r) => !LISTROW || startsWithId(r));
  d.rowsWithId = vis.length;
  d.hiddenRowsWithId = Array.from(rows).filter((r) => !shown(r) && (!LISTROW || startsWithId(r))).length;
  if (vis.length !== 1) return d;
  const row = vis[0];
  const tag = row.tagName.toLowerCase(), role = n(row.getAttribute("role"));
  d.rowKind = role === "option" ? "listbox-option" : role === "menuitem" ? "menu-item" : (role === "row" || tag === "tr") ? "table-row" : tag === "li" ? "list-item" : (tag === "a" || role === "link") ? "link" : (tag === "button" || role === "button") ? "button" : !row.matches(ROW) ? "plain-text" : "other";
  d.otherIdsInRow = textTokens(row).filter((t) => t !== ID).length;
  const list = row.parentElement ? row.parentElement.closest(LIST) : null;
  if (list) {
    const lr = n(list.getAttribute("role")), lt = list.tagName.toLowerCase();
    d.container = lr === "listbox" ? "listbox" : lr === "menu" ? "menu" : (lr === "grid" || lr === "table" || lt === "table") ? "grid-or-table" : "list";
    d.otherRowsInList = Array.from(list.querySelectorAll(ROW)).filter((r) => r !== row && !row.contains(r) && !r.contains(row) && shown(r) && textTokens(r).some((t) => t !== ID) && !textTokens(r).includes(ID)).length;
  } else d.container = "none";
  const ctl = Array.from(document.querySelectorAll("[role=combobox],[aria-controls],[aria-owns]"));
  const refs = new Set();
  for (const c of ctl) for (const a of ["aria-controls", "aria-owns", "aria-activedescendant"]) for (const id of String(c.getAttribute(a) || "").split(/\\s+/)) if (id) refs.add(id);
  for (let x = row; x; x = x.parentElement) if (x.id && refs.has(x.id)) { d.linkedToSearchControl = true; break; }
  const leafWith = (root, text) => Array.from(root.querySelectorAll("*")).filter((e) => n(e.textContent) === text && !Array.from(e.children).some((c) => n(c.textContent) === text));
  const cardOf = (h) => { for (let c = h.parentElement, i = 0; c && c !== document.body && i < 6; c = c.parentElement, i++) if (c.querySelector("input,[role=combobox]")) return c; return null; };
  const heads = leafWith(document.body, HEAD).filter(shown);
  if (heads.length === 1) {
    const box = cardOf(heads[0]);
    if (box && !FOREIGN.some((f) => leafWith(box, f).length) && box.contains(row)) d.insideSearchCard = true;
  }
  for (const f of FOREIGN) for (const h of leafWith(document.body, f)) { const box = cardOf(h); if (box && box.contains(row) && leafWith(box, HEAD).length === 0) d.insideForeignCard = true; }
  const kindsOf = (e) => {
    const k = [], t = e.tagName.toLowerCase(), r = n(e.getAttribute("role"));
    if (t === "a" && e.hasAttribute("href")) {
      const raw = String(e.getAttribute("href") || "").trim();
      if (!raw || raw.startsWith("#") || /^javascript:/i.test(raw)) k.push("link-script-or-hash");
      else {
        let u = null; try { u = new URL(raw, location.href); } catch (_) {}
        if (!u || u.protocol !== "https:" || u.hostname !== HOST) k.push("link-off-site");
        else { const ev = u.searchParams.get("eventid"); k.push(ev === null ? "link-same-site-no-id" : ev === ID ? "link-same-site-with-id" : "link-same-site-other-id"); }
      }
    }
    if (t === "button") k.push("button");
    if (r === "button") k.push("role-button");
    if (r === "link") k.push("role-link");
    if (r === "option") k.push("role-option");
    if (r === "menuitem") k.push("role-menuitem");
    if (["onclick", "ng-click", "data-ng-click", "(click)", "x-on:click", "@click"].some((a) => e.hasAttribute(a))) k.push("click-handler-attr");
    const ti = e.getAttribute("tabindex");
    if (!k.length && ti !== null && Number(ti) >= 0) k.push("focusable-tabindex");
    if (LISTROW && !k.length && getComputedStyle(e).cursor === "pointer" && (!e.parentElement || getComputedStyle(e.parentElement).cursor !== "pointer")) k.push("pointer-cursor");
    return k;
  };
  const cands = [row, ...Array.from(row.querySelectorAll("*"))];
  for (let x = row.parentElement, i = 0; x && x !== list && x !== document.body && i < 3; x = x.parentElement, i++) cands.push(x);
  const kinds = new Set(); let count = 0; const acts = [];
  for (const e of cands) { const k = kindsOf(e); if (k.length) { count++; acts.push(e); k.forEach((v) => kinds.add(v)); } }
  d.actionableCount = count;
  d.controlKinds = Array.from(kinds);
${select ? SELECT_TAIL : "  return d;"}
})()`;
}

/** Links that mention the store name but do not carry the Sales ID — never followed. */
export function countNameOnlyLinks(p: PageRead, storeName: string, salesId: string): number {
  const n = norm(storeName);
  return n.length < 3 ? 0 : p.links.filter(l => norm(l.text).includes(n) && eventIdOf(l.href) !== salesId).length;
}

const SALES_ID_LABEL = /(sales\s*id|sale\s*id|event\s*id|store\s*id|sales\s*#|event\s*#)\s*[:#]?\s*(\d{5,7})\b/gi;
/**
 * Chipply first draws the Fundraising page empty ($0.00 placeholders, no store
 * number), then fills it in. It counts as filled once "Sale Order" is followed
 * by this exact Sales ID (live runs, 2026-12-11).
 */
export const reportFilled = (p: PageRead, salesId: string) =>
  p.lines.some((l, i) => l.replace(/\s+/g, " ").trim().toLowerCase() === "sale order" && (p.lines[i + 1] ?? "").trim() === salesId);
const MONEY = /\$\s?(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})\b/;

export interface ParsedReport {
  salesIds: string[];
  storeName: string | null;
  status: "finalized" | "draft" | null;
  finalizedAt: string | null;
  fundraisingTotal: string | null;
  /** Other labeled figures from the Fundraising page (label line followed by an amount line). */
  figures: { orgFees: string | null; ccFees: string | null; lessFees: string | null; consistent: boolean | null };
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

  // Tyler (2026-12-11): Chipply's "Complete" store status means final and ready to pay.
  // Counted only when it sits directly under this store's own name in the page header.
  // The page shows no date for it, so finalizedAt stays null (never invented).
  if (status === null && lines.slice(0, 30).some((l, i) => norm(l) === want && norm(lines[i + 1] ?? "") === "complete")) status = "finalized";

  const totals = new Set<string>();
  for (const l of lines) {
    if (!/fundrais/i.test(l)) continue;
    const m = l.match(MONEY); if (m) totals.add(`${m[1].replace(/,/g, "")}.${m[2]}`);
  }
  // Chipply's live layout (2026-12-11): each label sits on its own line with the
  // amount alone on the next line ("Fundraising" / "$668.85"), and the Sales ID
  // shows as "Sale Order" / "553498". Only exact labels count.
  const MONEY_ONLY = /^\$\s?(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})$/;
  const pairs = new Map<string, Set<string>>();
  for (let i = 0; i + 1 < lines.length; i++) {
    const label = norm(lines[i]), next = lines[i + 1].replace(/\s+/g, " ").trim();
    if (label === "sale order" && /^\d{5,7}$/.test(next)) salesIds.add(next);
    const m = next.match(MONEY_ONLY);
    if (m) { const v = `${m[1].replace(/,/g, "")}.${m[2]}`; pairs.set(label, (pairs.get(label) ?? new Set()).add(v)); }
  }
  const one = (label: string) => { const v = pairs.get(label); return v && v.size === 1 ? [...v][0] : null; };
  for (const v of pairs.get("fundraising") ?? []) totals.add(v);
  const orgFees = one("organization fees"), ccFees = one("cc processing fees on fundraising"), lessFees = one("fundraising less fees");
  const cents = (v: string | null) => (v === null ? null : Math.round(Number(v) * 100));
  let fundraisingTotal = totals.size === 1 ? [...totals][0] : null;
  let consistent: boolean | null = null;
  if (fundraisingTotal && lessFees) {
    // Fundraising − Organization Fees − CC fees must equal "Fundraising less Fees"; otherwise the total is not trusted.
    consistent = cents(fundraisingTotal)! - (cents(orgFees) ?? 0) - (cents(ccFees) ?? 0) === cents(lessFees);
    if (!consistent) fundraisingTotal = null;
  }

  const notesFrom = (p: PageRead | null) => {
    if (!p) return null;
    const i = p.lines.findIndex(l => /profit\s*check/i.test(l));
    if (i < 0) return null;
    return p.lines.slice(i, i + 3).join(" ").replace(/[\u0000-\u001f]/g, " ").slice(0, 500);
  };
  const payeeNotes = notesFrom(report) ?? notesFrom(summary);

  const marker = expect.accountMarker ? norm(expect.accountMarker) : null;
  const accountMarkerSeen = marker ? [...report.headings, ...report.lines.slice(0, 40)].some(l => norm(l).includes(marker)) : null;

  return { salesIds: [...salesIds], storeName, status, finalizedAt, fundraisingTotal, figures: { orgFees, ccFees, lessFees, consistent }, payeeNotes, accountMarkerSeen };
}

export function toSnapshot(chain: string[], report: PageRead, parsed: ParsedReport): PageSnapshot {
  const onReportPath = parse(report.url)?.pathname.toLowerCase() === REPORT_PATH;
  // Live Chipply pages have no title or heading tags; the "Fundraising Report" text line counts.
  const titled = [report.title, ...report.headings].some(h => /\bfundrais/i.test(h)) || report.lines.slice(0, 40).some(l => norm(l) === "fundraising report");
  return {
    finalUrl: report.url, redirectChain: chain,
    kind: classify(report) === "login" ? "login" : classify(report) === "challenge" ? "challenge" : onReportPath && titled ? "fundraising_report" : "other",
    salesIds: parsed.salesIds, storeName: parsed.storeName,
    reportTitle: onReportPath && titled ? "Fundraising Report" : null,
    status: parsed.status, finalizedAt: parsed.finalizedAt, fundraisingTotal: parsed.fundraisingTotal, orgFees: parsed.figures.orgFees, payeeNotes: parsed.payeeNotes,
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
  /** Only when the Fundraising page was reached: its lines from the "Fundraising Report" heading on (up to 80), so the layout of labels and amounts can be reviewed. */
  reportLines?: string[];
  nameOnlyLinksIgnored: number;
  offSiteLinksIgnored: number;
  /** The one search step, if attempted (never other results, never markup or field values). */
  search?: {
    label: string; typedSalesId: string | null; otherResultsIgnored: number; diagnostics?: SearchDiagnostics;
    /** Only when the Sales ID showed as text, not as a link: structure of that row (no click was made). */
    resultRow?: ResultRowDiagnostics & { verdict: { candidate: boolean; reason: string } };
    /** The separately approved store-open step (click the store's name on the filtered Online Stores list), when permitted. */
    storeOpen?: StoreOpenResult & { attempted: boolean; destination: string | null; destinationVerified: boolean; reason: string };
    /** Read-only survey of the opened store page's Reports menu. */
    storeMenu?: { links: StoreMenuEntry[]; textOnly: string[] };
    /** The separately approved menu step: click the store page's "Fundraising" menu item once. */
    menuOpen?: MenuOpenResult & { attempted: boolean; destination: string | null; destinationVerified: boolean; reason: string };
    /** No-click structure check of this store's row on the page the selection opened (when no link carried the ID). */
    landedRow?: ResultRowDiagnostics | null;
    /** The separately approved selection step, when permitted for this inspection. */
    selection?: {
      attempted: boolean; clicked: boolean; reason: string;
      /** Fresh re-check made immediately before the click (same page turn). */
      recheck: ResultRowDiagnostics | null;
      destination: string | null; destinationVerified: boolean;
    };
  } | null;
  parsed: { salesIds: string[]; storeName: string | null; status: string | null; finalizedAt: string | null; fundraisingTotal: string | null; figures?: ParsedReport["figures"]; notesFound: boolean } | null;
  /**
   * Read-only survey for the future Sales Report download step (nothing is
   * clicked or downloaded): counts only, from pages the walk already read.
   */
  salesReportSurvey?: SalesReportSurvey | null;
  stop: Stop | null;
}

export interface SalesReportSurvey {
  /** Distinct site links carrying this exact Sales ID whose text mentions Sales (not Fundraising). */
  salesLinks: number;
  /** Their page paths only (never the query, so no `v` value), up to 4. */
  salesLinkPaths: string[];
  /** Links or lines on the pages read whose text reads like Export / Download / CSV / Excel. */
  exportMentions: number;
}

const EXPORT_TEXT = /\b(export|download|csv|excel|xlsx)\b/i;
/** Adds what one already-read page shows about a Sales report; never follows or clicks anything. */
export function surveySalesReport(acc: SalesReportSurvey | null, p: PageRead, salesId: string): SalesReportSurvey {
  const out: SalesReportSurvey = acc ? { ...acc, salesLinkPaths: [...acc.salesLinkPaths] } : { salesLinks: 0, salesLinkPaths: [], exportMentions: 0 };
  for (const l of p.links) {
    if (!onAllowedHost(l.href) || eventIdOf(l.href) !== salesId) continue;
    const t = l.text.trim();
    if (EXPORT_TEXT.test(t)) out.exportMentions++;
    if (!/\bsales\b/i.test(t) || /fundrais/i.test(t)) continue;
    const path = parse(l.href)!.pathname.toLowerCase().slice(0, 60);
    if (path === REPORT_PATH || out.salesLinkPaths.includes(path)) continue;
    out.salesLinks++;
    if (out.salesLinkPaths.length < 4) out.salesLinkPaths.push(path);
  }
  out.exportMentions += p.lines.filter(l => l.length <= 40 && EXPORT_TEXT.test(l)).length;
  return out;
}

export function buildInspection(input: {
  salesId: string; steps: Inspection["steps"]; last: PageRead | null; reached: boolean; parsed: ParsedReport | null;
  stop: Stop | null; nameOnly: number; offSite: number; search?: Inspection["search"]; salesReportSurvey?: SalesReportSurvey | null;
}): Inspection {
  const p = input.last;
  const pick = (re: RegExp, n = 8) => (p?.lines ?? []).filter(l => re.test(l)).slice(0, n).map(l => clean(l));
  return {
    reachedReport: input.reached,
    steps: input.steps.slice(0, 16),
    pageTitle: p ? clean(p.title, 120) : null,
    headings: (p?.headings ?? []).slice(0, 12).map(h => clean(h, 120)),
    topLines: (p?.lines ?? []).slice(0, 25).map(l => clean(l)),
    salesIdLines: (p?.lines ?? []).filter(l => l.includes(input.salesId)).slice(0, 6).map(l => clean(l)),
    fundraisingLines: pick(/fundrais|finali|total|status/i),
    notesLines: pick(/profit\s*check|account summary|payable|note/i, 6),
    reportLines: input.reached && p ? (() => { const i = p.lines.findIndex(l => /fundraising report/i.test(l)); return p.lines.slice(Math.max(0, i), Math.max(0, i) + 80).map(l => clean(l)); })() : [],
    nameOnlyLinksIgnored: input.nameOnly,
    offSiteLinksIgnored: input.offSite,
    search: input.search ?? null,
    salesReportSurvey: input.salesReportSurvey ?? null,
    parsed: input.parsed ? {
      salesIds: input.parsed.salesIds, storeName: input.parsed.storeName ? clean(input.parsed.storeName, 120) : null,
      status: input.parsed.status, finalizedAt: input.parsed.finalizedAt, fundraisingTotal: input.parsed.fundraisingTotal, figures: input.parsed.figures,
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

// ── Separately approved store-open step (live run 2026-12-11 + Tyler's screen recording) ──
// The selection opens Chipply's "Online Stores" list filtered to the one store.
// Staff then click the store's NAME in that row, which opens the store's own
// pages (Group Store Settings, with a Reports menu: Fundraising, Data Export…).

const STORE_OPEN_MARK = "/*chipply-store-name-open*/";
export const isStoreOpenScript = (expr: string) => expr.startsWith(STORE_OPEN_MARK);

export const STORE_OPEN_BLOCKS = [
  "no-label", "label-ambiguous", "no-row", "rows-ambiguous", "other-id-in-row", "no-name", "name-ambiguous", "name-in-action-control", "link-other-store", "link-off-site",
] as const;

export interface StoreOpenResult {
  /** Distinct Chipply "Name (Sales ID)" labels on the page (input values included). */
  labels: number;
  /** Visible rows whose text starts with this Sales ID. */
  rowsWithId: number;
  otherIdsInRow: number;
  /** Visible elements in that row showing exactly the labeled store name. */
  nameMatches: number;
  blocked: (typeof STORE_OPEN_BLOCKS)[number] | null;
  clicked: boolean;
}

export function sanitizeStoreOpen(x: unknown): StoreOpenResult {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  const num = (v: unknown) => Math.max(0, Math.min(99, Math.floor(Number(v) || 0)));
  return {
    labels: num(o.labels), rowsWithId: num(o.rowsWithId), otherIdsInRow: num(o.otherIdsInRow), nameMatches: num(o.nameMatches),
    blocked: (STORE_OPEN_BLOCKS as readonly unknown[]).includes(o.blocked) ? (o.blocked as StoreOpenResult["blocked"]) : null,
    clicked: o.clicked === true,
  };
}

/**
 * On the filtered Online Stores list: take the store name from Chipply's own
 * "Name (Sales ID)" label, find the ONE visible row starting with this Sales ID
 * (no other ID in it), find the ONE visible element in that row whose whole
 * text is exactly that name (never inside the row's Preview/Production/Copy
 * buttons, never a link to another store or another site), and call click()
 * on it once. Nothing else is clicked, typed, focused or submitted.
 */
export function storeOpenScript(salesId: string): string {
  if (!/^\d{5,7}$/.test(salesId)) throw new Error("Sales ID must be 5–7 digits");
  return `${STORE_OPEN_MARK}(() => {
  const ID = ${JSON.stringify(salesId)};
  const HOST = ${JSON.stringify(PILOT_ALLOWED_DOMAINS[0])};
  const n = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();
  const shown = (e) => {
    for (let x = e; x && x.nodeType === 1; x = x.parentElement) {
      const cs = getComputedStyle(x);
      if (cs.display === "none" || cs.visibility === "hidden" || x.hidden) return false;
    }
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const tokens = (s) => (String(s || "").match(/\\d+/g) || []).filter((t) => t.length >= 5 && t.length <= 7);
  /** Per text node: table cells rendered side by side ("9/21/2026" + "10/25/2026") must not merge into a fake 6-digit number. */
  const textTokens = (root) => { const out = []; const w = document.createTreeWalker(root, 4); while (w.nextNode()) out.push(...tokens(w.currentNode.textContent)); return out; };
  const firstText = (root) => { const w = document.createTreeWalker(root, 4); while (w.nextNode()) { const t = n(w.currentNode.textContent); if (t) return t; } return ""; };
  const d = { labels: 0, rowsWithId: 0, otherIdsInRow: 0, nameMatches: 0, blocked: null, clicked: false };
  const suffix = " (" + ID + ")";
  const names = new Set();
  for (const e of Array.from(document.body.querySelectorAll("*"))) {
    if (/^(script|style)$/i.test(e.tagName) || !shown(e)) continue;
    const v = /^(input|textarea)$/i.test(e.tagName) ? n(e.value) : (Array.from(e.children).some((c) => n(c.textContent).endsWith(suffix)) ? "" : n(e.textContent));
    if (v.endsWith(suffix) && v.length > suffix.length) names.add(v.slice(0, -suffix.length).trim());
  }
  d.labels = names.size;
  if (names.size === 0) return Object.assign(d, { blocked: "no-label" });
  if (names.size > 1) return Object.assign(d, { blocked: "label-ambiguous" });
  const name = Array.from(names)[0];
  const rows = new Set();
  for (const e of Array.from(document.body.querySelectorAll("*"))) {
    if (/^(script|style|input|textarea|select|option)$/i.test(e.tagName)) continue;
    const own = Array.from(e.childNodes).filter((c) => c.nodeType === 3).map((c) => c.textContent).join(" ");
    if (!tokens(own).includes(ID)) continue;
    let row = e.closest("tr,[role=row]");
    if (!row) { row = e; for (let i = 0; i < 4 && row.parentElement && !n(row.textContent).includes(name); i++) row = row.parentElement; }
    if (shown(row) && (firstText(row).match(/^\\d+/) || [""])[0] === ID) rows.add(row);
  }
  d.rowsWithId = rows.size;
  if (rows.size === 0) return Object.assign(d, { blocked: "no-row" });
  if (rows.size > 1) return Object.assign(d, { blocked: "rows-ambiguous" });
  const row = Array.from(rows)[0];
  d.otherIdsInRow = textTokens(row).filter((t) => t !== ID).length;
  if (d.otherIdsInRow) return Object.assign(d, { blocked: "other-id-in-row" });
  const hits = Array.from(row.querySelectorAll("*")).filter((e) => shown(e) && n(e.textContent) === name && !Array.from(e.children).some((c) => n(c.textContent) === name));
  d.nameMatches = hits.length;
  if (hits.length === 0) return Object.assign(d, { blocked: "no-name" });
  if (hits.length > 1) return Object.assign(d, { blocked: "name-ambiguous" });
  const t = hits[0];
  if (t.closest("button,[role=button],[role=menuitem]")) return Object.assign(d, { blocked: "name-in-action-control" });
  const a = t.closest("a[href]");
  if (a) {
    let u = null; try { u = new URL(a.getAttribute("href"), location.href); } catch (_) {}
    if (u && /^https?:$/.test(u.protocol)) {
      if (u.hostname !== HOST) return Object.assign(d, { blocked: "link-off-site" });
      const ev = u.searchParams.get("eventid");
      if (ev !== null && ev !== ID) return Object.assign(d, { blocked: "link-other-store" });
    }
  }
  t.click();
  return Object.assign(d, { clicked: true });
})()`;
}

/**
 * After the store-open click: the store's own page. It must stay on
 * manage.chipply.com, not be sign-in/challenge, have left the list page, carry
 * no other eventid, and label exactly this Sales ID ("Sales ID: 553498").
 */
export function checkStorePageDestination(p: PageRead, salesId: string, fromUrl: string): DestinationCheck {
  if (!onAllowedHost(p.url)) return { kind: "stop", stop: { code: "unapproved_redirect", message: "Opening the store led outside manage.chipply.com. Stopped without reading it." } };
  if (classify(p) !== "page") return { kind: "stop", stop: { code: "login_challenge", message: "Chipply asked to sign in or verify after opening the store. Stopped; it is never bypassed." } };
  const id = eventIdOf(p.url);
  if (id !== null && id !== salesId) return { kind: "stop", stop: { code: "changed_store", message: "Opening the store led to a page for a different Sales ID. Stopped." } };
  const path = (u: string) => parse(u)?.pathname.toLowerCase() ?? "";
  if (path(p.url) === path(fromUrl)) return { kind: "wait" };
  const labeled = [...[p.title, ...p.headings, ...p.lines].join("\n").matchAll(new RegExp(SALES_ID_LABEL.source, "gi"))].map(m => m[2]);
  if (labeled.some(v => v !== salesId)) return { kind: "stop", stop: { code: "changed_store", message: "The store page labels a different Sales ID. Stopped." } };
  if (!labeled.includes(salesId) && id !== salesId) return { kind: "wait" };
  return { kind: "verified" };
}

/** Report-menu entries Tyler named on the store page (live UI, 2026-12-11). */
const STORE_MENU = /^(account summary|sales order summary|fundraising|deposits|data export|sales tax report|order summary|order details)$/i;
export interface StoreMenuEntry { text: string; path: string | null; carriesThisId: boolean; carriesOtherId: boolean }

/** Read-only: the store page's Reports menu — link text and path only (never query values). */
export function surveyStoreMenu(p: PageRead, salesId: string): { links: StoreMenuEntry[]; textOnly: string[] } {
  const links: StoreMenuEntry[] = [];
  for (const l of p.links) {
    const t = l.text.replace(/\s+/g, " ").trim();
    if (!STORE_MENU.test(t) || links.some(x => x.text.toLowerCase() === t.toLowerCase())) continue;
    const ok = onAllowedHost(l.href), id = ok ? eventIdOf(l.href) : null;
    links.push({ text: t.slice(0, 40), path: ok ? parse(l.href)!.pathname.toLowerCase().slice(0, 60) : null, carriesThisId: id === salesId, carriesOtherId: id !== null && id !== salesId });
  }
  const textOnly = [...new Set(p.lines.map(l => l.replace(/\s+/g, " ").trim()).filter(l => STORE_MENU.test(l)))]
    .filter(t => !links.some(x => x.text.toLowerCase() === t.toLowerCase())).slice(0, 10);
  return { links: links.slice(0, 10), textOnly };
}

const MENU_OPEN_MARK = "/*chipply-fundraising-menu-open*/";
export const isMenuOpenScript = (expr: string) => expr.startsWith(MENU_OPEN_MARK);
export const MENU_OPEN_BLOCKS = ["page-not-this-store", "no-item", "items-ambiguous", "item-is-form-control", "link-off-site", "link-other-store"] as const;
export interface MenuOpenResult {
  /** "Sales ID: n" labels on the page: must be exactly one, this store. */
  salesIdLabels: number;
  /** Visible innermost elements whose whole text is "Fundraising". */
  matches: number;
  blocked: (typeof MENU_OPEN_BLOCKS)[number] | null;
  clicked: boolean;
}
export function sanitizeMenuOpen(x: unknown): MenuOpenResult {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  const num = (v: unknown) => Math.max(0, Math.min(99, Math.floor(Number(v) || 0)));
  return {
    salesIdLabels: num(o.salesIdLabels), matches: num(o.matches),
    blocked: (MENU_OPEN_BLOCKS as readonly unknown[]).includes(o.blocked) ? (o.blocked as MenuOpenResult["blocked"]) : null,
    clicked: o.clicked === true,
  };
}

/**
 * On a store page already verified as this Sales ID: re-check that every
 * "Sales ID: n" label on the page is this one, then find the ONE visible
 * element whose whole text is exactly "Fundraising" (never a checkbox/label
 * such as "Hide Fundraising on Organization Dashboard", never a form control,
 * never a link off-site or to another store) and call click() on it once.
 * Nothing else is clicked, typed, focused or submitted.
 */
export function fundraisingMenuScript(salesId: string): string {
  if (!/^\d{5,7}$/.test(salesId)) throw new Error("Sales ID must be 5–7 digits");
  return `${MENU_OPEN_MARK}(() => {
  const ID = ${JSON.stringify(salesId)};
  const HOST = ${JSON.stringify(PILOT_ALLOWED_DOMAINS[0])};
  const n = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();
  const shown = (e) => {
    for (let x = e; x && x.nodeType === 1; x = x.parentElement) {
      const cs = getComputedStyle(x);
      if (cs.display === "none" || cs.visibility === "hidden" || x.hidden) return false;
    }
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const d = { salesIdLabels: 0, matches: 0, blocked: null, clicked: false };
  const ids = (String(document.body.innerText ?? document.body.textContent ?? "").match(/sales\\s*id\\s*[:#]?\\s*(\\d{5,7})/gi) || []).map((m) => (m.match(/\\d{5,7}/) || [""])[0]);
  d.salesIdLabels = ids.length;
  if (ids.length === 0 || ids.some((v) => v !== ID)) return Object.assign(d, { blocked: "page-not-this-store" });
  const hits = Array.from(document.body.querySelectorAll("*")).filter((e) => !/^(script|style)$/i.test(e.tagName) && shown(e)
    && n(e.textContent) === "fundraising" && !Array.from(e.children).some((c) => n(c.textContent) === "fundraising"));
  d.matches = hits.length;
  if (hits.length === 0) return Object.assign(d, { blocked: "no-item" });
  if (hits.length > 1) return Object.assign(d, { blocked: "items-ambiguous" });
  const t = hits[0];
  if (t.closest("input,textarea,select,option,label,form button[type=submit]")) return Object.assign(d, { blocked: "item-is-form-control" });
  const a = t.closest("a[href]");
  if (a) {
    let u = null; try { u = new URL(a.getAttribute("href"), location.href); } catch (_) {}
    if (u && /^https?:$/.test(u.protocol)) {
      if (u.hostname !== HOST) return Object.assign(d, { blocked: "link-off-site" });
      const ev = u.searchParams.get("eventid");
      if (ev !== null && ev !== ID) return Object.assign(d, { blocked: "link-other-store" });
    }
  }
  t.click();
  return Object.assign(d, { clicked: true });
})()`;
}

/**
 * After the Fundraising menu click: must stay on manage.chipply.com, not be
 * sign-in/challenge, carry no other eventid or other Sales ID label, and land
 * on the Fundraising page path. Any other new page stops the run.
 */
export function checkFundraisingDestination(p: PageRead, salesId: string, fromUrl: string): DestinationCheck {
  if (!onAllowedHost(p.url)) return { kind: "stop", stop: { code: "unapproved_redirect", message: "The Fundraising menu led outside manage.chipply.com. Stopped without reading it." } };
  if (classify(p) !== "page") return { kind: "stop", stop: { code: "login_challenge", message: "Chipply asked to sign in or verify after the Fundraising menu click. Stopped; it is never bypassed." } };
  const id = eventIdOf(p.url);
  if (id !== null && id !== salesId) return { kind: "stop", stop: { code: "changed_store", message: "The Fundraising menu led to a page for a different Sales ID. Stopped." } };
  const labeled = [...[p.title, ...p.headings, ...p.lines].join("\n").matchAll(new RegExp(SALES_ID_LABEL.source, "gi"))].map(m => m[2]);
  if (labeled.some(v => v !== salesId)) return { kind: "stop", stop: { code: "changed_store", message: "The page after the Fundraising menu labels a different Sales ID. Stopped." } };
  const path = (u: string) => parse(u)?.pathname.toLowerCase() ?? "";
  if (path(p.url) === REPORT_PATH) return { kind: "verified" };
  if (p.url === fromUrl) return { kind: "wait" };
  return { kind: "stop", stop: { code: "path_not_verified", message: "The Fundraising menu opened a page that is not Chipply's Fundraising page. Stopped without reading further." } };
}
