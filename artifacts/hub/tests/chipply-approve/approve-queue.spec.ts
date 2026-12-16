import { test, expect, type Browser, type Page, type Locator } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { MockChecks, STORES, SELECTABLE, COMPANY, BANK, EXPENSE } from "./mock-server";

const BASE = "http://localhost:5182/";
const EVIDENCE = "/tmp/chipply-approve";
const id = (k: keyof typeof STORES) => STORES[k].id;
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" });
const money = (v: string) => Number(v).toLocaleString("en-US", { style: "currency", currency: "USD" });

async function shot(page: Page, name: string) {
  await mkdir(EVIDENCE, { recursive: true });
  await page.screenshot({ path: `${EVIDENCE}/${name}.png`, fullPage: true });
}
async function open(browser: Browser, mock: MockChecks, blocked: string[], viewport: { width: number; height: number }, role = "admin") {
  const context = await browser.newContext({ viewport });
  await mock.attach(context, blocked, "admin-a", role);
  const page = await context.newPage();
  await page.goto(BASE);
  return page;
}
/** The table (desktop) and stacked cards (phone) share test ids; only one is visible per width. */
const visible = (page: Page, testId: string): Locator => page.locator(`[data-testid="${testId}"]:visible`);
const prepareResponse = (page: Page) => page.waitForResponse(r => r.url().endsWith("/api/finance/chipply-checks/batches/approval") && r.request().method() === "POST");

async function expectDialogMatches(page: Page, conf: { companyName: string; bankAccountName: string; expenseAccountName: string; totalAmount: string; expiresAt: string;
  newVendorCount: number; items: { storeId: string; storeName: string; payeeName: string; printOnCheckName: string; amount: string; vendor: { kind: string; displayName: string } }[];
  excluded: { storeId: string; storeName: string; reason: string }[] }) {
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`Approve and queue ${conf.items.length} checks (${money(conf.totalAmount)}) in the QuickBooks sandbox?`);
  const panel = page.getByTestId("panel-batch-confirmation");
  for (const v of [conf.companyName, conf.bankAccountName, conf.expenseAccountName]) await expect(panel).toContainText(v);
  await expect(page.getByTestId("text-new-vendors")).toContainText(`${conf.newVendorCount} new vendor${conf.newVendorCount === 1 ? "" : "s"} will be created`);
  for (const i of conf.items) {
    const li = page.getByTestId(`confirm-item-${i.storeId}`);
    await expect(li).toContainText(i.payeeName);
    await expect(li).toContainText(money(i.amount));
    await expect(li).toContainText(i.storeName);
    if (i.printOnCheckName !== i.payeeName) await expect(li).toContainText(`Printed name: ${i.printOnCheckName}`);
    await expect(page.getByTestId(`badge-new-vendor-${i.storeId}`)).toHaveCount(i.vendor.kind === "create" ? 1 : 0);
    if (i.vendor.kind !== "create") await expect(li).toContainText(`Existing vendor “${i.vendor.displayName}”`);
  }
  await expect(dialog.locator("[data-testid^=confirm-item-]")).toHaveCount(conf.items.length);
  const excluded = page.getByTestId("panel-batch-excluded");
  for (const x of conf.excluded) { await expect(excluded).toContainText(x.storeName); await expect(excluded).toContainText(x.reason); }
  await expect(dialog).toContainText(`This confirmation expires at ${when(conf.expiresAt)} and works once.`);
  await expect(page.getByTestId("button-confirm-approve-queue")).toHaveText(`Approve & write ${conf.items.length} checks`);
}

test("desktop: defaults, dialog matches the fresh summary, Cancel writes nothing, results and batch history", async ({ browser }) => {
  const mock = new MockChecks(); const blocked: string[] = [];
  const page = await open(browser, mock, blocked, { width: 1366, height: 1000 });
  await expect(page.getByTestId("panel-this-week")).toBeVisible();
  await expect(page.getByText("Sandbox · synthetic stores")).toBeVisible();

  // Every selectable row starts ticked; held, over-limit and already-queued rows have no checkbox.
  for (const k of SELECTABLE) await expect(visible(page, `checkbox-week-${id(k)}`)).toBeChecked();
  for (const k of ["D", "E", "Q"] as const) {
    await expect(visible(page, `row-check-${id(k)}`)).toBeVisible();
    await expect(page.getByTestId(`checkbox-week-${id(k)}`)).toHaveCount(0);
  }
  await expect(visible(page, `row-check-${id("E")}`)).toContainText("Needs attention");
  await expect(visible(page, `row-check-${id("Q")}`)).toContainText("Queued to print");
  await expect(page.getByTestId("checkbox-week-all")).toBeChecked();
  await expect(page.getByTestId("text-selected-total")).toHaveText("6 selected · $2,877.75");
  await expect(page.getByTestId("button-approve-queue")).toHaveText("Approve & queue 6 checks ($2,877.75)");
  await expect(page.getByTestId("text-needs-attention-count")).toHaveText("2");
  await shot(page, "1-desktop-defaults");

  // Step 1: fresh, read-only summary. The dialog must show exactly what the server returned.
  let resp = prepareResponse(page);
  await page.getByTestId("button-approve-queue").click();
  const conf1 = await (await resp).json();
  expect(mock.prepares[0].items.map(i => i.storeId).sort()).toEqual(SELECTABLE.map(id).sort());
  expect(mock.prepares[0].items.find(i => i.storeId === id("C"))!.draftHash).toBe("hash-C"); // approved row sends its approved hash
  expect(conf1.items).toHaveLength(5);
  expect(conf1.excluded.map((x: { storeId: string }) => x.storeId)).toEqual([id("F")]);
  await expectDialogMatches(page, conf1);
  await expect(page.getByTestId("panel-batch-confirmation")).toContainText(COMPANY);
  await expect(page.getByTestId("panel-batch-confirmation")).toContainText(BANK);
  await expect(page.getByTestId("panel-batch-confirmation")).toContainText(EXPENSE);
  await shot(page, "2-desktop-dialog");

  // Cancel writes nothing and sends no confirmation.
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(mock.writes).toEqual([]);
  expect(mock.requests.filter(r => r.path.endsWith("/confirm"))).toHaveLength(0);
  expect(mock.batches).toHaveLength(0);
  await expect(page.getByTestId("panel-batch-results")).toHaveCount(0);
  await expect(page.getByTestId("text-selected-total")).toHaveText("6 selected · $2,877.75");

  // Step 2: a new fresh summary, then one confirmed execution.
  resp = prepareResponse(page);
  await page.getByTestId("button-approve-queue").click();
  const conf2 = await (await resp).json();
  expect(conf2.id).not.toBe(conf1.id);
  await expectDialogMatches(page, conf2);
  await page.getByTestId("button-confirm-approve-queue").click();
  const results = page.getByTestId("panel-batch-results");
  await expect(results).toBeVisible();
  const confirms = mock.requests.filter(r => r.path.endsWith("/batches/approval/confirm"));
  expect(confirms).toHaveLength(1);
  expect((confirms[0].body as { confirmationId: string }).confirmationId).toBe(conf2.id);
  expect(mock.writes.sort()).toEqual(["check:A", "check:B", "check:H", "vendor:B", "vendor:H"]);

  await expect(results.getByTestId(`result-${id("A")}`)).toContainText("Queued");
  await expect(results.getByTestId(`result-${id("A")}`)).toContainText("Check #1001");
  await expect(results.getByTestId(`result-${id("B")}`)).toContainText("Queued");
  await expect(results.getByTestId(`result-${id("B")}`)).toContainText("New vendor 201");
  await expect(results.getByTestId(`result-${id("C")}`)).toContainText("Held — nothing written");
  await expect(results.getByTestId(`result-${id("F")}`)).toContainText("Held — nothing written");
  await expect(results.getByTestId(`result-${id("F")}`)).toContainText("Skipped before confirmation");
  await expect(results.getByTestId(`result-${id("G")}`)).toContainText("Failed — rejected");
  await expect(results.getByTestId(`result-${id("H")}`)).toContainText("Needs reconciliation");
  await expect(results.getByTestId(`result-${id("H")}`)).toContainText("New vendor 202");
  await expect(page.getByText("2 checks queued in the sandbox", { exact: true })).toBeVisible();
  await expect(page.getByText("4 not queued — see the results below.", { exact: true })).toBeVisible();

  // The page refetches: A/B become queued, H needs reconciliation and is no longer selectable.
  await expect(visible(page, `row-check-${id("A")}`)).toContainText("Queued to print");
  await expect(visible(page, `row-check-${id("H")}`)).toContainText("Needs reconciliation");
  await expect(page.getByTestId(`checkbox-week-${id("H")}`)).toHaveCount(0);
  await expect(page.getByTestId(`checkbox-week-${id("A")}`)).toHaveCount(0);
  await expect(page.getByTestId("banner-checks-problem")).toContainText("1 check needs reconciliation");
  await expect(page.getByTestId("text-needs-attention-count")).toHaveText("3");
  await shot(page, "3-desktop-results");

  // Batch history (Admin & setup) shows the same outcomes.
  await page.getByTestId("panel-admin-setup").locator("summary").first().click();
  const batchId = mock.batches[0].id as string;
  expect(batchId).toMatch(/^batch-[a-f0-9]{12}$/);
  const hist = page.getByTestId(`batch-${batchId}`);
  await expect(hist.locator("summary")).toContainText("2 queued, 2 held, 1 failed, 1 need reconcile");
  await hist.locator("summary").click();
  await expect(hist.getByText("Queued — Print Later (confirmed)")).toHaveCount(2);
  await expect(hist.getByText("Held — not submitted")).toHaveCount(2);
  await expect(hist.getByText("Failed — rejected")).toHaveCount(1);
  await expect(hist.getByText("Reconciliation needed")).toHaveCount(1);
  await expect(hist).toContainText("Summary email preview (not sent)");
  await hist.scrollIntoViewIfNeeded();
  await shot(page, "4-desktop-batch-history");

  // A used confirmation cannot run again.
  const replay = await page.evaluate(async (cid) => (await fetch("/api/finance/chipply-checks/batches/approval/confirm", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "replay", confirmationId: cid }) })).status, conf2.id);
  expect(replay).toBe(409);
  expect(mock.writes).toHaveLength(5);
  expect(blocked).toEqual([]);
});

test("phone: unticked row is left out, dialog fits, results and history readable without horizontal scroll", async ({ browser }) => {
  const mock = new MockChecks(); const blocked: string[] = [];
  const page = await open(browser, mock, blocked, { width: 390, height: 844 });
  await expect(visible(page, `card-check-${id("A")}`)).toBeVisible();
  for (const k of SELECTABLE) await expect(visible(page, `checkbox-week-${id(k)}`)).toBeChecked();
  for (const k of ["D", "E", "Q"] as const) await expect(page.getByTestId(`checkbox-week-${id(k)}`)).toHaveCount(0);

  // Untick B: clicking the checkbox must not open the drawer.
  await visible(page, `checkbox-week-${id("B")}`).click();
  await expect(visible(page, `checkbox-week-${id("B")}`)).not.toBeChecked();
  await expect(page.getByTestId("text-selected-total")).toHaveText("5 selected · $1,627.75");
  await shot(page, "5-phone-defaults");

  const resp = prepareResponse(page);
  await page.getByTestId("button-approve-queue").click();
  const conf = await (await resp).json();
  expect(mock.prepares[0].items.map(i => i.storeId)).not.toContain(id("B"));
  expect(conf.newVendorCount).toBe(1);
  await expectDialogMatches(page, conf);
  await expect(page.getByTestId(`confirm-item-${id("B")}`)).toHaveCount(0);
  // Wait out the open (zoom) animation before measuring.
  await expect.poll(async () => (await page.getByRole("alertdialog").boundingBox())!.x).toBeGreaterThanOrEqual(0);
  const box = await page.getByRole("alertdialog").boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(box!.height).toBeLessThanOrEqual(844);
  await shot(page, "6-phone-dialog");
  await page.getByTestId("button-confirm-approve-queue").scrollIntoViewIfNeeded();
  await expect(page.getByTestId("button-confirm-approve-queue")).toBeInViewport();
  await page.getByTestId("button-confirm-approve-queue").click();

  const results = page.getByTestId("panel-batch-results");
  await expect(results).toBeVisible();
  await expect(results.getByTestId(`result-${id("A")}`)).toContainText("Queued");
  await expect(results.getByTestId(`result-${id("G")}`)).toContainText("Failed — rejected");
  await expect(results.getByTestId(`result-${id("H")}`)).toContainText("Needs reconciliation");
  await expect(results.getByTestId(`result-${id("B")}`)).toHaveCount(0);
  expect(mock.writes.sort()).toEqual(["check:A", "check:H", "vendor:H"]);
  // B was not part of the batch and stays ready and selectable.
  await expect(visible(page, `card-check-${id("B")}`)).toContainText("Ready for approval");
  await expect(visible(page, `checkbox-week-${id("B")}`)).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await shot(page, "7-phone-results");

  await page.getByTestId("panel-admin-setup").locator("summary").first().click();
  const hist = page.getByTestId(`batch-${mock.batches[0].id as string}`);
  await expect(hist.locator("summary")).toContainText("1 queued, 2 held, 1 failed, 1 need reconcile");
  await hist.locator("summary").click();
  await expect(hist.getByText("Reconciliation needed")).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await hist.scrollIntoViewIfNeeded();
  await shot(page, "8-phone-batch-history");
  expect(blocked).toEqual([]);
});

test("non-admin staff see no Chipply Checks page and make no check requests", async ({ browser }) => {
  const mock = new MockChecks(); const blocked: string[] = [];
  const page = await open(browser, mock, blocked, { width: 1366, height: 900 }, "manager");
  await expect(page.getByText("Chipply Checks is not available")).toBeVisible();
  await expect(page.getByTestId("button-approve-queue")).toHaveCount(0);
  expect(mock.requests).toEqual([]);
  expect(blocked).toEqual([]);
});
