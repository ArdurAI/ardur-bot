import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openUserSettings, rpc, signup } from "./helpers";

test("an app connected from a chat can be renamed and removed in Settings", async ({
  page,
}, testInfo) => {
  await signup(page, `other-apps-${Date.now()}@example.test`, "password12", "Other apps");
  await completeOnboarding(page);
  await rpc(page, "connections/begin", {
    connectorId: "composio",
    provider: "SLACK",
    displayName: "Slack",
  });
  const settings = await openUserSettings(page, "integrations");
  const apps = settings.getByTestId("other-integrations");
  const label = apps.getByRole("textbox");
  await expect(label).toHaveValue("Slack");
  await label.fill("Work chat");
  await label.press("Enter");
  await expect(apps.getByRole("button", { name: "Delete Work chat" })).toBeEnabled();
  await captureScreenshot(page, testInfo, "integrations-other-apps");
  await apps.getByRole("button", { name: "Delete Work chat" }).click();
  await apps.getByRole("button", { name: "Confirm delete Work chat" }).click();
  await expect(apps).toHaveCount(0);
  const rows = await rpc<Array<{ status: string }>>(page, "connections/list", {});
  expect(rows.map((row) => row.status)).toEqual(["revoked"]);
});
