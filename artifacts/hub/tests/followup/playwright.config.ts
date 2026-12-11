import { defineConfig } from "@playwright/test";
import { execSync } from "node:child_process";

// Prefer the system Chromium (Nix) when Playwright's own browser is not installed.
const systemChromium = process.env.CHROMIUM_EXECUTABLE_PATH ||
  (() => { try { return execSync("command -v chromium", { encoding: "utf8" }).trim(); } catch { return undefined; } })();

export default defineConfig({
  testDir: ".",
  testMatch: "followup-journey.spec.ts",
  outputDir: "/tmp/autoprint-followup-test-results",
  timeout: 120_000,
  workers: 1,
  reporter: "list",
  use: { browserName: "chromium", launchOptions: systemChromium ? { executablePath: systemChromium } : {} },
  webServer: {
    command: "pnpm exec vite --config tests/followup/vite.config.ts",
    cwd: new URL("../..", import.meta.url).pathname,
    url: "http://localhost:5181/",
    reuseExistingServer: !process.env.CI,
  },
});
