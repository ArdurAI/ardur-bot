import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";
import { installPerformanceFixture } from "./performance-fixture";

test("extensions whose settings cannot be opened can be started over", async ({
  page,
}, testInfo) => {
  await installPerformanceFixture(page);
  await page.addInitScript(() => {
    let unreadable = true;
    Object.defineProperty(window, "ardurbotDesktop", {
      value: {
        platform: "linux",
        oauth: { onCallback: () => () => {} },
        window: {
          close: async () => {},
          minimize: async () => {},
          toggleMaximize: async () => {},
          state: async () => ({}),
        },
        customization: {
          info: async () => ({ packaged: false }),
          list: async () => {
            if (unreadable)
              throw new Error(
                "Error invoking remote method 'desktop.customization.list': SettingsUnreadable: This computer cannot open the settings of your extensions. Unlock its password store, then quit and reopen the app, or start over in Extensions.",
              );
            return [];
          },
          startOver: async () => {
            unreadable = false;
          },
        },
      },
    });
  });
  await page.goto("/app");
  await page.getByRole("banner").getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByTestId("user-settings");
  await settings.getByTestId("settings-nav-extensions").click();
  const reason = settings.getByText("This computer cannot open the settings of your extensions.");
  await expect(reason).toBeVisible();
  await captureScreenshot(page, testInfo, "desktop-extensions-unreadable");

  await settings.getByRole("button", { name: "Start over", exact: true }).click();
  const question = page.getByRole("alertdialog", { name: "Start over with extensions?" });
  await expect(question).toContainText("choose again which bots may use them");
  await captureScreenshot(page, testInfo, "desktop-extensions-start-over");
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(question).toHaveCount(0);
  await expect(reason).toBeVisible();

  await settings.getByRole("button", { name: "Start over", exact: true }).click();
  await question.getByRole("button", { name: "Start over", exact: true }).click();
  await expect(reason).toHaveCount(0);
  await expect(settings.getByText("Installed on your computer")).toBeVisible();
  await expect(settings.getByRole("button", { name: "Start over", exact: true })).toHaveCount(0);
});
