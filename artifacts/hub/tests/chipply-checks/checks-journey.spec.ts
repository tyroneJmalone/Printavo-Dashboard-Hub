import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";

const BASE = process.env.CHECKS_URL ?? "http://localhost:5182/finance/chipply-checks";
const EVIDENCE_DIR = "/tmp/chipply-checks";

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900, row: "row-check-" },
  { name: "phone", width: 400, height: 860, row: "card-check-" },
] as const;

async function safety(page: Page) {
  const blocked: string[] = [];
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (!url.startsWith("http://localhost:5182/")) { blocked.push(url); await route.abort(); return; }
    await route.continue();
  });
  return blocked;
}
async function shot(page: Page, name: string) {
  await mkdir(EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: `${EVIDENCE_DIR}/${name}.png` });
}
/** Page-level horizontal scrolling, plus any scroll container that overflows sideways. */
async function horizontalOverflow(page: Page) {
  return page.evaluate(() => {
    const out: string[] = [];
    const vw = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > vw + 1) out.push(`document ${document.documentElement.scrollWidth} > ${vw}`);
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("*"))) {
      const s = getComputedStyle(el);
      if (!["auto", "scroll"].includes(s.overflowX) || el.clientWidth === 0) continue;
      if (el.scrollWidth > el.clientWidth + 1) out.push(`${el.tagName.toLowerCase()}[${el.dataset.testid ?? el.className.slice(0, 50)}] ${el.scrollWidth} > ${el.clientWidth}`);
    }
    return out;
  });
}
async function requests(page: Page) {
  return page.evaluate(() => (window as unknown as { checksTest: { requests: { path: string; method: string; body: unknown }[] } }).checksTest.requests.filter(r => r.method !== "GET"));
}
/** The alert dialog is visible, inside the viewport and is the top element at its center, over the open drawer. */
async function expectDialogOnTop(page: Page, title: RegExp) {
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(title);
  await expect(page.getByTestId("panel-check-review")).toBeVisible();
  // Polled to wait out the zoom-in animation.
  await expect.poll(() => dialog.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { onTop: !!top && el.contains(top), inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight };
  })).toEqual({ onTop: true, inView: true });
}
async function openRow(page: Page, prefix: string, storeId: string, name: string) {
  await page.getByTestId(`${prefix}${storeId}`).click();
  const drawer = page.getByTestId("panel-check-review");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("heading", { name })).toBeVisible();
  const vw = page.viewportSize()!.width;
  // Wait out the slide-in animation, then the drawer must sit fully inside the viewport.
  await expect.poll(async () => { const b = await drawer.boundingBox(); return !!b && b.x >= 0 && b.x + b.width <= vw + 1; }).toBe(true);
  await expect(drawer).toHaveAttribute("data-state", "open");
  return drawer;
}
async function closeDrawer(page: Page) {
  // The drawer's own close button (Escape would dismiss an open toast first).
  await page.getByTestId("panel-check-review").getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("panel-check-review")).toHaveCount(0);
}
const toastItem = (page: Page, text: string) => page.locator('ol > li[data-state="open"]').filter({ hasText: text }).first();
async function confirmAndToast(page: Page, toast: string) {
  await page.getByTestId("button-confirm-check-action").click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(toastItem(page, toast)).toBeVisible();
}

for (const vp of VIEWPORTS) {
  test(`Chipply Checks admin journey — ${vp.name} ${vp.width}px`, async ({ page }) => {
    const blocked = await safety(page);
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(String(e)));
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(BASE);
    await page.evaluate(() => { localStorage.clear(); localStorage.setItem("test-role", "admin"); });
    await page.reload();

    await expect(page.getByTestId("panel-this-week")).toBeVisible();
    await expect(page.getByTestId(`${vp.row}syn-1001`)).toBeVisible();
    expect(await horizontalOverflow(page)).toEqual([]);
    await shot(page, `${vp.name}-1-page`);

    // Approve → Create vendor → Create check, all from the drawer, each dialog over it.
    const drawer = await openRow(page, vp.row, "syn-1001", "Synthetic Falcons Booster Store");
    expect(await horizontalOverflow(page)).toEqual([]);
    await shot(page, `${vp.name}-2-drawer`);
    await drawer.getByTestId("button-approve-draft").click();
    await expectDialogOnTop(page, /Approve this draft\?/);
    await expect(page.getByTestId("panel-final-values")).toContainText("$1,175.00 to SYNTHETIC Falcons Boosters");
    await shot(page, `${vp.name}-3-approve-dialog`);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await page.waitForTimeout(400); // the drawer used to close a moment after Cancel
    await expect(drawer).toBeVisible();
    // Escape closes only the dialog, not the drawer under it.
    await drawer.getByTestId("button-approve-draft").click();
    await expectDialogOnTop(page, /Approve this draft\?/);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await page.waitForTimeout(400);
    await expect(drawer).toBeVisible();
    expect(await requests(page)).toEqual([]);

    await drawer.getByTestId("button-approve-draft").click();
    await expectDialogOnTop(page, /Approve this draft\?/);
    await confirmAndToast(page, "Approved");
    await expect(drawer).toBeVisible();
    await drawer.getByTestId("button-create-vendor").click();
    await expectDialogOnTop(page, /Create this vendor in the sandbox\?/);
    await expect(page.getByRole("alertdialog")).toContainText("Creates one vendor named “SYNTHETIC Falcons Boosters”");
    await confirmAndToast(page, "Vendor created");
    await drawer.getByTestId("button-create-check").click();
    await expectDialogOnTop(page, /Create a Print Later check in the sandbox\?/);
    await shot(page, `${vp.name}-4-check-dialog`);
    await confirmAndToast(page, "Check created — Print Later");
    await expect(drawer).toContainText("Sandbox check C-2001");
    await closeDrawer(page);
    await expect(page.getByTestId(`${vp.row}syn-1001`)).toContainText("Queued to print");

    // Edit draft (inline in the drawer) clears approval; the page offers Approve again.
    const d2 = await openRow(page, vp.row, "syn-1002", "Synthetic Riverside PTO Spirit Wear");
    await expect(d2.getByTestId("button-create-vendor")).toBeVisible();
    await d2.getByTestId("button-edit-draft").click();
    await expect(d2.getByTestId("form-edit-draft")).toBeVisible();
    expect(await horizontalOverflow(page)).toEqual([]);
    await d2.getByTestId("input-edit-payee").fill("SYNTHETIC Riverside PTO Inc.");
    await d2.getByTestId("input-edit-note").fill("Synthetic test: legal name per notes.");
    await shot(page, `${vp.name}-5-edit-form`);
    await d2.getByTestId("button-save-edit").click();
    await expect(toastItem(page, "Draft updated")).toBeVisible();
    await expect(d2.getByTestId("form-edit-draft")).toHaveCount(0);
    await expect(d2.getByTestId("button-approve-draft")).toBeVisible();
    await d2.getByTestId("button-approve-draft").click();
    await expectDialogOnTop(page, /Approve this draft\?/);
    await expect(page.getByTestId("panel-final-values")).toContainText("SYNTHETIC Riverside PTO Inc.");
    await page.getByRole("button", { name: "Cancel" }).click();
    await closeDrawer(page);

    // Reconcile an uncertain write.
    const d5 = await openRow(page, vp.row, "syn-1005", "Synthetic Lacrosse Store");
    await d5.getByTestId("button-reconcile").click();
    await expectDialogOnTop(page, /Reconcile by reading the sandbox\?/);
    await confirmAndToast(page, "Check created — Print Later");
    await closeDrawer(page);

    // Stage a held store.
    const d4 = await openRow(page, vp.row, "syn-1004", "Synthetic Chorus Fundraiser");
    await d4.getByTestId("button-stage").click();
    await expect(toastItem(page, "Staged with 1 hold(s)")).toBeVisible();
    await expect(d4.getByTestId("list-holds")).toContainText("still a draft");
    await closeDrawer(page);

    expect((await requests(page)).map(r => [r.method, r.path, r.body])).toEqual([
      ["POST", "/api/finance/chipply-checks/syn-1001/approve", { draftHash: "hash-syn-1001" }],
      ["POST", "/api/finance/chipply-checks/syn-1001/vendor", { draftHash: "hash-syn-1001" }],
      ["POST", "/api/finance/chipply-checks/syn-1001/check", { draftHash: "hash-syn-1001" }],
      ["POST", "/api/finance/chipply-checks/syn-1002/edit", { expectedRevision: 0, changes: { payeeName: "SYNTHETIC Riverside PTO Inc." }, note: "Synthetic test: legal name per notes." }],
      ["POST", "/api/finance/chipply-checks/syn-1005/reconcile", {}],
      ["POST", "/api/finance/chipply-checks/syn-1004/stage", null],
    ]);

    // Needs attention / Recently queued open the same drawer.
    await page.getByTestId("panel-recently-queued").locator("summary").click();
    await expect(page.getByTestId("queued-C-2001")).toBeVisible();
    await page.getByTestId("queued-C-2001").getByRole("button").click();
    await expect(page.getByTestId("panel-check-review")).toContainText("Synthetic Falcons Booster Store");
    await closeDrawer(page);
    expect(await horizontalOverflow(page)).toEqual([]);

    // Admin & setup remembers open/closed across reloads.
    const admin = page.getByTestId("panel-admin-setup");
    await expect(admin).not.toHaveAttribute("open", "");
    await admin.locator("summary").click();
    await expect(page.getByTestId("panel-weekly-cycle")).toBeVisible();
    expect(await horizontalOverflow(page)).toEqual([]);
    await shot(page, `${vp.name}-6-admin-open`);
    await page.reload();
    await expect(page.getByTestId("panel-admin-setup")).toHaveAttribute("open", "");
    await expect(page.getByTestId("panel-weekly-cycle")).toBeVisible();
    await page.getByTestId("panel-admin-setup").locator("summary").first().click();
    await expect(page.getByTestId("panel-weekly-cycle")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("panel-this-week")).toBeVisible();
    await expect(page.getByTestId("panel-admin-setup")).not.toHaveAttribute("open", "");
    await expect(page.getByTestId("panel-weekly-cycle")).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("hub.chipplyChecks.adminSetupOpen"))).toBe("0");

    expect(errors).toEqual([]);
    expect(blocked.filter(u => !/fonts\.(googleapis|gstatic)\.com/.test(u))).toEqual([]);
  });
}

// Published Hub: Continue asks /confirm for the live values, then a second
// "Write to QuickBooks" dialog (over the drawer) sends the confirmationId once.
async function openLiveConfirmation(page: Page, drawerButton: string, first: RegExp, second: RegExp) {
  await page.getByTestId("panel-check-review").getByTestId(drawerButton).click();
  await expectDialogOnTop(page, first);
  await expect(page.getByRole("alertdialog")).toContainText("Next you will see the live company, payee, amount and accounts");
  await expect(page.getByTestId("button-confirm-check-action")).toHaveText("Continue");
  await page.getByTestId("button-confirm-check-action").click();
  await expect(page.getByTestId("button-write-live")).toBeVisible();
  // The first dialog has finished closing; only the live one remains, fully drawn.
  await expect(page.getByRole("alertdialog")).toHaveCount(1);
  await expectDialogOnTop(page, second);
  await expect.poll(() => page.evaluate(() => document.getAnimations().filter(a => a.playState === "running").length)).toBe(0);
}

for (const vp of VIEWPORTS) {
  test(`Chipply Checks live-QuickBooks confirmation — ${vp.name} ${vp.width}px`, async ({ page }) => {
    const blocked = await safety(page);
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(String(e)));
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(BASE);
    await page.evaluate(() => { localStorage.clear(); localStorage.setItem("test-role", "admin"); localStorage.setItem("test-env", "production"); });
    await page.reload();

    await expect(page.getByTestId("panel-this-week")).toBeVisible();
    await expect(page.getByText("Sandbox · synthetic stores")).toHaveCount(0);
    expect(await horizontalOverflow(page)).toEqual([]);

    const drawer = await openRow(page, vp.row, "syn-1002", "Synthetic Riverside PTO Spirit Wear");
    const vendorFirst = /Create this vendor in QuickBooks\?/;
    const vendorLive = /Write this vendor to the live QuickBooks company\?/;

    // Cancel on the live dialog closes only that dialog; nothing is written.
    await openLiveConfirmation(page, "button-create-vendor", vendorFirst, vendorLive);
    const live = page.getByTestId("panel-live-confirmation");
    await expect(live).toContainText("CompanySYNTHETIC Live Test Co.");
    await expect(live).toContainText("PayeeSYNTHETIC Riverside PTO");
    await expect(live).toContainText("Amount$480.50");
    await expect(live).toContainText("Bank accountChecking");
    await expect(live).toContainText("Expense accountMiscellaneous");
    await expect(page.getByRole("alertdialog")).toContainText("works once");
    expect(await horizontalOverflow(page)).toEqual([]);
    await shot(page, `${vp.name}-live-1-vendor-confirmation`);
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await page.waitForTimeout(400);
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute("data-state", "open");

    // Escape on the live dialog also leaves the drawer open.
    await openLiveConfirmation(page, "button-create-vendor", vendorFirst, vendorLive);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await page.waitForTimeout(400);
    await expect(drawer).toBeVisible();
    expect((await requests(page)).filter(r => !r.path.endsWith("/confirm"))).toEqual([]);

    // Write sends the confirmation the server issued, exactly once.
    await openLiveConfirmation(page, "button-create-vendor", vendorFirst, vendorLive);
    await page.getByTestId("button-write-live").click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(toastItem(page, "Vendor created")).toBeVisible();
    await expect(drawer).toBeVisible();

    await openLiveConfirmation(page, "button-create-check", /Create a Print Later check in QuickBooks\?/, /Write this check to the live QuickBooks company\?/);
    await expect(live).toContainText("Printed nameSYNTHETIC Riverside PTO");
    expect(await horizontalOverflow(page)).toEqual([]);
    await shot(page, `${vp.name}-live-2-check-confirmation`);
    await page.getByTestId("button-write-live").click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(toastItem(page, "Check created — Print Later")).toBeVisible();
    await expect(drawer).toContainText("C-2001");

    const hex = (n: number) => n.toString(16).padStart(32, "0");
    const confirm = (stage: string) => ["POST", "/api/finance/chipply-checks/syn-1002/confirm", { stage, draftHash: "hash-syn-1002" }];
    expect((await requests(page)).map(r => [r.method, r.path, r.body])).toEqual([
      confirm("vendor"), confirm("vendor"), confirm("vendor"),
      ["POST", "/api/finance/chipply-checks/syn-1002/vendor", { draftHash: "hash-syn-1002", confirmationId: hex(3) }],
      confirm("check"),
      ["POST", "/api/finance/chipply-checks/syn-1002/check", { draftHash: "hash-syn-1002", confirmationId: hex(4) }],
    ]);
    await closeDrawer(page);

    // Production-only Check settings under Admin & setup.
    await page.getByTestId("panel-admin-setup").locator("summary").first().click();
    await expect(page.getByTestId("panel-checks-connections")).toContainText("Live company · connected");
    const settings = page.getByTestId("panel-checks-settings");
    await expect(settings).toContainText("Checking → Miscellaneous");
    await settings.locator("summary").click();
    await expect(page.getByTestId("select-bank-account")).toHaveValue("35");
    await expect(page.getByTestId("select-expense-account")).toHaveValue("77");
    await expect(settings).toContainText("Per-check limit: $2500.00");
    await expect(page.getByTestId("button-save-check-accounts")).toBeDisabled();
    await settings.scrollIntoViewIfNeeded();
    expect(await horizontalOverflow(page)).toEqual([]);
    await shot(page, `${vp.name}-live-3-settings`);

    expect(errors).toEqual([]);
    expect(blocked.filter(u => !/fonts\.(googleapis|gstatic)\.com/.test(u))).toEqual([]);
  });
}
