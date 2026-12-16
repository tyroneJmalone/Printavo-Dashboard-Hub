import { reason, state } from "./mock";

const get = (selector: string) => document.querySelector<HTMLElement>(selector);
const byText = (text: string) =>
  Array.from(
    document.querySelectorAll<HTMLElement>("button,a,summary,label"),
  ).find((e) => e.innerText.trim() === text);
const test = (id: string) => get(`[data-testid="${id}"]`);
const review = () => get("#payee-review")?.innerText ?? "";
const rows = () =>
  Array.from(
    document.querySelectorAll<HTMLInputElement>(
      'tbody input[aria-label^="Select "]',
    ),
  );
const order = () =>
  rows()
    .map((el) => el.ariaLabel?.split(" ").at(-1))
    .join(",");
function check(ok: unknown, label: string) {
  if (!ok) throw Error(`${label}: ${state.errors.join(", ")}`);
}
async function until(label: string, ok: () => unknown) {
  document.querySelector("output")!.textContent = label;
  for (let i = 0; i < 60; i++) {
    if (ok()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check(false, label);
}
function reachable(el: HTMLElement | undefined | null) {
  check(el?.getClientRects().length, `not visible: ${el?.textContent}`);
  el!.scrollIntoView({
    block: "center",
    inline: "nearest",
    behavior: "instant",
  });
  // Wrapped links have separate hit targets per line.
  const r = el!.getClientRects()[0];
  check(
    el!.contains(
      document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
    ),
    `covered: ${el!.outerHTML.slice(0, 90)}`,
  );
  return el!;
}
function fill(el: HTMLElement | null, value: string) {
  reachable(el);
  Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(el),
    "value",
  )!.set!.call(el, value);
  el!.dispatchEvent(
    new Event(el instanceof HTMLSelectElement ? "change" : "input", {
      bubbles: true,
    }),
  );
}
const click = (text: string) => reachable(byText(text)).click();
export async function run() {
  await until("load stores", () => rows().length === 3);
  const phone = innerWidth < 768;
  const sort = get('option[value="-1"]')?.parentElement as HTMLSelectElement;
  const reports = "Reports fetched";
  if (phone)
    fill(sort, Array.from(sort.options).find((o) => o.text === reports)!.value);
  else click(reports);
  await until(
    "ascending, missing last",
    () => order() === "900101,900100,900102",
  );
  if (phone) reachable(get('[aria-label="Sort descending"]')).click();
  else click(reports);
  await until(
    "descending, missing last",
    () => order() === "900100,900101,900102",
  );
  reachable(rows()[2]).click();
  await until("select South", () =>
    document.body.innerText.includes("1 selected"),
  );
  fill(test("input-store-search"), "North");
  await until(
    "reset on filter",
    () => rows().length === 2 && document.body.innerText.includes("0 selected"),
  );
  click("Select all filtered stores");
  await until(
    "only North selected",
    () =>
      rows().every((r) => r.checked) &&
      document.body.innerText.includes("2 selected"),
  );
  click("Find past QuickBooks payees");
  click("Review queue");
  await until(
    "confirm two",
    () =>
      document.body.innerText.includes("Fetch missing for 2 stores") &&
      byText("Confirm queue"),
  );
  check(!state.queued, "queued before confirmation");
  click("Confirm queue");
  await until(
    "active queue",
    () =>
      document.body.innerText.includes(
        "Processing · 1 of 2 stores processed",
      ) && rows().every((r) => !r.checked),
  );
  check(document.documentElement.scrollWidth <= innerWidth, "queue overflow");
  click("Open Payee Review");
  await until(
    "first lookup",
    () =>
      review().includes("Store fetch queue running") &&
      review().includes("Payee Review · 1") &&
      location.hash === "#payee-review",
  );
  state.finished = true;
  click("Queue searches in Chipply Stores");
  await until("completion on return", () =>
    document.body.innerText.includes("Last queue · 2 of 2 stores processed"),
  );
  click("Open Payee Review");
  await until(
    "two reviews",
    () =>
      review().includes("Payee Review · 2") &&
      !review().includes("queue running"),
  );
  const summaries = () =>
    Array.from(document.querySelectorAll<HTMLElement>("#payee-review summary"));
  const amber = summaries().find((e) => e.innerText.includes("North Amber"))!;
  reachable(
    summaries().find((e) => e.innerText.includes("North Zebra")),
  ).click();
  check(
    test("button-pick-payee-v00") && test("button-pick-payee-v01"),
    "two choices",
  );
  reachable(test("button-pick-payee-v01")).click();
  const save = () => test("button-save-payee-pick") as HTMLButtonElement | null;
  await until("reason required", () => save()?.disabled);
  fill(test("input-payee-pick-reason"), reason);
  await until("reason accepted", () => save() && !save()!.disabled);
  check(document.documentElement.scrollWidth <= innerWidth, "review overflow");
  reachable(save()).click();
  await until(
    "only picked store cleared",
    () =>
      state.saved &&
      review().includes("Payee Review · 1") &&
      summaries().length === 1 &&
      summaries()[0] === amber,
  );
  reachable(amber).click();
  reachable(test("button-pick-payee-v11"));
  check(!state.errors.length, "unexpected calls");
}
