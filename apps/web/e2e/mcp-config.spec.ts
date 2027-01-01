import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openUserSettings, signup } from "./helpers";

test("a pasted tool server is checked and shown in full before it is saved", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "ardurbotDesktop", {
      value: {
        platform: "darwin",
        window: {
          close: async () => {},
          minimize: async () => {},
          toggleMaximize: async () => {},
          state: async () => ({ minimized: false, maximized: false, fullScreen: false }),
        },
        oauth: { onCallback: () => () => {} },
        customization: {
          info: async () => ({ packaged: false }),
          applyConfig: async (_spaceId: string, previewId: string) => {
            const response = await fetch("/rpc/developer/apply", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ json: { previewId } }),
            });
            if (!response.ok) throw new Error("Could not save the fixture.");
          },
        },
      },
    });
  });
  await signup(page, `mcp-config-${Date.now()}@example.test`, "password12", "Config Tester");
  await completeOnboarding(page);
  await openUserSettings(page);
  const settings = page.getByTestId("user-settings");
  await settings.getByTestId("settings-nav-mcp").click();
  const argument = `/Users/someone/Documents/${"a-folder-with-a-long-name/".repeat(5)}list.txt`;
  const entry = { command: "npx", args: ["-y", "tea-server", argument] };
  const review = async (mcpServers: object) => {
    await page
      .getByRole("textbox", { name: "Server configuration JSON" })
      .fill(JSON.stringify({ mcpServers }));
    await page.getByRole("button", { name: "Review changes" }).click();
  };
  await settings.getByRole("button", { name: "Edit config" }).click();
  await review({ "Tea Pot": { ...entry, args: [7] } });
  await expect(page.getByRole("alert")).toHaveText('Check "args.0" of "tea-pot".');
  await review({ "Tea Pot": entry });
  const dialog = page.getByRole("dialog", { name: "Review changes" });
  const sides = dialog.locator("pre");
  const cutOff = () =>
    sides.evaluateAll((all) => all.filter((side) => side.scrollWidth > side.clientWidth).length);
  await expect(sides).toHaveCount(1);
  await expect(sides).toContainText(argument);
  expect(await cutOff()).toBe(0);
  // Hold the new list back, so that it arrives while the configuration is open again.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/rpc/mcp/servers/list", async (route) => {
    await held;
    await route.continue();
  });
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(dialog).toHaveCount(0);

  await settings.getByRole("button", { name: "Edit config" }).click();
  await expect(page.getByRole("dialog", { name: "Edit config" })).toBeVisible();
  const listed = page.waitForResponse("**/rpc/mcp/servers/list");
  release();
  await listed;
  await review({ "tea-pot": { ...entry, name: "Tea Pot", args: [argument] }, cup: entry });
  await expect(sides).toHaveCount(3);
  expect(await cutOff()).toBe(0);
  await captureScreenshot(page, testInfo, "mcp-config-review");

  // The tools of the server saved first are reviewed once the configuration is closed.
  const tools = page.getByRole("dialog", { name: "Review tools" });
  await expect(tools).toHaveCount(0);
  await dialog.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(tools).toBeVisible();
});
