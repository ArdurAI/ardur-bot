import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";
import { installPerformanceFixture } from "./performance-fixture";

test("desktop Storage lists what is used and clears the caches", async ({ page }, testInfo) => {
  await installPerformanceFixture(page);
  await page.addInitScript(() => {
    const row = (id: string, bytes: number, folder: string) => ({
      id,
      bytes,
      paths: [`/fixture/${folder}`],
      approximate: false,
    });
    const rows = (cache: number) => [
      row("database", 52_428_800, "postgres"),
      row("computerHomes", 3_145_728, "data/homes"),
      row("appCache", cache, "Partitions/app"),
    ];
    const fixture = { readable: false, clearable: false };
    Object.defineProperty(window, "storageFixture", { value: fixture });
    Object.defineProperty(window, "ardurbotDesktop", {
      value: {
        platform: "darwin",
        oauth: { onCallback: () => () => {} },
        window: {
          close: async () => {},
          minimize: async () => {},
          toggleMaximize: async () => {},
          state: async () => ({}),
        },
        storage: {
          usage: async () => {
            if (!fixture.readable) throw new Error("The folder cannot be read.");
            return rows(20_480);
          },
          clearCaches: async () => {
            if (!fixture.clearable) throw new Error("The cache is in use.");
            return rows(0);
          },
        },
      },
    });
  });
  await page.goto("/app");
  await page.getByRole("banner").getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-storage").click();
  const settings = page.getByTestId("user-settings");
  const allow = (name: "readable" | "clearable") =>
    page.evaluate((key) => {
      (window as unknown as { storageFixture: Record<string, boolean> }).storageFixture[key] = true;
    }, name);
  await expect(settings.getByRole("alert")).toContainText("Could not read storage usage");
  await allow("readable");
  await settings.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(settings.getByText("50.0 MB", { exact: true })).toBeVisible();
  await expect(settings.getByText("/fixture/postgres", { exact: true })).toBeVisible();
  await expect(settings.getByText("20.0 KB", { exact: true })).toBeVisible();

  const clear = settings.getByRole("button", { name: "Clear caches", exact: true });
  await clear.click();
  await expect(settings.getByRole("alert")).toContainText("Could not clear caches");
  await expect(settings.getByText("50.0 MB", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "desktop-storage");
  await allow("clearable");
  await clear.click();
  await expect(settings.getByText("0 B", { exact: true })).toBeVisible();
  await expect(settings.getByRole("alert")).toHaveCount(0);
});
