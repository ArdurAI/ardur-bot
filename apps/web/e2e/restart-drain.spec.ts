import { expect, test } from "@playwright/test";
import { captureScreenshot, openUserSettings } from "./helpers";
import { installPerformanceFixture } from "./performance-fixture";

const STATUS = {
  supported: true,
  installKind: "sidecar",
  running: false,
  version: "0.1.0",
  imageTag: "fixture",
  lastRun: null,
};

test("a server update asks for a backup first", async ({ page }, testInfo) => {
  await installPerformanceFixture(page);
  await page.route("**/rpc/updater/status", (route) => route.fulfill({ json: { json: STATUS } }));
  await page.route("**/rpc/updater/check", (route) =>
    route.fulfill({ json: { json: { status: "available", reason: null } } }),
  );
  await page.goto("/");
  await openUserSettings(page, "updates");
  const settings = page.getByTestId("software-update-settings");
  await settings.getByRole("button", { name: "Check for updates" }).click();
  await expect(settings.getByText(/^Make a backup before you update\./)).toBeVisible();
  await expect(settings.getByRole("button", { name: "Update", exact: true })).toBeEnabled();
  await captureScreenshot(page, testInfo, "server-update-available");
});

test("a server update shows that saved turns will continue", async ({ page }, testInfo) => {
  await page.clock.install();
  await installPerformanceFixture(page);
  await page.route("**/rpc/updater/status", (route) =>
    route.fulfill({ json: { json: { ...STATUS, running: true } } }),
  );
  await page.goto("/");
  await openUserSettings(page, "updates");
  const settings = page.getByTestId("software-update-settings");
  await expect(settings.getByRole("status")).toHaveText(
    "Updating — your bots will continue after the update",
  );
  await captureScreenshot(page, testInfo, "server-restart-drain");

  await page.route("**/rpc/updater/status", (route) => route.fulfill({ status: 502 }));
  await expect(async () => {
    await page.clock.runFor(60_000);
    await expect(settings.getByRole("status")).toContainText("Keep this page open", {
      timeout: 1_000,
    });
  }).toPass();
  await captureScreenshot(page, testInfo, "server-update-slow");
});
