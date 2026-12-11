// Synthetic upstream boundaries for the real-PostgreSQL correction harness.
// Printavo, category review, rules and the status worker are in-memory only;
// app_settings, pq_print_runs and pq_print_jobs are real (isolated schema).
// Every process seeds the same deterministic data so fingerprints match.
export const up: any = {};
const copy = (v: any) => JSON.parse(JSON.stringify(v));

export function seedUpstream(orderIds: string[]) {
  up.categoryCalls = 0; up.statusCalls = 0; up.statusInputs = [];
  up.commitMode = {} as Record<string, "updated" | "unknown" | "hang" | "slow">;
  up.statusMode = "started" as "started" | "rejected" | "throw" | "hang";
  up.statusJob = { id: "status-job", status: "success", lines: [] as any[] };
  up.nextReview = 0;
  up.live = {}; up.node = {};
  orderIds.forEach((orderId, i) => {
    const visualId = 900100 + i;
    up.live[orderId] = { orderId, visualId, statusId: "source", statusName: "MERCH - Ordered" };
    up.node[orderId] = { id: orderId, visualId, nickname: `12345${i} Synthetic Shop PRINT: Front`, lineItemGroups: {
      pageInfo: { hasNextPage: false }, nodes: [{ id: `group-${orderId}`, lineItems: { pageInfo: { hasNextPage: false }, nodes: [
        { id: `line-${orderId}`, itemNumber: "5000", color: "Black", items: 2 + i, category: null }] },
      imprints: { pageInfo: { hasNextPage: false }, nodes: [] } }] } };
  });
  up.config = { routingMode: "conditional", routingRules: [{ id: "rule", enabled: true, decoration: "any",
    nicknameKeywords: [], sourceStatusIds: ["source"], requiredMethods: ["print"], dueComparator: null, dueBusinessDays: null,
    statusId: "target", statusName: "MERCH - Print Waiting 4 Blanks", merchCategoryAction: "all_lines" }] };
}
seedUpstream([]);

/** Emits a marker for a parent process and blocks forever (until killed). */
function hang(marker: string): Promise<never> {
  process.stdout.write(`${marker}\n`);
  setInterval(() => {}, 1 << 30);
  return new Promise(() => {});
}

export const getAutoPrintConfig = async () => copy(up.config);
export const workorderDetailQuery = (_kind: string, id: string) => id;
export const getPrintavoClient = () => ({ query: async (id: string) => ({ invoice: up.node[id] ? copy(up.node[id]) : null }) });
export const fetchLiveOrderStatus = async (_kind: string, id: string) => up.live[id] ? copy(up.live[id]) : null;
export const liveCategories = async () => [{ id: "cat", name: "Screen Printing" }];
export const previewReview = async (_actor: string, lines: { orderId: string }[]) => {
  const orderId = lines[0].orderId;
  const id = `review-${orderId}-${up.nextReview++}`;
  return { previewId: id, lines: [{ eligible: true, statusId: up.live[orderId].statusId }] };
};
export const commitReview = async (_actor: string, id: string) => {
  // Ids encode the order so a separate (restarted) process can commit a parent's review.
  const orderId = /^review-(.+)-\d+$/.exec(id)?.[1];
  if (!orderId || !up.node[orderId]) throw new Error(`Unknown synthetic review ${id}`);
  const mode = up.commitMode[orderId] ?? "updated";
  if (mode === "hang") return hang(`CATEGORY_WRITE_STARTED ${orderId}`);
  if (mode === "slow") await new Promise(r => setTimeout(r, 150));
  up.categoryCalls++;
  if (mode !== "unknown") up.node[orderId].lineItemGroups.nodes[0].lineItems.nodes[0].category = { id: "cat", name: "Screen Printing" };
  return { results: [{ orderId, lineItemId: `line-${orderId}`, outcome: mode === "unknown" ? "unknown" : "updated", message: "synthetic" }] };
};
export const startPqStatusJob = async (_trigger: string, inputs: any[]) => {
  if (up.statusMode === "hang") return hang("STATUS_SUBMIT_STARTED");
  up.statusCalls++; up.statusInputs.push(...inputs);
  if (up.statusMode === "throw") throw new Error("Synthetic connection reset after the status request was sent");
  if (up.statusMode === "rejected") return { status: "busy" };
  for (const i of inputs) up.live[i.orderId].statusId = i.targetStatusId;
  up.statusJob.lines = inputs.map(i => ({ orderId: i.orderId, status: "done" }));
  return { status: "started", job: { id: up.statusJob.id } };
};
export const getPqStatusJob = async () => copy(up.statusJob);
