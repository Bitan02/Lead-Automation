import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const API_URL = process.env.E2E_API_URL ?? "http://localhost:4000";
/** The seeded demo tenant (packages/db/src/seed.ts). Local test data only. */
export const OWNER = {
  email: "owner@acme-realty.test",
  password: process.env.SEED_OWNER_PASSWORD || "acme-demo-password",
};
/** The demo tenant's SMS number; inbound mock messages to it become Acme leads. */
export const ACME_NUMBER = "+15125550100";

export const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
/** A random US test number in the 555-01xx fictional range. */
export const testPhone = () => `+1512555${String(Math.floor(Math.random() * 10_000)).padStart(4, "0")}`;

export async function signIn(page: Page, who = OWNER) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/sign-in/);
}

/** A lead texts the demo number through the mock messaging webhook (no signature needed in dev). */
export async function leadTexts(request: APIRequestContext, from: string, body: string) {
  const res = await request.post(`${API_URL}/webhooks/mock/inbound`, {
    data: { id: `e2e-${uniq()}`, channel: "sms", from, to: ACME_NUMBER, body },
  });
  expect(res.ok()).toBeTruthy();
}
