import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";
import { openAgentComputer, openWorkspaceView } from "./workspace-view";

test("teach a task records interaction and saves a draft", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `teach-${stamp}@example.test`, "password12", "Teach");
  await completeOnboarding(page);

  await openAgentComputer(page);
  const sidePanel = page.getByTestId("side-panel");
  await expect(sidePanel).toHaveAttribute("data-panel", "computer");
  await openWorkspaceView(page, "Screen");
  await expect(sidePanel.getByText("Teach a task")).toHaveCount(0);
  await expect(sidePanel.getByTestId("teach-start-button")).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Recover computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Reset computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Update computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Take control" })).toHaveCount(0);
  await expect(sidePanel.getByTestId("computer-more-button")).toHaveCount(0);
  await expect(sidePanel.getByTestId("computer-preview")).toBeVisible();
  await captureScreenshot(page, testInfo, "teach-sidepanel-simple");

  const preview = sidePanel.getByTestId("computer-preview");
  await preview.hover();
  const openButton = sidePanel.getByTestId("computer-preview-open");
  await expect(openButton).toBeVisible();
  await expect(openButton.getByText("Open screen", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "teach-sidepanel-open-hover");

  await openButton.click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  // In a narrow window the side pane covers the whole chat; the screen has to lie on top of it.
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 900, height: viewport.height });
  await expect(sidePanel).toHaveAttribute("data-overlay", "true");
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(
          document
            .elementFromPoint(window.innerWidth * 0.75, window.innerHeight / 2)
            ?.closest('[data-testid="computer-viewport"]'),
        ),
      ),
    )
    .toBe(true);
  await page.setViewportSize(viewport);
  const chrome = page.getByTestId("computer-chrome");
  // The workspace opens the screen to watch; taking control is its own step.
  await chrome.getByRole("button", { name: "Take control" }).click();
  await expect(chrome.getByText("You have control", { exact: true })).toBeVisible();
  await expect(chrome.getByRole("button", { name: "Release", exact: true })).toBeVisible();
  await expect(chrome.getByTestId("teach-start-button")).toBeVisible();
  const more = chrome.getByTestId("computer-more-button");
  if (await more.isVisible().catch(() => false)) {
    await more.click();
    await expect(page.getByTestId("computer-more-menu")).toBeVisible();
    // Close via the More control again (Escape must not close the computer overlay).
    await more.click();
    await expect(page.getByTestId("computer-more-menu")).toHaveCount(0);
  }
  await captureScreenshot(page, testInfo, "teach-computer-chrome");

  const teachStart = chrome.getByTestId("teach-start-button");
  await expect(teachStart).toBeEnabled();
  await teachStart.click();
  await page.getByTestId("teach-goal-input").fill("Export weekly CRM list");
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect(page.getByTestId("teach-recording-overlay")).toBeVisible();
  await expect(page.getByTestId("teach-capture-overlay")).toBeVisible();
  await page.getByTestId("teach-capture-overlay").click({ position: { x: 200, y: 200 } });
  await page.keyboard.type("demo");
  // Without a mouse, Shift+Tab leads out of the demo to the button that ends it.
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByTestId("teach-stop-overlay")).toBeFocused();
  await page.getByTestId("teach-stop-overlay").click();
  await expect(page.getByTestId("skill-draft-card")).toBeVisible({ timeout: 20_000 });
  // What was typed during the demo has to be one of the steps.
  await expect
    .poll(() =>
      page
        .getByTestId("skill-draft-card")
        .locator("textarea")
        .evaluateAll((fields) => fields.map((field) => (field as HTMLTextAreaElement).value)),
    )
    .toContainEqual(expect.stringContaining('Type "demo".'));
  await page.getByTestId("skill-draft-card").getByRole("button", { name: "Save" }).click();
  await expect(
    page.getByTestId("skill-draft-card").getByRole("button", { name: "Saved" }),
  ).toBeVisible({ timeout: 10_000 });
});
