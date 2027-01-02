import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";
import { openWorkspaceView } from "./workspace-view";

test("a server without computers says so and links to the guide", async ({ page }, testInfo) => {
  await page.route("**/rpc/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const me = { ...body.json.me, sandboxProvider: "none" };
    await route.fulfill({ response, json: { json: { ...body.json, me } } });
  });
  await signup(page, `computers-off-${Date.now()}@example.test`, "password12", "No Computers");
  await completeOnboarding(page);
  await openWorkspaceView(page, "Screen");
  const preview = page.getByTestId("computer-preview");
  await expect(preview).toContainText("Computers are switched off on this server.");
  // Nothing lies over the link, and there is no screen to open.
  await preview.getByRole("link", { name: "How to switch them on" }).click({ trial: true });
  await expect(page.getByTestId("computer-preview-open")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "computers-off");
});
