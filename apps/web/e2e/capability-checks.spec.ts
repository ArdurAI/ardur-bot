import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";
import { installPerformanceFixture } from "./performance-fixture";

test("capability checks that cannot be read say so", async ({ page }, testInfo) => {
  await installPerformanceFixture(page);
  await page.route("**/rpc/runtimes/capabilities**", (route) => route.abort("connectionreset"));
  await page.goto("/app/fixture-bot-0");
  await page.getByRole("banner").getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-models").click();
  const settings = page.getByTestId("user-settings");
  await settings.getByText("Capability checks", { exact: true }).click();
  const message = settings.getByText("Could not load data", { exact: true });
  await expect(message).toBeVisible();
  await expect(settings.getByText("Not tested", { exact: true })).toHaveCount(0);
  await message.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "capability-checks-not-loaded");
});
