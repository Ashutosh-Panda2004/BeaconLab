import { expect, test } from "@playwright/test";

test("owner can register, share coarse location, and viewer can read it", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "BeaconLab" })).toBeVisible();

  await page.getByLabel("Owner ID").fill("ashutosh");
  await page.getByLabel("Device name").fill("Travel phone");
  await page.getByRole("button", { name: "Register device" }).click();
  await expect(page.getByRole("status")).toContainText("apiKeyStoredInMemory");

  await page.getByLabel("Latitude").fill("12.971598");
  await page.getByLabel("Longitude").fill("77.594566");
  await page.getByLabel("Viewer ID").fill("family");
  await page.getByLabel("Sharing precision").selectOption("coarse");
  await page.getByRole("button", { name: "Send location and create share" }).click();
  await expect(page.getByRole("status")).toContainText('"precision": "coarse"');

  await page.getByRole("button", { name: "View shared location" }).click();
  await expect(page.getByRole("status")).toContainText('"latitude": 12.97');
  await expect(page.getByRole("status")).toContainText('"precisionApplied": "coarse"');

  await page.getByRole("button", { name: "List my shares" }).click();
  await expect(page.getByRole("status")).toContainText('"active": true');

  await page.getByRole("button", { name: "Revoke share" }).click();
  await expect(page.getByRole("status")).toContainText('"revoked": true');

  await page.getByRole("button", { name: "View shared location" }).click();
  await expect(page.getByRole("status")).toContainText("location_not_shared");
});

test("UI explains that a device must be registered first", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "View shared location" }).click();
  await expect(page.getByRole("status")).toContainText("Register a device first");
});
