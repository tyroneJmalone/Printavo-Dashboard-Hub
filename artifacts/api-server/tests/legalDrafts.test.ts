/**
 * DRAFT legal preview — synthetic checks only. No database, no providers, no credentials.
 * Proves: drafts are marked drafts, admin-only, never mounted in production, and the
 * public text avoids unverified claims (those live only in the admin checklist).
 */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { CONTACT_EMAIL, DRAFT_STATUS, EULA_DRAFT, PRIVACY_DRAFT, REVIEW_CHECKLIST, legalDraftsPayload } from "../src/lib/legal/drafts";
import { createLegalDraftsRouter, shouldMountLegalDraftPreview } from "../src/routes/legalDrafts";

const publicText = (d: typeof EULA_DRAFT) => [d.title, ...d.sections.flatMap(s => [s.heading, ...s.paragraphs])].join("\n");
const root = path.resolve(import.meta.dirname ?? process.cwd(), "..");

test("both documents are clearly marked drafts, unpublished, with no effective date", () => {
  for (const d of [EULA_DRAFT, PRIVACY_DRAFT]) {
    assert.equal(d.status, DRAFT_STATUS);
    assert.match(d.status, /DRAFT/);
    assert.equal(d.effectiveDate, null);
  }
  assert.equal(EULA_DRAFT.plannedPath, "/terms");
  assert.equal(PRIVACY_DRAFT.plannedPath, "/privacy");
  assert.equal(legalDraftsPayload().published, false);
});

test("company and contact are as approved; batch summaries stay at info@", () => {
  for (const d of [EULA_DRAFT, PRIVACY_DRAFT]) {
    const t = publicText(d);
    assert.ok(t.includes("Mint Printworks LLC"));
    assert.ok(t.includes("it@mintprintworks.com"));
    assert.ok(!t.includes("info@mintprintworks.com"));
  }
  assert.equal(CONTACT_EMAIL, "it@mintprintworks.com");
  const batch = readFileSync(path.join(root, "src/lib/finance/chipplyChecks/batch.ts"), "utf8");
  assert.match(batch, /CHECK_BATCH_SUMMARY_RECIPIENT = "info@mintprintworks\.com"/);
});

test("public text makes no unverified claims (region, backups, retention periods, auto-deletion, sale/sharing, legal terms)", () => {
  const banned = [/region/i, /backup/i, /retain(ed)? for/i, /\bdays\b/i, /automatically delete/i, /deleted automatically/i,
    /do not sell/i, /never sell/i, /governing law/i, /warrant/i, /liabil/i, /GDPR|CCPA/i, /Replit/i, /United States|Europe/i,
    /\[|\]|TBD|lorem/i];
  for (const d of [EULA_DRAFT, PRIVACY_DRAFT]) {
    const t = publicText(d);
    for (const b of banned) assert.ok(!b.test(t), `${d.id} contains ${b}`);
  }
});

test("privacy draft states the verified practices", () => {
  const t = publicText(PRIVACY_DRAFT);
  for (const must of ["encrypted", "balances and account numbers", "does not store that verification response",
    "always removes its stored connection", "best effort", "next time someone uses that page", "not written to Mint Hub's logs",
    "separate encryption keys", "Browserbase", "Clerk", "Print Later"]) assert.ok(t.includes(must), must);
});

test("EULA states consent, separation, reasons + fresh approval, Print Later only, no printing/mailing/money", () => {
  const t = publicText(EULA_DRAFT);
  for (const must of ["role-based", "completely separate", "granting consent", "written reason", "fresh approval",
    "\"Print Later\"", "never prints checks, never mails them and never moves money"]) assert.ok(t.includes(must), must);
});

test("unverified items live only in the admin checklist", () => {
  const ids = REVIEW_CHECKLIST.map(c => c.id);
  for (const id of ["hosting-region", "provider-retention", "backups", "whole-hub-scope", "automatic-deletion", "legal-terms"]) assert.ok(ids.includes(id), id);
});

test("never mounted in a published or production-mode server", () => {
  assert.equal(shouldMountLegalDraftPreview({ REPLIT_DEPLOYMENT: "1" }), false);
  assert.equal(shouldMountLegalDraftPreview({ NODE_ENV: "production" }), false);
  assert.equal(shouldMountLegalDraftPreview({ REPLIT_DEPLOYMENT: "1", NODE_ENV: "development" }), false);
  assert.equal(shouldMountLegalDraftPreview({ NODE_ENV: "development" }), true);
  const index = readFileSync(path.join(root, "src/routes/index.ts"), "utf8");
  const mount = index.indexOf("router.use(createLegalDraftsRouter())");
  assert.ok(mount > index.indexOf("router.use(requireStaff)"), "mounted below the sign-in gate");
  assert.ok(index.includes("if (shouldMountLegalDraftPreview()) router.use(createLegalDraftsRouter())"));
});

test("route is admin-only and not cacheable or indexable", async () => {
  const app = express(); app.use("/api", createLegalDraftsRouter());
  const server = app.listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/legal-drafts`;
  try {
    assert.equal((await fetch(base)).status, 403);
    assert.equal((await fetch(base, { headers: { "x-test-staff": "staff" } })).status, 403);
    const ok = await fetch(base, { headers: { "x-test-staff": "admin" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.match(ok.headers.get("x-robots-tag") ?? "", /noindex/);
    assert.equal((await ok.json()).status, DRAFT_STATUS);
  } finally { server.close(); }
});
