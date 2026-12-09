import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { leadTexts, signIn, testPhone } from "./helpers";

test("an owner exports a lead's data and then erases the lead", async ({ page, request }) => {
  const phone = testPhone();
  await leadTexts(request, phone, "Hello, please delete my data after this");
  await signIn(page);

  await page.goto("/leads");
  await page.getByLabel("Search leads by name, phone or email").fill(phone);
  const link = page.getByRole("link", { name: phone });
  await expect(link).toBeVisible({ timeout: 30_000 });
  await link.click();
  await expect(page.getByRole("heading", { name: phone })).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Export data" }).click(),
  ]);
  const data = JSON.parse(await readFile((await download.path())!, "utf8"));
  expect(data.lead.phone).toBe(phone);
  expect(JSON.stringify(data.conversations)).toContain("please delete my data");

  page.once("dialog", (d) => d.accept("ERASE"));
  await page.getByRole("button", { name: "Erase lead" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  await page.getByLabel("Search leads by name, phone or email").fill(phone);
  await expect(page.getByText("No leads match")).toBeVisible();
});
