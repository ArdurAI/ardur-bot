import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "./helpers";

test("computer profiles require confirmation before replacement", async ({ page }, testInfo) => {
  await page.route("**/rpc/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: { json: { ...body.json, me: { ...body.json.me, isDeploymentOwner: true } } },
    });
  });
  await signup(page, `profiles-${Date.now()}@example.test`, "password12", "Builder");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  let reachable = false;
  await page.route("**/rpc/computer/list", (route) => {
    if (!reachable) return route.abort();
    return route.fulfill({
      json: {
        json: [
          {
            botId,
            name: "Builder",
            status: {
              botId,
              computerId: "computer",
              mode: "team",
              kind: "docker",
              state: "stopped",
              imageProfile: "base",
              connectionId: null,
              controlHolder: "none",
              controlBotId: null,
              takeoverRequested: false,
              screenAvailable: false,
              screenWidth: 1280,
              screenHeight: 800,
              homeRevision: "saved",
              busyBotName: null,
              canUpdate: true,
            },
          },
        ],
      },
    });
  });
  await page.route("**/rpc/computer/connections", (route) => route.fulfill({ json: { json: [] } }));
  // The server refuses this to the test's account, and that shows an alert of its own.
  await page.route("**/rpc/computer/engine", (route) =>
    route.fulfill({ json: { json: { name: "docker", rootless: false } } }),
  );
  let configured = 0;
  await page.route("**/rpc/computer/configure", (route) => {
    configured++;
    return route.fulfill({
      json: {
        json: {
          id: "update",
          botId,
          name: "Builder",
          mode: "team",
          action: "update",
          status: "queued",
          stage: "preparing",
        },
      },
    });
  });
  const settings = await openUserSettings(page);
  await settings.getByRole("button", { name: "Computers", exact: true }).click();
  const computers = settings.getByTestId("computer-profiles-settings");
  await expect(computers.getByRole("alert")).toContainText("Computers are unavailable");
  await captureScreenshot(page, testInfo, "computers-unavailable");
  reachable = true;
  await computers.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(computers.getByRole("alert")).toHaveCount(0);
  await expect(settings.getByRole("heading", { name: "Team Computer" })).toBeVisible();
  await expect(settings.getByRole("combobox", { name: "Image profile" })).toHaveValue("base");

  await page.getByLabel("Image profile", { exact: true }).selectOption("developer");
  await captureScreenshot(page, testInfo, "computer-image-profiles");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(
    "This rebuilds the computer. Files in its home folder stay; everything outside it is removed. Continue?",
  );
  await captureScreenshot(page, testInfo, "computer-profile-confirmation");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(configured).toBe(0);
});
