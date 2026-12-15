import { expect, test } from "@playwright/test";

test("owner can register, share coarse location, and viewer can read it", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "BeaconLab" })).toBeVisible();

  await page.getByLabel("Owner ID").fill("ashutosh");
  await page.getByLabel("Device name").fill("Travel phone");
  await page.getByRole("button", { name: "Register device" }).click();
  await expect(page.getByRole("status")).toContainText("Save this API key now");

  await page.getByLabel("Latitude").fill("12.971598");
  await page.getByLabel("Longitude").fill("77.594566");
  await page.getByLabel("Viewer ID", { exact: true }).fill("family");
  await page.getByLabel("Sharing precision").selectOption("coarse");
  await page.getByRole("button", { name: "Send location and create share" }).click();
  await expect(page.getByRole("status")).toContainText('"precision": "coarse"');

  await page.getByRole("button", { name: "View shared location" }).click();
  await expect(page.getByRole("status")).toContainText('"latitude": 12.97');
  await expect(page.getByRole("status")).toContainText('"precisionApplied": "coarse"');

  await page.getByRole("button", { name: "List my shares" }).click();
  await expect(page.getByRole("button", { name: "Revoke share for family" })).toBeVisible();

  await page.getByRole("button", { name: "Revoke share for family" }).click();
  await expect(page.getByRole("status")).toContainText("Share for family revoked.");

  await page.getByRole("button", { name: "View shared location" }).click();
  await expect(page.getByRole("alert")).toContainText("No active share matches");
});

test("UI explains what a viewer needs and validates the viewer before publishing", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "View shared location" }).click();
  await expect(page.getByRole("alert")).toContainText("Enter the device ID, viewer ID and share token");

  await page.getByLabel("Owner ID").fill("ashutosh");
  await page.getByLabel("Device name").fill("Travel phone");
  await page.getByRole("button", { name: "Register device" }).click();
  await expect(page.getByRole("status")).toContainText("Save this API key now");
  await page.getByLabel("Latitude").fill("12.971598");
  await page.getByLabel("Longitude").fill("77.594566");
  await page.getByLabel("Viewer ID", { exact: true }).fill("bad viewer!");
  await page.getByRole("button", { name: "Send location and create share" }).click();
  await expect(page.getByRole("alert")).toContainText("Viewer ID must start with");
});
