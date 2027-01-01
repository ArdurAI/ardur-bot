import { expect, test } from "@playwright/test";
import { captureScreenshot, openUserSettings } from "./helpers";
import { installPerformanceFixture } from "./performance-fixture";

test("a server update shows that saved turns will continue", async ({ page }, testInfo) => {
  await page.clock.install();
  await installPerformanceFixture(page);
  await page.route("**/rpc/updater/status", (route) =>
    route.fulfill({
      json: {
        json: {
          supported: true,
          installKind: "sidecar",
          running: true,
          version: "0.1.0",
          imageTag: "fixture",
          lastRun: null,
        },
      },
    }),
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
