// Fake-only tests for automatic Chipply report downloads. No network, no browser, no database.
import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync, crc32 } from "node:zlib";
import { JSDOM } from "jsdom";
import {
  allResultsChoiceScript, generatePdfChoiceScript, checkReportDestination, downloadHost, exportControlScript, sanitizeDownloadStep, storeMenuItemScript, summaryDownloadScript,
} from "../src/lib/finance/reportBrowser/chipplyDownloadPage";
import type { PageRead } from "../src/lib/finance/reportBrowser/chipplyReportPage";
import { readZipEntries } from "../src/lib/finance/reportBrowser/zipEntries";
import { createChipplyAutoFetch, crossCheck, watchNeed, type AutoFetchRecord, type WatchRow } from "../src/lib/finance/reportBrowser/chipplyAutoFetch";
import type { ReportDownloadResult } from "../src/lib/finance/reportBrowser/chipplyReportProvider";

const SID = "643571";
const M = "https://manage.chipply.com";

// ── Page scripts against Chipply-shaped markup (jsdom). Click listeners prove what is activated. ──
function run(url: string, body: string, script: string) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: "outside-only", pretendToBeVisual: true, url });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 100, height: 20 }; };
  const clicks: string[] = [];
  w.document.addEventListener("click", (e: any) => clicks.push(e.target.id || e.target.tagName), true);
  const d = sanitizeDownloadStep(JSON.parse(JSON.stringify(w.eval(script))));
  return { d, clicks };
}
const storeBody = (extra = "") => `<div>Sales ID: ${SID}</div><nav><div class="title">Reports</div>
  <a id="as" href="javascript:void(0)">Account Summary</a><span id="fund">Fundraising</span><span id="de"><span>Data Export</span></span></nav>
  <label><input type="checkbox"> Hide Data Export on dashboard</label>${extra}`;

test("store menu script: clicks only the one exact report item, once", () => {
  const de = run(`${M}/ng/store-settings.html?state=z`, storeBody(), storeMenuItemScript(SID, "data_export"));
  assert.equal(de.d.clicked, true); assert.deepEqual(de.clicks, ["SPAN"]);
  const as = run(`${M}/ng/store-settings.html?state=z`, storeBody(), storeMenuItemScript(SID, "account_summary"));
  assert.equal(as.d.blocked, "link-script", "javascript: links are refused"); assert.deepEqual(as.clicks, []);
  const two = run(`${M}/ng/store-settings.html`, storeBody(`<span>Data Export</span>`), storeMenuItemScript(SID, "data_export"));
  assert.equal(two.d.blocked, "items-ambiguous"); assert.deepEqual(two.clicks, []);
  assert.ok(two.d.controls.length > 0, "sanitized control labels returned on a stop");
  const other = run(`${M}/ng/store-settings.html`, storeBody(`<div>Sales ID: 777777</div>`), storeMenuItemScript(SID, "data_export"));
  assert.equal(other.d.blocked, "page-not-this-store"); assert.deepEqual(other.clicks, []);
});

const deBody = (controls: string) => `<h1>Data Export</h1><div class="toolbar">${controls}</div><input id="start" type="date">`;
const DE_URL = `${M}/ng/data-export.html?eventid=${SID}&v=x`;

test("export control script: one Export control (label or icon) is clicked; anything else stops", () => {
  const byLabel = run(DE_URL, deBody(`<button id="exp" aria-label="Export"><mat-icon>more_vert</mat-icon></button><button id="search">Search</button>`), exportControlScript(SID));
  assert.equal(byLabel.d.clicked, true); assert.deepEqual(byLabel.clicks, ["exp"]);
  const byIcon = run(DE_URL, deBody(`<button id="exp"><mat-icon>file_download</mat-icon></button>`), exportControlScript(SID));
  assert.equal(byIcon.d.clicked, true); assert.deepEqual(byIcon.clicks, ["exp"]);
  const two = run(DE_URL, deBody(`<button aria-label="Export">x</button><button title="Export">y</button>`), exportControlScript(SID));
  assert.equal(two.d.blocked, "controls-ambiguous"); assert.deepEqual(two.clicks, []);
  const none = run(DE_URL, deBody(`<button>Search</button>`), exportControlScript(SID));
  assert.equal(none.d.blocked, "no-control"); assert.ok(none.d.controls.includes("search"));
  const wrongStore = run(`${M}/ng/data-export.html?eventid=777777`, deBody(`<button aria-label="Export">x</button>`), exportControlScript(SID));
  assert.equal(wrongStore.d.blocked, "page-other-store"); assert.deepEqual(wrongStore.clicks, []);
  const wrongPage = run(`${M}/ng/fundraising.html?eventid=${SID}`, deBody(`<button aria-label="Export">x</button>`), exportControlScript(SID));
  assert.equal(wrongPage.d.blocked, "wrong-page");
  const offsite = run(DE_URL, deBody(`<a href="https://evil.example/x" aria-label="Export">x</a>`), exportControlScript(SID));
  assert.equal(offsite.d.blocked, "link-off-site"); assert.deepEqual(offsite.clicks, []);
});

test("All Results script: clicks the one menu choice; 'All Results' inside a longer label is not it", () => {
  const ok = run(DE_URL, `<div role="menu"><button id="cur" role="menuitem">Current Page</button><button id="all" role="menuitem"><span>All Results</span></button></div>`, allResultsChoiceScript(SID));
  assert.equal(ok.d.clicked, true); assert.deepEqual(ok.clicks, ["all"]);
  const none = run(DE_URL, `<button>Export All Results now</button>`, allResultsChoiceScript(SID));
  assert.equal(none.d.blocked, "no-choice"); assert.deepEqual(none.clicks, []);
});

test("Account Summary download script: one download icon is clicked; two stop", () => {
  const url = `${M}/ng/account-summary.html?state=a`;
  const body = (icons: string) => `<h2>Full Store Account Summary</h2><div>Sales ID: ${SID}</div>${icons}`;
  const ok = run(url, body(`<button id="dl"><mat-icon>file_download</mat-icon></button><button id="p"><mat-icon>print</mat-icon></button>`), summaryDownloadScript(SID));
  assert.equal(ok.d.clicked, true); assert.deepEqual(ok.clicks, ["dl"]);
  const fa = run(url, body(`<a id="dl" href="#"><i class="fa fa-download"></i></a>`), summaryDownloadScript(SID));
  assert.equal(fa.d.clicked, true); assert.deepEqual(fa.clicks, ["dl"]);
  const two = run(url, body(`<button><mat-icon>file_download</mat-icon></button><button><mat-icon>download</mat-icon></button>`), summaryDownloadScript(SID));
  assert.equal(two.d.blocked, "controls-ambiguous"); assert.deepEqual(two.clicks, []);
  const noId = run(url, `<h2>Account Summary</h2><button><mat-icon>file_download</mat-icon></button>`, summaryDownloadScript(SID));
  assert.equal(noId.d.blocked, "page-not-this-store");
});

test("scripts reject a malformed Sales ID and sanitize hostile output", () => {
  assert.throws(() => exportControlScript("12; alert(1)"));
  const s = sanitizeDownloadStep({ matches: 1e9, blocked: "<script>", clicked: "yes", controls: ["<b>Export</b>", "x".repeat(99)] });
  assert.deepEqual(s, { matches: 99, blocked: null, clicked: false, controls: ["bexportb", "x".repeat(30)], page: null });
  assert.equal(downloadHost("https://files.cdn.com/a/b?sig=1"), "files.cdn.com");
  assert.equal(downloadHost("blob:https://manage.chipply.com/1"), "blob (made in the page)");
});

const pg = (url: string, p: Partial<PageRead> = {}): PageRead => ({ url, title: "", lines: [], headings: [], links: [], passwordFields: 0, challenge: false, ...p });
test("report destinations: exact Sales ID, expected page, no sign-in", () => {
  const from = `${M}/ng/store-settings.html?state=z`;
  assert.equal(checkReportDestination(pg(DE_URL), SID, from, "data_export").kind, "verified");
  assert.equal(checkReportDestination(pg(`${M}/ng/data-export.html?state=q`), SID, from, "data_export").kind, "wait", "no proof of the store yet");
  assert.equal(checkReportDestination(pg(`${M}/ng/data-export.html?state=q`, { lines: [`Sales ID: ${SID}`] }), SID, from, "data_export").kind, "verified");
  assert.equal(checkReportDestination(pg(`${M}/ng/sales.html?eventid=${SID}`), SID, from, "data_export").kind, "stop");
  assert.equal(checkReportDestination(pg(`${M}/ng/data-export.html?eventid=777777`), SID, from, "data_export").kind, "stop");
  assert.equal(checkReportDestination(pg(`https://evil.example/ng/data-export.html?eventid=${SID}`), SID, from, "data_export").kind, "stop");
  assert.equal(checkReportDestination(pg(`${M}/login`, { passwordFields: 1 }), SID, from, "account_summary").kind, "stop");
  assert.equal(checkReportDestination(pg(`${M}/ng/as.html?x=1`, { headings: ["Full Store Account Summary"], lines: [`Sales ID: ${SID}`] }), SID, from, "account_summary").kind, "verified");
  assert.equal(checkReportDestination(pg(`${M}/ng/as.html?x=1`, { lines: [`Sales ID: ${SID}`] }), SID, from, "account_summary").kind, "wait");
  assert.equal(checkReportDestination(pg(from, { lines: [`Sales ID: ${SID}`] }), SID, from, "account_summary").kind, "wait", "still the store page");
});

// ── ZIP reader ──
function zip(files: Array<{ name: string; data: Buffer; deflate?: boolean; flags?: number }>) {
  const parts: Buffer[] = []; const cds: Buffer[] = []; let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name); const body = f.deflate ? deflateRawSync(f.data) : f.data;
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(f.flags ?? 0, 6); l.writeUInt16LE(f.deflate ? 8 : 0, 8); l.writeUInt32LE(crc32(f.data), 14); l.writeUInt32LE(body.length, 18); l.writeUInt32LE(f.data.length, 22); l.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(f.flags ?? 0, 8); c.writeUInt16LE(f.deflate ? 8 : 0, 10); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(f.data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    parts.push(l, name, body); cds.push(c, name); off += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(cds); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}
test("zip reader: stored + deflated entries, basenames only, refuses encrypted/garbage", () => {
  const big = Buffer.from("a,b\n".repeat(5000));
  const out = readZipEntries(zip([{ name: "downloads/../x/Data.csv", data: big, deflate: true }, { name: "s.pdf", data: Buffer.from("%PDF-1") }]));
  assert.deepEqual(out.map(e => e.name), ["Data.csv", "s.pdf"]);
  assert.deepEqual(out[0].data, big);
  assert.throws(() => readZipEntries(zip([{ name: "a", data: Buffer.from("x"), flags: 1 }])), /encrypted/);
  assert.throws(() => readZipEntries(Buffer.from("not a zip at all, definitely not")), /could not be read/);
  assert.deepEqual(readZipEntries(Buffer.alloc(0)), []);
});

// ── Cross-check (production GCCSA figures, 2026-12-14) ──
const summary = (o: Partial<any> = {}): any => ({ salesOrder: SID, storeName: "GCCSA", totalOrders: 32, totalsCents: { Total: 202589 }, fundraisingCents: 31600, orgFeesCents: 0, netTotalCents: 31600, profitCheck: {}, ...o });
const data = (o: Partial<any> = {}): any => ({ salesOrder: SID, storeName: "GCCSA", sourceHash: "h", lines: [], orders: [], safeHeaders: [],
  summary: { lineCount: 40, orderCount: 32, quantity: 50, itemTotalCents: 0, orderTotalCents: 202589, orderComponentsCents: {}, unitComponentsExtendedCents: { Fundraising: 31600 }, ...o } });
test("cross-check: orders, Total and Fundraising must all agree", () => {
  assert.ok(crossCheck(data(), summary()).every(c => c.ok));
  assert.deepEqual(crossCheck(data({ orderCount: 31 }), summary()).filter(c => !c.ok).map(c => c.label), ["Orders"]);
  assert.deepEqual(crossCheck(data(), summary({ totalsCents: {} })).filter(c => !c.ok).map(c => c.label), ["Total"]);
  assert.deepEqual(crossCheck(data({ unitComponentsExtendedCents: { Fundraising: 31599 } }), summary()).filter(c => !c.ok).map(c => c.label), ["Fundraising"]);
  assert.equal(crossCheck(data(), summary({ totalOrders: null }))[0].ok, false);
});

// ── Service ──
const A = "tyler@mintprintworks.com";
function env(o: { dl?: Partial<ReportDownloadResult>; used?: number; summary?: any; data?: any; stores?: Record<string, any>; importFail?: "data" | "summary" } = {}) {
  let saved: AutoFetchRecord | null = null;
  const calls: string[] = []; const imports: Array<{ kind: string; storeId: string; actor: string }> = [];
  const t = { now: new Date("2026-12-16T12:00:00Z") };
  const stores: Record<string, any> = o.stores ?? { st1: { storeId: "st1", salesId: SID, storeName: "GCCSA Fall '26", archived: false } };
  const provider: any = {
    mode: "live",
    async browserTime() { calls.push("time"); return { used: o.used ?? 10, included: 6000, plan: "Developer" }; },
    async createContext() { calls.push("createContext"); return "ctx_1"; },
    async deleteContext(id: string) { calls.push(`deleteContext:${id}`); return { confirmed: true }; },
    async startSignIn(id: string) { calls.push(`startSignIn:${id}`); return { sessionId: "sess_s" }; },
    isSignInOpen: () => true,
    async takeoverLink() { return "https://www.browserbase.com/devtools-fullscreen/x"; },
    async closeSignIn(id: string) { calls.push(`closeSignIn:${id}`); return { ended: true }; },
    async fetchReport() { throw new Error("not used"); },
    async downloadReports(ctx: string, req: any) {
      calls.push(`download:${ctx}:${req.salesId}`);
      return { sessionId: "sess_d", steps: [{ page: "x", note: "y" }], stop: null, diagnostics: [], downloadHosts: ["manage.chipply.com"],
        dataExport: { name: "Data-Export-All-Results.csv", data: Buffer.from("csv") }, accountSummary: { name: "Account Summary.pdf", data: Buffer.from("%PDF-") }, ...o.dl };
    },
  };
  const svc = createChipplyAutoFetch({
    provider, now: () => t.now,
    store: { load: async () => (saved ? structuredClone(saved) : null), save: async (r) => { saved = structuredClone(r); } },
    getStore: async (id) => stores[id] ?? null,
    countSalesId: async (sid) => Object.values(stores).filter((s: any) => s.salesId === sid && !s.archived).length,
    parseSummary: async () => o.summary ?? summary(),
    parseData: async () => o.data ?? data(),
    importData: async (storeId, _p, actor) => { if (o.importFail === "data") throw new Error("db down"); imports.push({ kind: "data", storeId, actor }); },
    importSummary: async (storeId, _b, _n, actor) => { if (o.importFail === "summary") throw new Error("db down"); imports.push({ kind: "summary", storeId, actor }); },
    lock: async (fn) => fn(),
  });
  return { svc, calls, imports, t, provider, saved: () => saved };
}
async function ready(e: ReturnType<typeof env>) {
  await e.svc.setEnabled(A, true);
  const s = await e.svc.startSignIn(A);
  await e.svc.finishSignIn(A);
  return s;
}

test("service: off by default; nothing contacts Browserbase until an admin turns it on and signs in", async () => {
  const e = env();
  const st = await e.svc.status(A);
  assert.equal(st.enabled, false); assert.equal(st.signIn.saved, false);
  await assert.rejects(e.svc.startStore("st1", A), /turned off/);
  await e.svc.setEnabled(A, true);
  await assert.rejects(e.svc.startStore("st1", A), /Sign in to Chipply first/);
  assert.deepEqual(e.calls, []);
});

test("service: sign-in saves for 30 days; link only for the opener and never stored", async () => {
  const e = env();
  await e.svc.setEnabled(A, true);
  const s = await e.svc.startSignIn(A);
  assert.match(s.takeover.url, /^https:\/\/www\.browserbase\.com\//);
  await assert.rejects(e.svc.reissueLink("other@mintprintworks.com"), /Only the admin/);
  await assert.rejects(e.svc.finishSignIn("other@mintprintworks.com"), /Only the admin/);
  const st = await e.svc.finishSignIn(A);
  assert.equal(st.signIn.saved, true); assert.equal(st.signIn.expiresAt, "2027-01-15T12:00:00.000Z");
  assert.doesNotMatch(JSON.stringify(e.saved()), /devtools|browserbase\.com/);
  e.t.now = new Date("2027-01-16T12:00:00Z");
  assert.equal((await e.svc.status(A)).signIn.saved, false);
  await assert.rejects(e.svc.startStore("st1", A), /expired/);
});

test("service: store button downloads, cross-checks and imports both reports as the clicking admin", async () => {
  const e = env();
  await ready(e);
  const run = await e.svc.startStore("st1", A);
  assert.equal(run.state, "running");
  await e.svc.idle();
  const [done] = await e.svc.storeRuns("st1");
  assert.equal(done.state, "imported", done.message);
  assert.match(done.message, /32 orders, Fundraising \$316\.00/);
  assert.deepEqual(e.imports.map(i => i.kind), ["data", "summary"]);
  assert.ok(e.imports.every(i => i.actor === `chipply-auto-fetch:${A}`));
  assert.ok(e.calls.includes(`download:ctx_1:${SID}`));
  assert.ok(done.crossCheck.every(c => c.ok));
});

test("service: any disagreement or wrong Sales ID imports nothing", async () => {
  for (const [o, re] of [
    [{ data: data({ orderTotalCents: 1 }) }, /disagree on Total/],
    [{ summary: summary({ salesOrder: "777777" }) }, /Account Summary is for Sales ID 777777/],
    [{ data: { ...data(), salesOrder: "777777" } }, /Data Export is for Sales ID 777777/],
    [{ dl: { stop: { code: "login_challenge", message: "Chipply asked to sign in." }, dataExport: null, accountSummary: null } }, /Sign in to Chipply again/],
    [{ dl: { accountSummary: null } }, /not downloaded/],
  ] as const) {
    const e = env(o as any);
    await ready(e);
    await e.svc.startStore("st1", A); await e.svc.idle();
    const [r] = await e.svc.storeRuns("st1");
    assert.equal(r.state, "stopped"); assert.match(r.message, re);
    assert.deepEqual(e.imports, []);
  }
});

test("service: one run at a time, unknown/ambiguous stores refused, browser time protected", async () => {
  const e = env({ stores: { st1: { storeId: "st1", salesId: SID, storeName: "A", archived: false }, st2: { storeId: "st2", salesId: SID, storeName: "B", archived: false }, st3: { storeId: "st3", salesId: null, storeName: "C", archived: false } } });
  await ready(e);
  await assert.rejects(e.svc.startStore("st1", A), /More than one Hub store/);
  await assert.rejects(e.svc.startStore("st3", A), /no Chipply Sales ID/);
  await assert.rejects(e.svc.startStore("nope", A), /not found/);
  const low = env({ used: 5990 });
  await low.svc.setEnabled(A, true);
  await assert.rejects(low.svc.startSignIn(A), /no overage/);
  const one = env();
  await ready(one);
  await one.svc.startStore("st1", A);
  await assert.rejects(one.svc.startStore("st1", A), /Another Chipply download/);
  await one.svc.idle();
});

test("service: a partial import failure is reported honestly", async () => {
  const e = env({ importFail: "summary" });
  await ready(e);
  await e.svc.startStore("st1", A); await e.svc.idle();
  const [r] = await e.svc.storeRuns("st1");
  assert.equal(r.state, "failed"); assert.match(r.message, /Data Export was imported, but the Account Summary could not be/);
});

test("service: turning off deletes the saved sign-in", async () => {
  const e = env();
  await ready(e);
  await e.svc.setEnabled(A, false);
  assert.ok(e.calls.includes("deleteContext:ctx_1"));
  assert.equal(e.saved()!.context, null);
});

test("weekly: skipped when off or signed out; runs due stores once per slot, capped", async () => {
  const off = env();
  const w0 = await off.svc.runWeekly("2026-12-16", async () => ["st1"]);
  assert.equal(w0.skippedReason, "Automatic downloads are turned off"); assert.deepEqual(off.calls, []);
  const stores: Record<string, any> = {};
  for (let i = 0; i < 12; i++) stores[`s${i}`] = { storeId: `s${i}`, salesId: String(600000 + i), storeName: `S${i}`, archived: false };
  const e = env({ stores, summary: undefined });
  await ready(e);
  let n = 0;
  const w = await e.svc.runWeekly("2026-12-16", async () => { n++; return Object.keys(stores); });
  assert.equal(w.picked, 10); assert.equal(e.calls.filter(c => c.startsWith("download:")).length, 10);
  // Sales ID differs from the parsed fixture, so every run stops safely without importing.
  assert.equal(w.stopped, 10); assert.deepEqual(e.imports, []);
  const again = await e.svc.runWeekly("2026-12-16", async () => { n++; return []; });
  assert.equal(again.picked, 10); assert.equal(n, 1, "the same slot never runs twice");
});

test("weekly: a sign-in page stops the rest of the run", async () => {
  const stores: Record<string, any> = { a: { storeId: "a", salesId: SID, storeName: "A", archived: false }, b: { storeId: "b", salesId: "600001", storeName: "B", archived: false } };
  const e = env({ stores, dl: { stop: { code: "login_challenge", message: "Chipply asked to sign in." }, dataExport: null, accountSummary: null } });
  await ready(e);
  const w = await e.svc.runWeekly("2026-12-16", async () => ["a", "b"]);
  assert.equal(e.calls.filter(c => c.startsWith("download:")).length, 1);
  assert.equal(w.imported, 0);
});

test("export control inside a same-site frame is found; another site's frame is never read", () => {
  const dom = new JSDOM(`<!doctype html><body><h1>Data Export</h1><iframe id="f" src="about:blank"></iframe></body>`, { runScripts: "outside-only", pretendToBeVisual: true, url: DE_URL });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 100, height: 20 }; };
  const fd = w.document.getElementById("f").contentDocument;
  fd.body.innerHTML = `<button id="exp" aria-label="Export">x</button>`;
  // about:blank inherits no host, so it is treated as another site: nothing found, nothing clicked, shape reported.
  const clicks: string[] = [];
  fd.addEventListener("click", (e: any) => clicks.push(e.target.id), true);
  const d = sanitizeDownloadStep(JSON.parse(JSON.stringify(w.eval(exportControlScript(SID)))));
  assert.equal(d.blocked, "no-control"); assert.deepEqual(clicks, []);
  assert.equal(d.page?.frames, 1); assert.equal(d.page?.sameSiteFrames, 0);
});

test("export control inside an open shadow root is found and clicked once", () => {
  const dom = new JSDOM(`<!doctype html><body><h1>Data Export</h1><div id="host"></div></body>`, { runScripts: "outside-only", pretendToBeVisual: true, url: DE_URL });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 100, height: 20 }; };
  const root = w.document.getElementById("host").attachShadow({ mode: "open" });
  root.innerHTML = `<button id="exp" aria-label="Export">x</button>`;
  const clicks: string[] = [];
  root.addEventListener("click", (e: any) => clicks.push(e.target.id), true);
  const d = sanitizeDownloadStep(JSON.parse(JSON.stringify(w.eval(exportControlScript(SID)))));
  assert.equal(d.clicked, true, JSON.stringify(d)); assert.deepEqual(clicks, ["exp"]);
});

test("stop diagnostics: frame address without query, sizes, and short words; no long text or numbers", () => {
  const r = run(DE_URL, `<h1>Data Export</h1><iframe src="https://reports.example.com/x/export.aspx?token=SECRET"></iframe>
    <div style="cursor:pointer">Export Data</div><button style="display:none">Export</button><p>Customer note with order 123456 and lots of words beyond thirty characters here</p>`, exportControlScript(SID));
  assert.equal(r.d.blocked, "no-control"); assert.deepEqual(r.clicks, []);
  const f = r.d.page!.frameInfo[0];
  assert.equal(f.src, "reports.example.com/x/export.aspx"); assert.equal(f.readable, false);
  assert.ok(r.d.page!.words.includes("* export data"), JSON.stringify(r.d.page!.words));
  assert.equal(r.d.page!.hiddenExport, 1);
  assert.ok(!JSON.stringify(r.d.page).includes("secret") && !JSON.stringify(r.d.page).includes("123456"));
});

// Chipply's real Data Export header (Tyler's screenshots): one unlabeled download-arrow button at the top right.
function runAt(url: string, body: string, script: string, rects: Record<string, { top: number; left: number }>) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: "outside-only", pretendToBeVisual: true, url });
  const w = dom.window as any;
  Object.defineProperty(w, "innerWidth", { value: 1280 });
  w.HTMLElement.prototype.getBoundingClientRect = function () { const p = rects[this.id] ?? { top: 300, left: 300 }; return { width: 24, height: 24, ...p }; };
  w.SVGElement.prototype.getBoundingClientRect = function () { return { width: 16, height: 16, top: 0, left: 0 }; };
  const clicks: string[] = [];
  w.document.addEventListener("click", (e: any) => clicks.push(e.target.id || e.target.tagName), true);
  return { d: sanitizeDownloadStep(JSON.parse(JSON.stringify(w.eval(script)))), clicks };
}
const header = (btns: string) => `<h1 id="title">Data Export</h1>${btns}<label>Order Start Date</label><input id="d1"><button id="nav" style="">Dashboard</button>`;

test("export control: the one unlabeled top-right icon button is clicked; two such buttons or one elsewhere stop", () => {
  // Real layout: dark top bar (gear, help) at y≈5, then the page title row "Data Export" with the arrow at y≈60.
  const real = runAt(DE_URL, `<header><button id="gear"><i class="v-icon"></i></button><button id="help"><i class="v-icon"></i></button></header>
    <h1 id="title">Data Export</h1><button id="dl"><i class="v-icon black-icon"></i></button><button id="nav">Dashboard</button>`,
    exportControlScript(SID), { gear: { top: 4, left: 1200 }, help: { top: 4, left: 1230 }, title: { top: 58, left: 10 }, dl: { top: 58, left: 1250 } });
  assert.equal(real.d.clicked, true, JSON.stringify(real.d)); assert.deepEqual(real.clicks, ["dl"]);
  const one = runAt(DE_URL, header(`<button id="dl"><svg><path d="M0"/></svg></button>`), exportControlScript(SID), { title: { top: 30, left: 10 }, dl: { top: 30, left: 1240 } });
  assert.equal(one.d.clicked, true, JSON.stringify(one.d)); assert.deepEqual(one.clicks, ["dl"]);
  const two = runAt(DE_URL, header(`<button id="dl"><svg></svg></button><button id="x"><svg></svg></button>`), exportControlScript(SID), { title: { top: 30, left: 10 }, dl: { top: 30, left: 1240 }, x: { top: 30, left: 1200 } });
  assert.equal(two.d.blocked, "controls-ambiguous"); assert.deepEqual(two.clicks, []);
  const low = runAt(DE_URL, header(`<button id="dl"><svg></svg></button>`), exportControlScript(SID), { dl: { top: 600, left: 1240 } });
  assert.equal(low.d.blocked, "no-control"); assert.deepEqual(low.clicks, []);
  assert.ok(low.d.controls.some(c => c.startsWith("icon")), JSON.stringify(low.d.controls));
  const mdi = runAt(DE_URL, header(`<button id="dl"><i class="v-icon mdi mdi-download"></i></button>`), exportControlScript(SID), { dl: { top: 600, left: 100 } });
  assert.equal(mdi.d.clicked, true); assert.deepEqual(mdi.clicks, ["dl"]);
});

test("all results: menu item with a download icon plus the words is clicked once", () => {
  const r = run(DE_URL, deBody(`<div role="menu"><div role="menuitem" id="ar"><i class="mdi mdi-download"></i><span>All Results</span></div><div role="menuitem"><i class="mdi mdi-download"></i><span>Shipping Results</span></div></div>`), allResultsChoiceScript(SID));
  assert.equal(r.d.clicked, true); assert.equal(r.clicks.length, 1);
});

test("account summary menu: only \"Generate PDF\" is chosen, never \"Generate CSV\"", () => {
  const AS_URL = `${M}/ng/accounting-summary.html?eventid=${SID}&v=x`;
  const menu = `<div>Sales Order:${SID}</div><div role="menu"><div role="menuitem" id="pdf"><span>Generate PDF</span></div><div role="menuitem" id="csv"><span>Generate CSV</span></div></div>`;
  const r = run(AS_URL, menu, generatePdfChoiceScript(SID));
  assert.equal(r.d.clicked, true, JSON.stringify(r.d)); assert.deepEqual(r.clicks, ["pdf"]);
  const none = run(AS_URL, `<div role="menu"><div role="menuitem">Generate CSV</div></div>`, generatePdfChoiceScript(SID));
  assert.equal(none.d.blocked, "no-choice"); assert.deepEqual(none.clicks, []);
  const two = run(AS_URL, menu + `<span>Generate PDF</span>`, generatePdfChoiceScript(SID));
  assert.equal(two.d.blocked, "choices-ambiguous"); assert.deepEqual(two.clicks, []);
});

// ── Close-email watch ──
const row = (o: Partial<WatchRow> = {}): WatchRow => ({ storeId: "st1", storeName: "GCCSA Fall '26", salesId: SID, lastCloseEmailAt: "2026-12-15T12:00:00.000Z",
  dataAt: null, statusCounts: null, summaryAt: null, ...o });
const done = { Status: { Complete: 32 }, "Production Status": { Complete: 32 } };

test("watch need: missing reports, open orders and a newer close email keep a store watched", () => {
  assert.equal(watchNeed(row(), undefined), "No Data Export yet");
  assert.equal(watchNeed(row({ dataAt: "2026-12-15T13:00:00Z" }), undefined), "No Account Summary yet");
  assert.equal(watchNeed(row({ dataAt: "2026-12-15T13:00:00Z", summaryAt: "2026-12-15T13:00:00Z", statusCounts: { Status: { Complete: 30, Processing: 2 } } }), undefined), "2 of 32 orders not Complete yet");
  assert.equal(watchNeed(row({ dataAt: "2026-12-15T13:00:00Z", summaryAt: "2026-12-15T13:00:00Z", statusCounts: done }), undefined), null);
  const reclosed = row({ dataAt: "2026-12-10T13:00:00Z", summaryAt: "2026-12-10T13:00:00Z", statusCounts: done });
  assert.equal(watchNeed(reclosed, undefined), "Store closed again after the last download");
  // Unchanged files after the new close email: a successful download since the email settles it.
  assert.equal(watchNeed(reclosed, { tries: 1, lastTryAt: "2026-12-15T14:00:00Z", lastResult: "ok", lastImportedAt: "2026-12-15T14:00:00Z" }), null);
});

test("watch: downloads soon after the close email, retries about daily, capped; skipped when off", async () => {
  const off = env();
  const w0 = await off.svc.runWatch("2026-12-16", async () => [row()]);
  assert.equal(w0.skippedReason, "Automatic downloads are turned off"); assert.deepEqual(off.calls, []);
  assert.equal(w0.list.length, 1, "the watch list is still shown");

  const e = env();
  await ready(e);
  let state = row();
  const w1 = await e.svc.runWatch("2026-12-16", async () => [state]);
  assert.equal(w1.started, 1); assert.equal(e.calls.filter(c => c.startsWith("download:")).length, 1);
  assert.deepEqual(e.imports.map(i => i.kind), ["data", "summary"]);
  // Imported, but orders are still open: one hour later it is NOT retried.
  state = row({ dataAt: "2026-12-16T12:00:00Z", summaryAt: "2026-12-16T12:00:00Z", statusCounts: { Status: { Complete: 1, Processing: 31 } } });
  e.t.now = new Date("2026-12-16T13:00:00Z");
  const w2 = await e.svc.runWatch("2026-12-16", async () => [state]);
  assert.equal(w2.started, 1); assert.equal(w2.list[0].reason, "31 of 32 orders not Complete yet");
  // The next day it is retried; once Complete it leaves the list.
  e.t.now = new Date("2026-12-17T12:00:00Z");
  const w3 = await e.svc.runWatch("2026-12-17", async () => [state]);
  assert.equal(w3.started, 1); assert.equal(e.calls.filter(c => c.startsWith("download:")).length, 2);
  const w4 = await e.svc.runWatch("2026-12-17", async () => [row({ dataAt: "2026-12-17T12:00:00Z", summaryAt: "2026-12-17T12:00:00Z", statusCounts: done })]);
  assert.equal(w4.list.length, 0);
  // Older than the watch window: ignored.
  e.t.now = new Date("2027-03-01T12:00:00Z");
  const w5 = await e.svc.runWatch("2027-03-01", async () => [row()]);
  assert.equal(w5.list.length, 0); assert.equal(e.calls.filter(c => c.startsWith("download:")).length, 2);
});

test("watch: per-check and daily caps; a sign-in page stops the rest", async () => {
  const stores: Record<string, any> = {}; const rows: WatchRow[] = [];
  for (let i = 0; i < 12; i++) { stores[`s${i}`] = { storeId: `s${i}`, salesId: String(600000 + i), storeName: `S${i}`, archived: false }; rows.push(row({ storeId: `s${i}`, salesId: String(600000 + i), storeName: `S${i}` })); }
  const e = env({ stores });
  await ready(e);
  const a = await e.svc.runWatch("2026-12-16", async () => rows);
  assert.equal(a.started, 3, "at most 3 per hourly check");
  for (let h = 1; h < 6; h++) { e.t.now = new Date(Date.parse("2026-12-16T12:00:00Z") + h * 3_600_000); await e.svc.runWatch("2026-12-16", async () => rows); }
  const last = await e.svc.runWatch("2026-12-16", async () => rows);
  assert.equal(last.started, 10); assert.match(last.skippedReason ?? "", /Daily limit/);
  assert.equal(e.calls.filter(c => c.startsWith("download:")).length, 10);

  const s = env({ stores, dl: { stop: { code: "login_challenge", message: "Chipply asked to sign in." }, dataExport: null, accountSummary: null } });
  await ready(s);
  const w = await s.svc.runWatch("2026-12-16", async () => rows);
  assert.equal(s.calls.filter(c => c.startsWith("download:")).length, 1); assert.match(w.skippedReason ?? "", /sign in again/);
});

test('bulk download waits for both imports and refuses changed Sales ID',async()=>{
 const e=env();await ready(e);
 await assert.rejects(e.svc.runQueued('st1',A,'123456'),/Sales ID changed/);
 assert.equal((await e.svc.runQueued('st1',A,SID)).state,'imported');
 assert.deepEqual(e.imports.map(i=>i.kind),['data','summary']);
});

test('refresh stages only after a complete pair and reports a skipped stage separately', async()=>{
  for (const mode of ['success','holds','locked','summary','data']) {
    const e=env({importFail: mode==='data'||mode==='summary'?mode:undefined});
    await ready(e);
    let called=0;
    await e.svc.startStore('st1',A,{salesId:SID,stage:async id=>{
      called++; assert.equal(id,SID); assert.deepEqual(e.imports.map(i=>i.kind),['data','summary']);
      if(mode==='locked') throw new Error('locked');
      return mode==='holds'?1:0;
    }});
    await e.svc.idle();
    const [done]=await e.svc.storeRuns('st1');
    if(mode==='summary'||mode==='data') {assert.equal(called,0);assert.equal(done.state,'failed');}
    else {assert.equal(called,1);assert.equal(done.state,'imported');assert.equal(done.restage,mode==='success'?'staged':mode==='holds'?'held':'skipped');}
  }
});

test('automatic sign-in: lost socket cannot be saved, safely cancel and retry', async () => {
  const e = env(); await e.svc.setEnabled(A,true);
  const first = await e.svc.startSignIn(A);
  const expiry = first.status.signIn.openExpiresAt;
  assert.equal(expiry, '2026-12-16T12:10:00.000Z');
  assert.equal(first.takeover.expiresAt,'2026-12-16T12:05:00.000Z');
  e.provider.isSignInOpen = () => false;
  assert.ok((await e.svc.status(A)).signIn.disconnected);
  await assert.rejects(e.svc.reissueLink(A),/disconnected/);
  await assert.rejects(e.svc.finishSignIn(A),/disconnected/);
  await assert.rejects(e.svc.cancelSignIn('other',expiry),/Only the admin/);
  const state=await e.svc.cancelSignIn(A,expiry);
  assert.ok(state.enabled && !state.signIn.open && !state.signIn.saved);
  e.provider.isSignInOpen = () => true;
  e.t.now = new Date('2026-12-16T12:01:00Z');
  await e.svc.startSignIn(A);
  await assert.rejects(e.svc.cancelSignIn(A,expiry),/changed/);
  await e.svc.finishSignIn(A);
  await assert.rejects(e.svc.cancelSignIn(A,expiry),/changed/);
  assert.ok((await e.svc.status(A)).signIn.saved);
});
