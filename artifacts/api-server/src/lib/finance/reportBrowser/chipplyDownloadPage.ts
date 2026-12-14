import type { Stop } from "./chipplyReportCheck";
import { classify, eventIdOf, onAllowedHost, type DestinationCheck, type PageRead } from "./chipplyReportPage";
import { PILOT_ALLOWED_DOMAINS } from "./chipplyReportProvider";

/**
 * Chipply report DOWNLOAD steps (Tyler's request + screen recordings, 2026-12-14).
 *
 * From a store page already verified as one exact Sales ID:
 *   Data Export      — left menu "Data Export" → /ng/data-export.html?eventid=ID
 *                      → top-right "Export" control → menu choice "All Results" → CSV.
 *   Account Summary  — left menu "Account Summary" → its page → the one download icon → PDF.
 *
 * Every script below re-checks, in the same page turn as its click, that the
 * page belongs to this exact Sales ID, that exactly ONE control qualifies, and
 * that the control is not a form control or a link off-site / to another store.
 * Each script clicks at most one element. Nothing is typed, and no field value,
 * cookie or storage is read. On a stop the scripts return only counts and short
 * sanitized control labels (so the next attempt can be designed from them).
 */

export type ReportKind = "data_export" | "account_summary";
export const REPORT_MENU_LABEL: Record<ReportKind, string> = { data_export: "Data Export", account_summary: "Account Summary" };
export const DATA_EXPORT_PATH = "/ng/data-export.html";

const MARK = "/*chipply-download-step*/";
export const isDownloadStepScript = (expr: string) => expr.startsWith(MARK);
/** Which step a script performs (fakes in tests route on this). */
export function downloadStepOf(expr: string): string | null {
  const m = expr.match(/^\/\*chipply-download-step\*\/\/\*([a-z_:]+)\*\//);
  return m ? m[1] : null;
}

const SALES_ID_LABEL = /(sales\s*id|sale\s*id|event\s*id|store\s*id|sales\s*#|event\s*#)\s*[:#]?\s*(\d{5,7})\b/gi;

/** Shared in-page helpers (stringified into every script). */
const HELPERS = `
  const HOST = ${JSON.stringify(PILOT_ALLOWED_DOMAINS[0])};
  const n = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();
  const shown = (e) => {
    for (let x = e; x && x.nodeType === 1; x = x.parentElement || (x.getRootNode && x.getRootNode().host) || null) {
      const cs = (x.ownerDocument.defaultView || window).getComputedStyle(x);
      if (cs.display === "none" || cs.visibility === "hidden" || x.hidden) return false;
    }
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  // Where the page's content may live: the page itself, open shadow roots, and
  // visible same-site frames (Chipply may embed a report in a frame). Never another site's frame.
  const scan = { frames: 0, sameSiteFrames: 0, shadowRoots: 0, frameInfo: [] };
  const roots = (() => {
    const out = [];
    const walk = (doc, depth) => {
      if (!doc || !doc.body) return;
      out.push(doc.body);
      for (const el of doc.body.querySelectorAll("*")) {
        if (el.shadowRoot) { out.push(el.shadowRoot); scan.shadowRoots++; }
        if (/^i?frame$/i.test(el.tagName)) {
          scan.frames++;
          let fd = null; try { fd = el.contentDocument; } catch (_) { fd = null; }
          let host = null; try { host = fd && fd.location ? fd.location.hostname : null; } catch (_) { host = null; }
          const ok = !!(fd && host === HOST && depth < 2 && shown(el));
          // Address of the frame without its query (no tokens), plus its size: tells whether the report lives there.
          let src = ""; try { const u = new URL(el.getAttribute("src") || "about:blank", el.baseURI || location.href); src = u.protocol === "about:" ? "about:blank" : u.hostname + u.pathname; } catch (_) {}
          const r = el.getBoundingClientRect();
          if (scan.frameInfo.length < 6) scan.frameInfo.push({ src, width: r.width, height: r.height, shown: shown(el), readable: ok });
          if (ok) { scan.sameSiteFrames++; walk(fd, depth + 1); }
        }
      }
    };
    walk(document, 0);
    return out;
  })();
  const qa = (sel) => roots.flatMap((r) => Array.from(r.querySelectorAll(sel)));
  const allText = () => roots.map((r) => String((r.innerText ?? r.textContent) || "")).join("\\n");
  // Short visible words on the page (never long text): what the page offers, e.g. a differently worded Export button.
  const words = () => {
    const seen = new Set();
    for (const e of qa("*")) {
      if (/^(script|style|option|td|th)$/i.test(e.tagName) || !shown(e)) continue;
      const t = innermostText(e);
      if (!t || t.length > 30 || /\\d{3,}|@/.test(t)) continue;
      const pointer = (e.ownerDocument.defaultView || window).getComputedStyle(e).cursor === "pointer";
      seen.add((pointer ? "* " : "") + t);
      if (seen.size >= 80) break;
    }
    return Array.from(seen);
  };
  const shape = () => ({ elements: Math.min(99999, qa("*").length), textChars: Math.min(999999, allText().length), frames: scan.frames, sameSiteFrames: scan.sameSiteFrames, shadowRoots: scan.shadowRoots, frameInfo: scan.frameInfo, words: words(),
    // Export-like controls that exist but are hidden or zero-sized (e.g. narrow window, collapsed layout).
    hiddenExport: qa("button,[role=button],a,mat-icon,i,span,div").filter((e) => !shown(e) && (labelsOf(e).includes("export") || innermostText(e) === "export")).length,
    viewport: { width: window.innerWidth, height: window.innerHeight }, ready: document.readyState });
  const ATTRS = ["aria-label", "title", "mattooltip", "ng-reflect-message", "data-original-title", "data-tooltip", "uib-tooltip", "alt"];
  const labelsOf = (e) => ATTRS.map((a) => n(e.getAttribute(a))).filter(Boolean);
  const innermostText = (e) => !Array.from(e.children).some((c) => n(c.textContent) === n(e.textContent)) ? n(e.textContent) : "";
  const targetOf = (e) => e.closest("button,a[href],[role=button],[role=menuitem],[role=option],li") || e;
  const linkProblem = (t, ID) => {
    const a = t.closest("a[href]");
    if (!a) return null;
    let u = null; try { u = new URL(a.getAttribute("href"), a.baseURI || location.href); } catch (_) { return null; }
    if (!/^https?:$/.test(u.protocol)) return /^javascript:/i.test(u.protocol) ? "link-script" : null;
    if (u.hostname !== HOST) return "link-off-site";
    const ev = u.searchParams.get("eventid");
    if (ev !== null && ev !== ID) return "link-other-store";
    return null;
  };
  // Icon-only controls: describe them by their icon's name/class so a stop still says what was there.
  const iconName = (e) => {
    const ic = e.matches("svg,i,mat-icon,[class*=icon]") ? e : e.querySelector("svg,i,mat-icon,[class*=icon]");
    if (!ic) return "";
    const di = n(ic.getAttribute("data-icon"));
    const cls = n(ic.getAttribute("class")).split(" ").filter((c) => /download|export|arrow|mdi-|fa-|icon/.test(c) && c.length < 30);
    return "icon " + (di || cls.slice(0, 2).join(" ") || ic.tagName.toLowerCase());
  };
  const visibleControls = () => qa("button,[role=button],[role=menuitem],a[href],mat-icon,i[class*=fa-],svg[aria-label],[mattooltip],[ng-reflect-message]")
    .filter(shown).slice(0, 200)
    .map((e) => (labelsOf(e)[0] || innermostText(e) || iconName(e) || "").replace(/[^a-z0-9 _-]/g, "").slice(0, 30))
    .filter(Boolean).slice(0, 30);
  const pageStore = (ID) => {
    let ev = null; try { ev = new URL(location.href).searchParams.get("eventid"); } catch (_) {}
    if (ev !== null && ev !== ID) return "page-other-store";
    const ids = (allText().match(/(?:sales\\s*id|sale\\s*id|sale\\s*order)\\s*[:#]?\\s*(\\d{5,7})/gi) || []).map((m) => (m.match(/\\d{5,7}/) || [""])[0]);
    if (ids.some((v) => v !== ID)) return "page-other-store";
    if (ev !== ID && !ids.includes(ID)) return "page-not-this-store";
    return null;
  };
`;

function script(step: string, salesId: string, body: string): string {
  if (!/^\d{5,7}$/.test(salesId)) throw new Error("Sales ID must be 5–7 digits");
  return `${MARK}/*${step}*/(() => {
  const ID = ${JSON.stringify(salesId)};
  ${HELPERS}
  const d = { matches: 0, blocked: null, clicked: false, controls: [], page: null };
  const stop = (why) => Object.assign(d, { blocked: why, controls: visibleControls(), page: shape() });
${body}
})()`;
}

/**
 * Store page → click its one visible menu item whose whole text is exactly the
 * report name ("Data Export" / "Account Summary"). Same rules as the approved
 * Fundraising menu click: page must label exactly this Sales ID.
 */
export function storeMenuItemScript(salesId: string, kind: ReportKind): string {
  const label = REPORT_MENU_LABEL[kind].toLowerCase();
  return script(`menu:${kind}`, salesId, `
  const ids = (String(document.body.innerText ?? document.body.textContent ?? "").match(/sales\\s*id\\s*[:#]?\\s*(\\d{5,7})/gi) || []).map((m) => (m.match(/\\d{5,7}/) || [""])[0]);
  if (ids.length === 0 || ids.some((v) => v !== ID)) return stop("page-not-this-store");
  const LABEL = ${JSON.stringify(label)};
  const hits = Array.from(document.body.querySelectorAll("*")).filter((e) => !/^(script|style)$/i.test(e.tagName) && shown(e)
    && n(e.textContent) === LABEL && !Array.from(e.children).some((c) => n(c.textContent) === LABEL));
  d.matches = hits.length;
  if (hits.length === 0) return stop("no-item");
  if (hits.length > 1) return stop("items-ambiguous");
  const t = hits[0];
  if (t.closest("input,textarea,select,option,label,form button[type=submit]")) return stop("item-is-form-control");
  const lp = linkProblem(t, ID); if (lp) return stop(lp);
  t.click();
  return Object.assign(d, { clicked: true });`);
}

/** Labels / icon names that identify the Data Export page's top-right Export control. */
const EXPORT_LABELS = ["export"];
const DOWNLOAD_ICONS = ["file_download", "download", "get_app", "cloud_download", "save_alt", "ios_share", "picture_as_pdf"];
const ICON_CLASSES = /\b(fa-(download|file-export|cloud-download|cloud-download-alt|file-download|file-pdf)|mdi-(download|download-outline|tray-arrow-down|file-download|file-download-outline|cloud-download|file-export|export)|bi-download|icon-download)\b/;

/**
 * Finds the ONE control to click: by exact label (attribute or own text) or by
 * a download-style icon. More than one candidate stops.
 */
function singleControl(labels: string[], icons: string[], title: string): string {
  return `
  const LABELS = ${JSON.stringify(labels)};
  const ICONS = ${JSON.stringify(icons)};
  const TITLE = ${JSON.stringify(title)};
  const all = qa("*").filter((e) => !/^(script|style|html|body)$/i.test(e.tagName) && shown(e));
  const uniq = (els) => Array.from(new Set(els.map(targetOf)));
  // Every control that matches by label OR by download-style icon counts; more than one stops.
  let targets = uniq(all.filter((e) => labelsOf(e).some((l) => LABELS.includes(l)) || LABELS.includes(innermostText(e))
    || ICONS.includes(innermostText(e)) || ICONS.includes(n(e.getAttribute("data-icon")))
    || ${ICON_CLASSES.toString()}.test(String(e.getAttribute("class") || ""))));
  let where = [];
  if (targets.length === 0) {
    // Chipply's page header shows one unlabeled download-arrow button at the top right,
    // on the same line as the page title (Tyler's screenshots, Dec 14). The site's dark
    // top bar above it has its own icon buttons (settings, help), so only buttons level
    // with the page title count. Accept it only if it is the ONE such button; anything else stops.
    const W = window.innerWidth || 1280;
    const corner = qa("button,[role=button],a[href]").filter((e) => {
      if (!shown(e) || n(e.textContent) || labelsOf(e).length) return false;
      if (!e.querySelector("svg,i,mat-icon,[class*=icon]")) return false;
      const r = e.getBoundingClientRect();
      return r.top < 200 && r.left > W * 0.8;
    });
    const titles = qa("*").filter((e) => !/^(script|style)$/i.test(e.tagName) && shown(e) && innermostText(e) === TITLE)
      .map((e) => e.getBoundingClientRect()).filter((r) => r.top < 200);
    const level = (e) => {
      const r = e.getBoundingClientRect(); const c = r.top + r.height / 2;
      return titles.some((t) => Math.abs(c - (t.top + t.height / 2)) <= Math.max(16, t.height));
    };
    targets = uniq(titles.length ? corner.filter(level) : []);
    where = corner.map((e) => { const r = e.getBoundingClientRect(); return "at y" + Math.round(r.top) + " x" + Math.round(r.left) + (level(e) ? " level" : ""); });
    if (!titles.length && corner.length) where.unshift("no page title " + TITLE + " near top");
  }
  d.matches = targets.length;
  const stopAt = (why) => { stop(why); d.controls = where.concat(d.controls).slice(0, 30); return d; };
  if (targets.length === 0) return stopAt("no-control");
  if (targets.length > 1) return stopAt("controls-ambiguous");
  const t = targets[0];
  if (t.closest("input,textarea,select,option,label,form button[type=submit]")) return stop("control-is-form-control");
  if (t.matches("[disabled],[aria-disabled=true]")) return stop("control-disabled");
  const lp = linkProblem(t, ID); if (lp) return stop(lp);
  const tr = t.getBoundingClientRect();
  d.controls = [(labelsOf(t)[0] || innermostText(t) || iconName(t) || t.tagName.toLowerCase()).replace(/[^a-z0-9 _-]/g, "").slice(0, 30), "at y" + Math.round(tr.top) + " x" + Math.round(tr.left)];
  t.click();
  return Object.assign(d, { clicked: true });`;
}

/** Read-only look at the page (never clicks): used after a click that did not start a download. */
export function pageProbeScript(salesId: string): string {
  return script("probe", salesId, `
  stop("no-control");
  d.blocked = null;
  return d;`);
}

/** Data Export page: click the one top-right "Export" control (opens Chipply's export menu). */
export function exportControlScript(salesId: string): string {
  return script("export_control", salesId, `
  const ps = pageStore(ID); if (ps) return stop(ps);
  if (location.pathname.toLowerCase() !== ${JSON.stringify(DATA_EXPORT_PATH)}) return stop("wrong-page");
  ${singleControl(EXPORT_LABELS, DOWNLOAD_ICONS, "data export")}`);
}

/**
 * An open download menu: click its one visible choice whose whole text is exactly `label`.
 * Data Export's arrow menu offers "All Results" (plus shipping exports, never used);
 * Account Summary's arrow menu offers "Generate PDF" and "Generate CSV" (Tyler's screenshots, Dec 14).
 */
function menuChoiceScript(step: string, salesId: string, label: string, pagePath: string | null): string {
  return script(step, salesId, `
  const ps = pageStore(ID); if (ps) return stop(ps);
  ${pagePath ? `if (location.pathname.toLowerCase() !== ${JSON.stringify(pagePath)}) return stop("wrong-page");` : ""}
  const LABEL = ${JSON.stringify(label)};
  const hits = qa("*").filter((e) => !/^(script|style)$/i.test(e.tagName) && shown(e)
    && n(e.textContent) === LABEL && !Array.from(e.children).some((c) => n(c.textContent) === LABEL));
  const targets = Array.from(new Set(hits.map(targetOf)));
  d.matches = targets.length;
  if (targets.length === 0) return stop("no-choice");
  if (targets.length > 1) return stop("choices-ambiguous");
  const t = targets[0];
  if (t.closest("input,textarea,select,option,label")) return stop("choice-is-form-control");
  const lp = linkProblem(t, ID); if (lp) return stop(lp);
  t.click();
  return Object.assign(d, { clicked: true });`);
}

/** Data Export's open menu: "All Results" only. */
export function allResultsChoiceScript(salesId: string): string {
  return menuChoiceScript("all_results", salesId, "all results", DATA_EXPORT_PATH);
}

/** Account Summary's open menu: "Generate PDF" only (never "Generate CSV"). */
export function generatePdfChoiceScript(salesId: string): string {
  return menuChoiceScript("summary_pdf", salesId, "generate pdf", null);
}

/** Account Summary page: click its one download arrow (opens a menu: Generate PDF / Generate CSV). */
export function summaryDownloadScript(salesId: string): string {
  return script("summary_download", salesId, `
  const ps = pageStore(ID); if (ps) return stop(ps);
  ${singleControl(["download", "download pdf", "export pdf", "save pdf", "pdf", "download report"], DOWNLOAD_ICONS, "account summary")}`);
}

export const DOWNLOAD_STEP_BLOCKS = [
  "page-not-this-store", "page-other-store", "wrong-page", "no-item", "items-ambiguous", "item-is-form-control",
  "no-control", "controls-ambiguous", "control-is-form-control", "control-disabled", "no-choice", "choices-ambiguous",
  "choice-is-form-control", "link-off-site", "link-other-store", "link-script",
] as const;
export interface DownloadStepResult {
  matches: number;
  blocked: (typeof DOWNLOAD_STEP_BLOCKS)[number] | null;
  clicked: boolean;
  /** Short labels of visible controls (lowercase letters, digits, spaces, _ and - only); only filled on a stop. */
  controls: string[];
  /** Page structure counts on a stop (no content): helps tell "still loading" from "inside a frame". */
  page: PageShape | null;
}
export interface PageShape {
  elements: number; textChars: number; frames: number; sameSiteFrames: number; shadowRoots: number;
  /** Each frame's host + path (no query), size, and whether it could be read. */
  frameInfo: Array<{ src: string; width: number; height: number; shown: boolean; readable: boolean }>;
  /** Short visible words; "* " marks clickable-looking ones. Digits runs and emails are never included. */
  words: string[];
  hiddenExport: number;
  viewport: { width: number; height: number };
  ready: string;
}
export function sanitizeDownloadStep(x: unknown): DownloadStepResult {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  const controls = Array.isArray(o.controls) ? o.controls : [];
  return {
    matches: Math.max(0, Math.min(99, Math.floor(Number(o.matches) || 0))),
    blocked: (DOWNLOAD_STEP_BLOCKS as readonly unknown[]).includes(o.blocked) ? (o.blocked as DownloadStepResult["blocked"]) : null,
    clicked: o.clicked === true,
    controls: [...new Set(controls.map(c => String(c).toLowerCase().replace(/[^a-z0-9 _-]/g, "").trim().slice(0, 30)).filter(Boolean))].slice(0, 30),
    page: sanitizeShape(o.page),
  };
}
function sanitizeShape(x: unknown): PageShape | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  const k = (v: unknown, max: number) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
  const frameInfo = (Array.isArray(o.frameInfo) ? o.frameInfo : []).slice(0, 6).map((f: any) => ({
    src: String(f?.src ?? "").toLowerCase().replace(/[^a-z0-9./:_-]/g, "").slice(0, 100),
    width: k(f?.width, 9999), height: k(f?.height, 9999), shown: f?.shown === true, readable: f?.readable === true,
  }));
  const words = [...new Set((Array.isArray(o.words) ? o.words : []).map(w => String(w).toLowerCase().replace(/[^a-z0-9 *_-]/g, "").trim().slice(0, 32)).filter(w => w && !/\d{3,}/.test(w)))].slice(0, 80);
  const vp = (o.viewport ?? {}) as Record<string, unknown>;
  return { hiddenExport: k(o.hiddenExport, 99), viewport: { width: k(vp.width, 9999), height: k(vp.height, 9999) }, ready: ["loading", "interactive", "complete"].includes(String(o.ready)) ? String(o.ready) : "unknown", elements: k(o.elements, 99999), textChars: k(o.textChars, 999999), frames: k(o.frames, 99), sameSiteFrames: k(o.sameSiteFrames, 99), shadowRoots: k(o.shadowRoots, 999), frameInfo, words };
}

const path = (u: string) => { try { return new URL(u).pathname.toLowerCase(); } catch { return ""; } };

/**
 * After a report menu click. Must stay on manage.chipply.com, not be a
 * sign-in/challenge page, label no other Sales ID, and be the expected report
 * page for this exact Sales ID.
 *  - Data Export: path /ng/data-export.html for this Sales ID (eventid in the
 *    address, or a "Sales ID" label on the page).
 *  - Account Summary: a new page for this Sales ID whose text says "Account
 *    Summary" (its address was not shown in the recording).
 * A page that never proves the Sales ID times out and stops the run.
 */
export function checkReportDestination(p: PageRead, salesId: string, fromUrl: string, kind: ReportKind): DestinationCheck {
  const what = REPORT_MENU_LABEL[kind];
  const stop = (s: Stop): DestinationCheck => ({ kind: "stop", stop: s });
  if (!onAllowedHost(p.url)) return stop({ code: "unapproved_redirect", message: `The ${what} menu led outside manage.chipply.com. Stopped without reading it.` });
  if (classify(p) !== "page") return stop({ code: "login_challenge", message: `Chipply asked to sign in or verify after the ${what} menu click. Stopped; it is never bypassed.` });
  const id = eventIdOf(p.url);
  if (id !== null && id !== salesId) return stop({ code: "changed_store", message: `The ${what} menu led to a page for a different Sales ID. Stopped.` });
  const labeled = [...[p.title, ...p.headings, ...p.lines].join("\n").matchAll(new RegExp(SALES_ID_LABEL.source, "gi"))].map(m => m[2]);
  if (labeled.some(v => v !== salesId)) return stop({ code: "changed_store", message: `The ${what} page labels a different Sales ID. Stopped.` });
  if (p.url === fromUrl || path(p.url) === path(fromUrl)) return { kind: "wait" };
  // This exact store: the address's eventid, or (when the address has none) a "Sales ID" label on the page.
  const thisStore = id === salesId || labeled.includes(salesId);
  if (kind === "data_export") {
    if (path(p.url) !== DATA_EXPORT_PATH) return stop({ code: "path_not_verified", message: "The Data Export menu opened a page that is not Chipply's Data Export page. Stopped." });
    return thisStore ? { kind: "verified" } : { kind: "wait" };
  }
  const text = [p.title, ...p.headings, ...p.lines.slice(0, 80)].join("\n");
  return thisStore && /account\s+summary/i.test(text) ? { kind: "verified" } : { kind: "wait" };
}

/** Only the host of a download source is ever kept (never its path or query). */
export function downloadHost(u: unknown): string {
  const s = String(u ?? "");
  if (/^blob:/i.test(s)) return "blob (made in the page)";
  if (/^data:/i.test(s)) return "data (made in the page)";
  try { return new URL(s).hostname.slice(0, 80) || "unknown"; } catch { return "unknown"; }
}
