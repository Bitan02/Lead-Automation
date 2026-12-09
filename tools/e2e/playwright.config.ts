import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests against a running stack (web :3000, api :4000, worker) with the seeded demo
 * tenant and mock providers. Start it first: `pnpm infra:up && pnpm db:migrate && pnpm db:seed &&
 * pnpm dev`. Locally, E2E_CHANNEL=msedge (or chrome) reuses an installed browser; CI installs
 * Playwright's Chromium.
 */
export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
        channel: process.env.E2E_CHANNEL,
      },
    },
  ],
});
