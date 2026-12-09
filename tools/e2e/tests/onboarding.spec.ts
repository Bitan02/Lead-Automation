import { expect, test } from "@playwright/test";
import { uniq } from "./helpers";

test("a new business signs up, sets up the assistant, tests it and lands in the inbox", async ({ page }) => {
  const id = uniq();
  await page.goto("/sign-up");
  await page.getByLabel("Your name").fill("Casey Founder");
  await page.getByLabel("Business name").fill(`E2E Plumbing ${id}`);
  await page.getByLabel("Work email").fill(`e2e-${id}@example.test`);
  await page.getByLabel("Password").fill("e2e-password-123");
  await page.getByRole("button", { name: "Create account" }).click();

  // New workspaces go straight to the wizard.
  await expect(page).toHaveURL(/\/onboarding/);
  await expect(page.getByText("Step 1 of 5")).toBeVisible();
  await page
    .getByLabel("What you do")
    .fill("Emergency and scheduled plumbing in Austin. Licensed and insured.");
  await page.getByRole("button", { name: "Save and continue" }).click();

  await expect(page.getByText("Step 2 of 5")).toBeVisible();
  await page.getByRole("button", { name: "Save and continue" }).click(); // starter questions

  await expect(page.getByText("Step 3 of 5")).toBeVisible();
  await page.getByRole("button", { name: "Save and continue" }).click(); // Mon–Fri 9–5

  await expect(page.getByText("Step 4 of 5")).toBeVisible();
  await page.getByLabel("Title").fill("Hours");
  await page
    .getByLabel("Content")
    .fill("We answer emergency calls 24/7. Office hours are 8am to 6pm on weekdays.");
  await page.getByRole("button", { name: "Add document" }).click();
  await expect(page.getByText("We answer emergency calls 24/7")).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByText("Step 5 of 5")).toBeVisible();
  const box = page.getByPlaceholder(/Write as a lead would/);
  await box.fill("Hi, my kitchen sink is leaking");
  await box.press("Enter");
  // The AI's reply arrives over the live event stream.
  await expect(page.locator("ol > li").filter({ hasText: "AI" }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Replied").first()).toBeVisible(); // reasoning panel

  await page.getByRole("button", { name: "Finish setup" }).click();
  await expect(page).toHaveURL(/\/inbox/);
  // The test chat lead is not a real lead.
  await expect(page.getByText("Test Lead")).toHaveCount(0);
});
