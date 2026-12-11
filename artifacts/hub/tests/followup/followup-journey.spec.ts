import { test, expect, type Browser, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { MockCorrections, JOBS, RUN_ID } from "./mock-server";

const BASE = "http://localhost:5181/";
const EVIDENCE = "/tmp/autoprint-followup";
const [J1, J2, J3] = JOBS.map(j => j.jobId);

async function shot(page: Page, name: string) {
  await mkdir(EVIDENCE, { recursive: true });
  await page.screenshot({ path: `${EVIDENCE}/${name}.png`, fullPage: true });
}
async function admin(browser: Browser, mock: MockCorrections, name: string, blocked: string[], role = "admin") {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await mock.attach(context, name, role, blocked);
  const page = await context.newPage();
  await page.goto(BASE);
  return page;
}
async function open(page: Page) {
  await page.getByTestId(`button-followup-toggle-${RUN_ID}`).click();
  await expect(page.getByTestId(`row-followup-${J1}`).first()).toBeVisible();
}
async function previewJobs(page: Page, ids: string[]) {
  for (const id of ids) await page.getByTestId(`checkbox-followup-${id}`).check();
  await page.getByTestId("button-followup-preview").click();
  await expect(page.getByTestId("panel-followup-preview")).toBeVisible();
}
const historyRow = (page: Page, mock: MockCorrections, index = 0) =>
  page.getByTestId(`row-followup-history-${[...mock.previews.values()].sort((a, b) => b.updatedAt - a.updatedAt)[index].previewId}`);

test("select, preview and confirm a batch with partial outcomes; history survives reload", async ({ browser }) => {
  const mock = new MockCorrections(); const blocked: string[] = [];
  const page = await admin(browser, mock, "admin-a", blocked);
  await open(page);
  await expect(page.getByText("0 of 3 selected (max 20)")).toBeVisible();
  await previewJobs(page, [J1, J2, J3]);
  const preview = page.getByTestId("panel-followup-preview");
  await expect(preview.getByTestId("status-followup-ready")).toHaveCount(2);
  await expect(preview.getByTestId("status-followup-blocked")).toHaveCount(1);
  await expect(preview).toContainText("Live invoice identity could not be verified.");
  await expect(page.getByTestId("text-followup-statement")).toContainText("No printing will happen");
  await expect(page.getByTestId("text-followup-statement")).toContainText("2 ready invoices");
  expect(mock.writes).toEqual({ category: 0, status: 0 });
  await shot(page, "1-batch-preview");

  await page.getByTestId("button-followup-confirm").click();
  const result = page.getByTestId("panel-followup-result");
  await expect(result).toBeVisible();
  await expect(result.getByTestId(`row-followup-${J1}`)).toContainText("status queued");
  await expect(result.getByTestId(`row-followup-${J2}`)).toContainText("review required");
  await expect(result.getByTestId(`row-followup-${J2}`)).toContainText("Status change withheld");
  await expect(result.getByTestId(`row-followup-${J3}`)).toContainText("blocked");
  await expect(result.getByTestId("status-followup-review_required").first()).toBeVisible();
  await expect(page.getByTestId("panel-followup-preview")).toHaveCount(0);
  await shot(page, "2-batch-result");

  await page.reload();
  await open(page);
  const h = historyRow(page, mock);
  await expect(h.getByTestId(`row-followup-${J1}`)).toContainText("updated");
  await expect(h.getByTestId(`row-followup-${J2}`)).toContainText("review required");
  await expect(h.getByTestId(`row-followup-${J3}`)).toContainText("blocked");
  await expect(page.getByTestId(`button-followup-resolve-${J2}`)).toBeVisible();
  await expect(page.getByTestId("panel-followup-result")).toHaveCount(0);
  await shot(page, "3-history-after-reload");
  expect(mock.writes).toEqual({ category: 2, status: 1 });
  expect(blocked).toEqual([]);
});

test("simultaneous admins: the second confirmation is blocked by the first admin's hold", async ({ browser }) => {
  const mock = new MockCorrections(); mock.unknownCategory.clear(); mock.statusJobRunning = true; const blocked: string[] = [];
  const a = await admin(browser, mock, "admin-a", blocked);
  const b = await admin(browser, mock, "admin-b", blocked);
  await open(a); await open(b);
  await previewJobs(a, [J1]); await previewJobs(b, [J1]);
  await expect(b.getByTestId("panel-followup-preview")).toContainText("by admin-b@example.invalid");
  await a.getByTestId("button-followup-confirm").click();
  await expect(a.getByTestId("panel-followup-result")).toContainText("status queued");
  await b.getByTestId("button-followup-confirm").click();
  const result = b.getByTestId("panel-followup-result");
  await expect(result.getByTestId(`row-followup-${J1}`)).toContainText("blocked");
  await expect(result).toContainText("Another correction is active or unresolved");
  await expect(result.getByTestId("status-followup-review_required")).toBeVisible();
  await shot(b, "4-second-admin-blocked");
  expect(mock.writes).toEqual({ category: 1, status: 1 });
  // Once the first admin's status job finishes, its lock is released, but the
  // second admin's stale preview still cannot apply: the invoice has changed.
  mock.statusJobRunning = false;
  await a.reload(); await open(a); // History refresh reconciles the finished status job.
  await expect(historyRow(a, mock).getByTestId(`row-followup-${J1}`).first()).toBeVisible();
  await previewJobs(a, [J1]);
  await b.reload(); await open(b);
  await previewJobs(b, [J1]);
  await expect(b.getByTestId("panel-followup-preview").getByTestId("status-followup-ready")).toBeVisible();
  await a.getByTestId("button-followup-confirm").click();
  await expect(a.getByTestId("panel-followup-result")).toContainText("status queued");
  await b.getByTestId("button-followup-confirm").click();
  await expect(b.getByTestId("panel-followup-result")).toContainText(/Another correction is active|changed since preview/);
  expect(mock.writes).toEqual({ category: 2, status: 2 });
  // Each admin sees the other's attempts after their history refreshes.
  await b.reload(); await open(b);
  await expect(b.getByText("admin-a@example.invalid", { exact: true })).toHaveCount(2);
  await expect(b.getByText("admin-b@example.invalid", { exact: true })).toHaveCount(2);
  expect(new Set(mock.requests.filter(r => r.path.endsWith("/confirm")).map(r => r.actor)))
    .toEqual(new Set(["admin-a@example.invalid", "admin-b@example.invalid"]));
  expect(blocked).toEqual([]);
});

test("an accepted confirmation with a lost response shows an unknown outcome, never a retry", async ({ browser }) => {
  const mock = new MockCorrections(); mock.unknownCategory.clear(); const blocked: string[] = [];
  const page = await admin(browser, mock, "admin-a", blocked);
  await open(page);
  await previewJobs(page, [J1]);
  mock.dropNextConfirmResponse = true;
  await page.getByTestId("button-followup-confirm").click();
  await expect(page.getByTestId("text-followup-error")).toContainText("Confirm outcome unknown");
  await expect(page.getByTestId("text-followup-error")).toContainText("Do not retry blindly");
  await expect(page.getByTestId("button-followup-confirm")).toHaveCount(0);
  // The history refetch reveals what the server actually did.
  await expect(historyRow(page, mock).getByTestId(`row-followup-${J1}`)).toContainText(/status queued|updated/);
  await shot(page, "5-lost-response");
  expect(mock.requests.filter(r => r.path.endsWith("/confirm"))).toHaveLength(1);
  expect(mock.writes).toEqual({ category: 1, status: 1 });

  // A stale (expired) preview is rejected with a 409 and no writes.
  await previewJobs(page, [J2]);
  const stale = [...mock.previews.values()].find(p => p.state === "preview")!;
  stale.expiresAt = new Date(Date.now() - 60_000).toISOString();
  await page.getByTestId("button-followup-confirm").click();
  await expect(page.getByTestId("text-followup-error")).toContainText("This preview is stale, already used, or needs review");
  await expect(page.getByTestId("panel-followup-preview")).toHaveCount(0);
  expect(mock.writes).toEqual({ category: 1, status: 1 });
  expect(blocked).toEqual([]);
});

test("a held invoice is resolved from history after reload by another admin", async ({ browser }) => {
  const mock = new MockCorrections(); const blocked: string[] = [];
  const a = await admin(browser, mock, "admin-a", blocked);
  await open(a); await previewJobs(a, [J2]);
  await a.getByTestId("button-followup-confirm").click();
  await expect(a.getByTestId("panel-followup-result")).toContainText("review required");
  const held = [...mock.previews.values()][0].previewId;

  const b = await admin(browser, mock, "admin-b", blocked);
  await open(b);
  await previewJobs(b, [J2]);
  await expect(b.getByTestId("panel-followup-preview")).toContainText("Use Review & Resolve");
  await expect(b.getByTestId("button-followup-confirm")).toBeDisabled();
  await b.getByTestId("button-followup-cancel").click();

  await b.getByTestId(`button-followup-resolve-${J2}`).click();
  const recovery = b.getByTestId("panel-followup-preview");
  await expect(recovery).toContainText("Recovery review");
  await expect(recovery).toContainText("Confirmed · Line");
  await shot(b, "6-recovery-preview");
  const before = { ...mock.writes };
  await b.getByTestId("button-followup-confirm").click();
  await expect(b.getByTestId("panel-followup-result")).toContainText("status queued");
  await b.reload(); await open(b);
  await expect(b.getByTestId(`row-followup-history-${held}`)).toContainText("continued in recovery");
  await expect(b.getByTestId(`button-followup-resolve-${J2}`)).toHaveCount(0);
  await shot(b, "7-resolved-history");
  expect(mock.writes.status).toBe(before.status + 1);
  expect(blocked).toEqual([]);
});

test("staff and managers never see the panel or call correction endpoints", async ({ browser }) => {
  for (const role of ["staff", "manager"]) {
    const mock = new MockCorrections(); const blocked: string[] = [];
    const page = await admin(browser, mock, "admin-a", blocked, role);
    await expect(page.locator("#root")).toBeAttached();
    await page.waitForTimeout(500);
    await expect(page.getByTestId(`panel-followup-${RUN_ID}`)).toHaveCount(0);
    expect(mock.requests).toEqual([]);
  }
});
