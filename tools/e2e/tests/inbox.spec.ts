import { expect, test } from "@playwright/test";
import { leadTexts, signIn, testPhone } from "./helpers";

test("a lead's text appears live, the AI replies, staff take over and hand back", async ({
  page,
  request,
}) => {
  await signIn(page);
  await page.goto("/inbox");
  await expect(page.getByRole("status").filter({ hasText: "Live" })).toBeVisible();

  const phone = testPhone();
  await leadTexts(request, phone, "Hi, I want to buy a house in Austin");

  // No reload: the list updates over SSE.
  const row = page.getByRole("link").filter({ hasText: phone });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page).toHaveURL(/\/inbox\/[0-9a-f-]{36}/);

  const thread = page.getByRole("region", { name: "Conversation" });
  await expect(thread.getByText("Hi, I want to buy a house in Austin")).toBeVisible();
  await expect(thread.getByText(/AI assistant for Acme Realty/)).toBeVisible({ timeout: 30_000 });

  await page.getByRole("button", { name: "Take over" }).click();
  await expect(page.getByText("Staff has this conversation")).toBeVisible();
  const reply = page.getByPlaceholder("Write a reply…");
  await reply.fill("Hi! This is Avery from Acme, happy to help personally.");
  await reply.press("Enter");
  await expect(thread.getByText("Hi! This is Avery from Acme, happy to help personally.")).toBeVisible();

  await page.getByRole("button", { name: "Hand back to AI" }).click();
  await expect(page.getByRole("button", { name: "Take over" })).toBeVisible();
});
