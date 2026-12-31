import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";

test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });

test("a phone shows fields large enough that Safari does not zoom, and whole menus", async ({
  page,
}, testInfo) => {
  await signup(page, `phone-fields-${Date.now()}@example.test`, "password12", "Phone Fields");
  await completeOnboarding(page);
  const composer = page.locator('textarea[name="chat-message"]');
  await expect(composer).toBeVisible();
  await expect(composer).toHaveCSS("font-size", "16px");

  await page.getByRole("button", { name: "Views", exact: true }).tap();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect
    .poll(async () => {
      const box = (await menu.boundingBox())!;
      return box.x >= 0 && box.x + box.width <= 390;
    })
    .toBe(true);
  await captureScreenshot(page, testInfo, "phone-views-menu");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Settings", exact: true }).first().tap();
  const search = page.getByPlaceholder("Search settings");
  await expect(search).toBeVisible();
  await expect(search).toHaveCSS("font-size", "16px");
  await expect(page.locator("select").first()).toHaveCSS("font-size", "16px");

  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await page.getByRole("button", { name: "Open navigation" }).tap();
  await page.getByTestId("create-menu-trigger").tap();
  const picker = page.getByTestId("bot-create-picker");
  await expect(picker).toBeVisible();
  await expect
    .poll(async () => {
      const box = (await picker.boundingBox())!;
      return box.x >= 0 && box.x + box.width <= 390;
    })
    .toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await captureScreenshot(page, testInfo, "phone-create-menu");
});
