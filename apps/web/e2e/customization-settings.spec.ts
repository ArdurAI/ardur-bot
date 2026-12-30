import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openUserSettings, signup } from "./helpers";

test("customization settings share searchable lists and hide native pages on web", async ({
  page,
}, testInfo) => {
  await signup(page, `customization-${Date.now()}@example.test`, "password12", "Fixture user");
  await completeOnboarding(page);
  await openUserSettings(page);
  const settings = page.getByTestId("user-settings");
  await expect(settings.getByTestId("settings-nav-extensions")).toHaveCount(0);
  await expect(settings.getByTestId("settings-nav-developer")).toHaveCount(0);
  for (const section of ["skills", "integrations", "plugins"]) {
    await settings.getByTestId(`settings-nav-${section}`).click();
    await expect(settings).toHaveAttribute("data-settings-section", section);
    await expect(settings.getByRole("tab", { name: "Yours", exact: true })).toBeVisible();
    await expect(
      settings.getByPlaceholder(/Search (skills and plugins|integrations)/),
    ).toBeVisible();
    await settings.getByRole("tab", { name: "Catalog", exact: true }).click();
    await captureScreenshot(page, testInfo, `customization-${section}`);
  }
  // The dialog itself says why an address is refused; no repository is contacted for this one.
  await settings.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitem", { name: "Add marketplace" }).click();
  const adding = page.getByRole("dialog", { name: "Add marketplace" });
  await adding.getByLabel("Git URL").fill("https://example.test/owner/name");
  await adding.getByRole("button", { name: "Add", exact: true }).click();
  await expect(adding.getByRole("alert")).toContainText(
    "such as https://github.com/owner/name, without credentials",
  );
  await captureScreenshot(page, testInfo, "customization-marketplace-refused");
  await adding.getByRole("button", { name: "Cancel" }).click();
  await expect(adding).toHaveCount(0);
  await expect(settings.getByTestId("settings-nav-connectors")).toHaveCount(0);
  await settings.getByTestId("settings-nav-mcp").click();
  await expect(settings.getByRole("heading", { name: "Default servers" })).toBeVisible();
  // On a phone the buttons of a row move below its name instead of covering it.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  const row = settings.locator('[data-settings-row="Context7"]');
  await expect
    .poll(async () => {
      const address = await row.getByText("https://mcp.context7.com/mcp").boundingBox();
      const button = await row.getByText("Documentation").boundingBox();
      return Boolean(address && button && button.y >= address.y + address.height);
    })
    .toBe(true);
  await page.setViewportSize(size);
  await expect(settings.getByRole("button", { name: "Enable", exact: true })).toHaveCount(2);
  await captureScreenshot(page, testInfo, "customization-mcp");
});
