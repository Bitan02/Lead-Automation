/**
 * README screenshots: `pnpm --filter @repo/e2e screenshots` against a running stack whose
 * database has the demo tenant and sample history (`pnpm db:seed && pnpm db:seed:demo`).
 * Writes PNGs to docs/screenshots. E2E_CHANNEL=msedge (or chrome) reuses an installed browser.
 */
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const base = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const out = (name: string) => fileURLToPath(new URL(`../../docs/screenshots/${name}.png`, import.meta.url));

const browser = await chromium.launch({ channel: process.env.E2E_CHANNEL });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
/** Hide the Next.js dev-mode badge, then capture. */
async function shot(name: string) {
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.screenshot({ path: out(name) });
}

try {
  await page.goto(`${base}/sign-in`);
  await page.getByLabel("Email").fill("owner@acme-realty.test");
  await page.getByLabel("Password").fill(process.env.SEED_OWNER_PASSWORD || "acme-demo-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(/\/dashboard/);

  await page.getByText("Leads per day").waitFor();
  await page.waitForTimeout(800); // chart animation
  await shot("analytics");

  await page.goto(`${base}/inbox`);
  await page
    .getByRole("list", { name: "Conversations" })
    .getByText("Booked", { exact: true })
    .first()
    .click();
  // Any message in the open thread; the exact wording depends on the seed.
  await page.getByRole("region", { name: "Conversation" }).locator("ol > li").first().waitFor();
  await page.waitForTimeout(500);
  await shot("inbox");

  await page.goto(`${base}/leads`);
  await page.getByRole("table").waitFor();
  await page.waitForTimeout(500);
  await shot("leads");

  await page.goto(`${base}/settings/questions`);
  await page.getByRole("heading", { name: "Qualification" }).first().waitFor();
  await page.waitForTimeout(800);
  await shot("settings");
  process.stdout.write("screenshots written to docs/screenshots\n");
} finally {
  await browser.close();
}
