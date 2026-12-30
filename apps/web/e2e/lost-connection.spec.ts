import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";
import { bots, installPerformanceFixture } from "./performance-fixture";

test("a lost connection keeps the app and its unsent text", async ({ page }, testInfo) => {
  await installPerformanceFixture(page);
  await page.goto(`/app/${bots[0]!.id}`);
  const field = page.locator('textarea[name="chat-message"]');
  await field.fill("Boil the water first");

  const lost = (route: Route) => route.abort("failed");
  const online = (value: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(navigator, "onLine", { value, configurable: true });
      window.dispatchEvent(new Event(value ? "online" : "offline"));
    }, value);
  await page.route("**/*", lost);
  await online(false);
  await page.getByRole("link", { name: "IDE", exact: true }).click();
  const status = page.getByRole("status").getByText("Can't reach the server.");
  await expect(status).toBeVisible();
  await expect(field).toHaveValue("Boil the water first");
  await captureScreenshot(page, testInfo, "lost-connection");

  await page.unroute("**/*", lost);
  await online(true);
  await expect(page).toHaveURL(/\/app\/ide/);
  await expect(field).toBeHidden();
  await expect(status).toBeHidden();
  await page.goBack();
  await expect(field).toHaveValue("Boil the water first");
});
