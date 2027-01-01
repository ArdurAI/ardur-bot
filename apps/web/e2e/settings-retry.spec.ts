import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";
import { installPerformanceFixture } from "./performance-fixture";

test("the Models page names no model while none is connected", async ({ page }, testInfo) => {
  await installPerformanceFixture(page, false, false, { needsModel: true });
  await page.goto("/app/fixture-bot-0");
  await page.getByRole("banner").getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-models").click();
  const settings = page.getByTestId("user-settings");
  await expect(settings.getByText("Active model", { exact: true })).toBeVisible();
  await expect(settings.getByText("Not connected", { exact: true }).first()).toBeVisible();
  await expect(settings.getByText("fixture-model", { exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "models-not-connected");
});

test("model settings that cannot be loaded offer Retry", async ({ page }, testInfo) => {
  await installPerformanceFixture(page);
  let online = false;
  for (const name of ["models/credentials", "delegations/policy"]) {
    await page.route(`**/rpc/${name}**`, (route) =>
      online ? route.fallback() : route.abort("connectionreset"),
    );
  }
  await page.goto("/app/fixture-bot-0");
  await page.getByRole("banner").getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-models").click();
  const settings = page.getByTestId("user-settings");
  const failed = [
    settings.getByText("Could not load destinations.", { exact: true }),
    settings.getByText("Could not load model settings", { exact: true }),
  ];
  for (const message of failed) await expect(message).toBeVisible();
  await expect(settings.getByText("Deployment default", { exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "model-settings-not-loaded");

  online = true;
  const retry = settings.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toHaveCount(2);
  await retry.first().click();
  await expect(retry).toHaveCount(1);
  await retry.click();
  await expect(retry).toHaveCount(0);
  for (const message of failed) await expect(message).toHaveCount(0);
  const select = settings.getByRole("combobox", { name: "Allowed model destinations" });
  await expect(select).toHaveValue("any");
});
