// Synthetic, in-memory emulation of the correction API contract, shared by
// every browser context in a test so separate "admins" see the same history.
// Runs in the Playwright process; it has no database, Printavo or printer access.
import type { BrowserContext, Route } from "@playwright/test";
import { randomUUID } from "node:crypto";

export const RUN_ID = "00000000-0000-4000-8000-00000000a001";
export const JOBS = [
  { jobId: "00000000-0000-4000-8000-00000000b001", visualId: "900101", nickname: "123450 Synthetic Shop PRINT: Front" },
  { jobId: "00000000-0000-4000-8000-00000000b002", visualId: "900102", nickname: "123451 Synthetic Shop PRINT: Back" },
  { jobId: "00000000-0000-4000-8000-00000000b003", visualId: "900103", nickname: "123452 Synthetic Shop EMB: Left Chest" },
];
type Inv = { jobId: string; visualId: string; nickname: string; currentStatus: string; targetStatus: string;
  categories: string[]; eligible: boolean; state: string; message: string; statusJobId?: string };
type Preview = { previewId: string; state: string; actor: string; expiresAt: string; invoices: Inv[]; recoveryOf?: string; updatedAt: number };

const LOCKED = "A previous correction is active or needs manual verification. Use Review & Resolve in correction history.";
const CLAIMED = "Preview expired, rules changed, or confirmation already claimed. Refresh history; do not resend.";

export class MockCorrections {
  previews = new Map<string, Preview>();
  locks = new Map<string, string>(); // jobId -> previewId
  requests: { method: string; path: string; actor: string }[] = [];
  writes = { category: 0, status: 0 };
  /** Next confirm is applied server-side but its HTTP response is dropped. */
  dropNextConfirmResponse = false;
  /** Job ids whose category write returns an unconfirmed outcome. */
  unknownCategory = new Set<string>([JOBS[1].jobId]);
  /** While true, queued status jobs stay "running" and their invoice locks stay held. */
  statusJobRunning = false;
  /** Bumped whenever a synthetic invoice changes; previews remember what they read. */
  versions = new Map<string, number>();
  private seen = new Map<string, Map<string, number>>(); // previewId -> jobId -> version
  tick = 0;

  private candidate(j: typeof JOBS[number]): Inv {
    return { ...j, currentStatus: "MERCH - Ordered", targetStatus: "", categories: [], eligible: true, state: "candidate",
      message: "Preview will read the live invoice and current saved rules." };
  }
  private display(p: Preview) {
    if (p.state !== "complete") return p.state;
    const s = p.invoices.map(i => i.state);
    if (s.some(x => x === "review_required" || x === "blocked")) return "review_required";
    if (s.includes("status_queued")) return "status_queued";
    if (s.includes("recovery_started")) return "recovery_started";
    return s.every(x => x === "updated" || x === "noop") ? "complete" : "review_required";
  }
  private dto(p: Preview) {
    const { recoveryOf, updatedAt, ...rest } = p;
    return structuredClone({ ...rest, state: this.display(p) });
  }

  list() {
    // Mirrors listFollowup: a finished status job reconciles and releases the lock.
    for (const p of this.previews.values()) for (const i of p.invoices) {
      if (i.state === "status_queued" && p.state === "complete" && !this.statusJobRunning) {
        i.state = "updated"; i.message = "Status and category steps completed. No documents printed.";
        if (this.locks.get(i.jobId) === p.previewId) this.locks.delete(i.jobId);
      }
    }
    // Like the server, unconfirmed previews are part of the saved history too.
    const history = [...this.previews.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(p => this.dto(p));
    return { invoices: JOBS.map(j => this.candidate(j)), history };
  }

  preview(jobIds: string[], actor: string, recoveryOf?: string): Preview {
    const p: Preview = { previewId: randomUUID(), state: "preview", actor, recoveryOf, updatedAt: ++this.tick,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), invoices: [] };
    for (const id of jobIds) {
      const j = JOBS.find(x => x.jobId === id)!;
      const inv = this.candidate(j);
      if (j.jobId === JOBS[2].jobId) {
        Object.assign(inv, { eligible: false, state: "blocked", message: "Live invoice identity could not be verified." });
      } else if (this.locks.has(id) && !recoveryOf) {
        Object.assign(inv, { eligible: false, state: "blocked", message: LOCKED });
      } else {
        Object.assign(inv, { state: "ready", targetStatus: "MERCH - Print Waiting 4 Blanks",
          categories: [`Line line-${j.visualId} · 5000 Black · 2 units → Screen Printing`],
          message: "Only the listed changes will be applied. Existing nonblank categories are preserved." });
        if (recoveryOf) {
          inv.categories.unshift(`Confirmed · Line line-${j.visualId} → Screen Printing (no write)`);
          inv.message = "Recovery review: 1 categories already correct; 0 still blank. Confirmation applies only remaining changes and resolves this hold. No printing.";
        }
      }
      p.invoices.push(inv);
    }
    this.previews.set(p.previewId, p);
    this.seen.set(p.previewId, new Map(jobIds.map(id => [id, this.versions.get(id) ?? 0])));
    return p;
  }

  confirm(previewId: string, actor: string): { status: number; body: unknown } {
    const p = this.previews.get(previewId);
    if (!p || p.state !== "preview" || p.actor !== actor || Date.parse(p.expiresAt) <= Date.now()) return { status: 409, body: { error: CLAIMED } };
    p.state = "applying"; p.updatedAt = ++this.tick;
    const queued: Inv[] = [];
    for (const inv of p.invoices) {
      if (!inv.eligible) continue;
      if (p.recoveryOf) {
        const parent = this.previews.get(p.recoveryOf)!;
        const held = parent.invoices.find(i => i.jobId === inv.jobId)!;
        held.state = "recovery_started"; held.message = "Continued in a recovery review.";
        this.locks.set(inv.jobId, p.previewId);
      } else if (this.locks.has(inv.jobId)) {
        inv.state = "blocked"; inv.message = "Another correction is active or unresolved; manual review required."; continue;
      } else if ((this.versions.get(inv.jobId) ?? 0) !== this.seen.get(p.previewId)!.get(inv.jobId)) {
        inv.state = "blocked"; inv.message = "Invoice details, status, or destination changed since preview. No changes made."; continue;
      } else this.locks.set(inv.jobId, p.previewId);
      this.writes.category++;
      if (this.unknownCategory.has(inv.jobId) && !p.recoveryOf) {
        inv.state = "review_required"; inv.message = `Status change withheld: line line-${inv.visualId}: Category write could not be confirmed.`;
        continue;
      }
      queued.push(inv);
    }
    if (queued.length) this.writes.status++;
    for (const inv of queued) {
      this.versions.set(inv.jobId, (this.versions.get(inv.jobId) ?? 0) + 1); // Category + status changed upstream.
      inv.state = "status_queued"; inv.statusJobId = "00000000-0000-4000-8000-00000000c001";
      inv.message = "Category steps completed; status update queued with a live-status guard. Watch this result before any further action.";
    }
    p.state = "complete"; p.updatedAt = ++this.tick;
    return { status: 200, body: this.dto(p) };
  }

  review(parentId: string, jobIds: string[], actor: string): { status: number; body: unknown } {
    const parent = this.previews.get(parentId);
    const entry = parent?.invoices.find(i => i.jobId === jobIds[0]);
    if (!parent || parent.state !== "complete" || entry?.state !== "review_required" || this.locks.get(entry.jobId) !== parentId) {
      return { status: 409, body: { error: "This hold was already resolved or belongs to another correction. Refresh history." } };
    }
    return { status: 200, body: this.dto(this.preview(jobIds, actor, parentId)) };
  }

  /** Installs fail-closed routing for one browser context bound to one admin identity. */
  async attach(context: BrowserContext, admin: string, role = "admin", blocked: string[] = []) {
    await context.addInitScript(([a, r]) => { localStorage.setItem("test-admin", a); localStorage.setItem("test-role", r); }, [admin, role]);
    const actor = `${admin}@example.invalid`;
    await context.route("**/*", async (route: Route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (!url.href.startsWith("http://localhost:5181/")) {
        // All external traffic is aborted; only the Hub stylesheet's web fonts are expected.
        if (!/^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) blocked.push(url.href);
        return route.abort();
      }
      if (!url.pathname.startsWith("/api/")) return route.continue();
      this.requests.push({ method: req.method(), path: url.pathname, actor });
      const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (role !== "admin") return json(403, { error: "Admin only" });
      const base = `/api/print-queue/auto-print`;
      const body = req.postDataJSON?.() ?? {};
      if (req.method() === "GET" && url.pathname === `${base}/runs/${RUN_ID}/followup`) return json(200, this.list());
      if (req.method() === "POST" && url.pathname === `${base}/runs/${RUN_ID}/followup/preview`) return json(200, this.dto(this.preview(body.jobIds, actor)));
      const confirm = url.pathname.match(/\/followup\/([0-9a-f-]{36})\/confirm$/);
      if (req.method() === "POST" && confirm) {
        const result = this.confirm(confirm[1], actor);
        if (this.dropNextConfirmResponse && result.status === 200) {
          this.dropNextConfirmResponse = false;
          return route.abort("connectionreset"); // Applied server-side; the browser never sees the response.
        }
        return json(result.status, result.body);
      }
      const review = url.pathname.match(/\/followup\/([0-9a-f-]{36})\/review$/);
      if (req.method() === "POST" && review) { const r = this.review(review[1], body.jobIds, actor); return json(r.status, r.body); }
      blocked.push(`${req.method()} ${url.pathname}`);
      return json(501, { error: `Unmocked request blocked: ${req.method()} ${url.pathname}` });
    });
  }
}
