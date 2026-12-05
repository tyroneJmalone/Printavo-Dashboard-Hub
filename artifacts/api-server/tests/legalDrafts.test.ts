/**
 * Legal pages — synthetic checks only. No database, no providers, no credentials.
 * Proves: the public text states only verified practices and the approved decisions;
 * the admin checklist is admin-only and never mounted in production.
 */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { REVIEW_CHECKLIST, legalReviewPayload } from "../src/lib/legal/drafts";
import { createLegalDraftsRouter, shouldMountLegalDraftPreview } from "../src/routes/legalDrafts";
import { CONTACT_EMAIL, EFFECTIVE_DATE, PRIVACY, TERMS, type PolicyDocument } from "../../hub/src/legal/publicPolicies";

const text = (d: PolicyDocument) => [d.title, ...d.sections.flatMap(s => [s.heading, ...s.paragraphs])].join("\n");
const root = path.resolve(import.meta.dirname ?? process.cwd(), "..");
const hubRoot = path.resolve(root, "../hub");

test("company, contact and paths are as approved; batch summaries stay at info@", () => {
  assert.equal(TERMS.path, "/terms");
  assert.equal(PRIVACY.path, "/privacy");
  assert.equal(CONTACT_EMAIL, "it@mintprintworks.com");
  for (const d of [TERMS, PRIVACY]) {
    const t = text(d);
    assert.ok(t.includes("Mint Printworks LLC"));
    assert.ok(t.includes("it@mintprintworks.com"));
    assert.ok(!t.includes("info@mintprintworks.com"));
  }
  const batch = readFileSync(path.join(root, "src/lib/finance/chipplyChecks/batch.ts"), "utf8");
  assert.match(batch, /CHECK_BATCH_SUMMARY_RECIPIENT = "info@mintprintworks\.com"/);
});

test("effective date is the approved go-live date", () => {
  assert.equal(EFFECTIVE_DATE, "December 5, 2026");
});

test("scope is QuickBooks only: no Browserbase, Chipply pilot or other Hub services", () => {
  for (const d of [TERMS, PRIVACY]) {
    const t = text(d);
    for (const b of [/Browserbase/i, /Chipply/i, /remote browser/i, /Printavo/i, /Missive/i, /Gmail/i, /Dropbox/i, /Shippo/i, /PrintNode/i])
      assert.ok(!b.test(t), `${d.id} mentions ${b}`);
  }
});

test("approved no-sell/no-share decision is stated", () => {
  assert.ok(text(PRIVACY).includes("does not sell or share the data Mint Hub receives from QuickBooks"));
});

test("public text makes no unverified claims", () => {
  const banned = [/region/i, /backup/i, /retain(ed)? for/i, /\bdays\b/i, /automatically delete/i, /deleted automatically/i,
    /governing law/i, /warrant/i, /liabil/i, /GDPR|CCPA/i, /Replit/i, /United States|Europe/i, /DRAFT/, /\[|\]|TBD|lorem/i];
  for (const d of [TERMS, PRIVACY]) for (const b of banned) assert.ok(!b.test(text(d)), `${d.id} contains ${b}`);
});

test("privacy page states the verified practices", () => {
  const t = text(PRIVACY);
  for (const must of ["encrypted", "balances and account numbers", "does not store that verification response",
    "always removes its stored connection", "best effort", "not written to Mint Hub's logs", "separate encryption keys",
    "Print Later", "never prints checks, mails them or moves money"]) assert.ok(t.includes(must), must);
});

test("EULA states consent, separation, reasons + fresh approval, Print Later only, no printing/mailing/money", () => {
  const t = text(TERMS);
  for (const must of ["role-based", "completely separate", "granting consent", "written reason", "fresh approval",
    "\"Print Later\"", "never prints checks, never mails them and never moves money"]) assert.ok(t.includes(must), must);
});

test("public routes are outside the sign-in gate; checklist screen is dev-only", () => {
  const app = readFileSync(path.join(hubRoot, "src/App.tsx"), "utf8");
  const terms = app.indexOf('<Route path="/terms">'), privacy = app.indexOf('<Route path="/privacy">');
  const signedOut = app.indexOf('<Show when="signed-out">');
  assert.ok(terms > 0 && privacy > 0 && terms < signedOut && privacy < signedOut, "legal routes sit before the signed-in gate");
  const policyPage = readFileSync(path.join(hubRoot, "src/pages/PublicPolicy.tsx"), "utf8");
  assert.ok(!/customFetch|useQuery|fetch\(/.test(policyPage), "public page makes no API calls");
  const settings = readFileSync(path.join(hubRoot, "src/pages/Settings.tsx"), "utf8");
  assert.match(settings, /import\.meta\.env\.DEV \? lazy\(\(\) => import\("@\/components\/settings\/LegalDraftsPreview"\)\)/);
});

test("checklist keeps unverified items and records the resolved decisions", () => {
  const by = Object.fromEntries(REVIEW_CHECKLIST.map(c => [c.id, c.state]));
  for (const id of ["hosting-region", "provider-retention", "backups"]) assert.equal(by[id], "unknown", id);
  for (const id of ["legal-terms", "publish"]) assert.equal(by[id], "decision_needed", id);
  assert.equal(by["effective-date"], "resolved");
  assert.equal(by["whole-hub-scope"], "resolved");
  assert.equal(by["sharing-statement"], "resolved");
  assert.equal(legalReviewPayload().published, false);
});

test("checklist API is never mounted in a published or production-mode server", () => {
  assert.equal(shouldMountLegalDraftPreview({ REPLIT_DEPLOYMENT: "1" }), false);
  assert.equal(shouldMountLegalDraftPreview({ NODE_ENV: "production" }), false);
  assert.equal(shouldMountLegalDraftPreview({ NODE_ENV: "development" }), true);
  const index = readFileSync(path.join(root, "src/routes/index.ts"), "utf8");
  assert.ok(index.indexOf("router.use(createLegalDraftsRouter())") > index.indexOf("router.use(requireStaff)"));
  assert.ok(index.includes("if (shouldMountLegalDraftPreview()) router.use(createLegalDraftsRouter())"));
});

test("checklist API is admin-only and not cacheable or indexable", async () => {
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
    assert.equal((await ok.json()).published, false);
  } finally { server.close(); }
});
