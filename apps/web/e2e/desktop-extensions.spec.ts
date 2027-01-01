import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";
import { bots, installPerformanceFixture } from "./performance-fixture";

const tea = {
  id: "tea",
  name: "tea-timer",
  version: "1.0.0",
  description: "Says how long tea needs",
};
const at = "2026-12-31T12:00:00.000Z";

test("an installed extension shows its tools before a bot uses them", async ({
  page,
}, testInfo) => {
  await installPerformanceFixture(page);
  const server = {
    id: "tea-server",
    spaceId: "space",
    slug: "extension-tea",
    name: tea.name,
    description: tea.description,
    transport: "stdio",
    endpoint: null,
    command: "node",
    args: [],
    envKeys: [],
    headerKeys: [],
    hasSecret: false,
    oauthStatus: "none",
    enabled: true,
    managedBy: "extension",
    managedId: tea.id,
    connectionState: "connected",
    spaceAllowedTools: ["get_steep_time"],
    revision: 1,
    createdAt: at,
    updatedAt: at,
  };
  const manifest = {
    capturedAt: at,
    serverVersion: "1.0.0",
    account: null,
    tools: [
      { id: "get_steep_time", description: tea.description, inputSchemaDigest: "a".repeat(64) },
    ],
  };
  const answers: Record<string, unknown> = {
    "/rpc/bots/list": bots,
    "/rpc/mcp/servers/list": [server],
    "/rpc/mcp/servers/tools": [],
    "/rpc/mcp/assignments/all": [],
    "/rpc/integrations/toolReview": {
      revision: 1,
      manifest,
      spaceAllowedTools: ["get_steep_time"],
      spaceNeedsReview: false,
      canApproveSpace: true,
    },
  };
  for (const [path, json] of Object.entries(answers))
    await page.route(`**${path}`, (route) => route.fulfill({ json: { json } }));
  await page.addInitScript((extension) => {
    let installed = false;
    const item = { ...extension, state: "installed", fields: [], installedAt: "" };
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
          list: async () => (installed ? [item] : []),
          prepare: async () => ({ ...extension, fields: [], tools: [], runtimes: {} }),
          cancel: async () => {},
          install: async () => {
            installed = true;
            return item;
          },
          uninstall: async () => {
            installed = false;
          },
        },
      },
    });
  }, tea);
  await page.goto("/app");
  await page.getByRole("banner").getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByTestId("user-settings");
  await settings.getByTestId("settings-nav-extensions").click();
  await settings.getByRole("button", { name: "Drag .MCPB or .DXT files here to install" }).click();
  await page
    .getByRole("dialog", { name: "Install tea-timer" })
    .getByRole("button", { name: "Install", exact: true })
    .click();
  const review = page.getByRole("dialog", { name: "Review tools" });
  await expect(review.getByLabel("Permission for get_steep_time")).toBeVisible();
  await expect(review.getByText(bots[0]!.name).first()).toBeVisible();
  await expect(review.getByText("tea-timer")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Install tea-timer" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "desktop-extensions-review-tools");
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);

  await settings.getByRole("button", { name: "Actions for tea-timer" }).click();
  await page.getByRole("menuitem", { name: "Review tools" }).click();
  await expect(review).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);

  await settings.getByRole("button", { name: "Actions for tea-timer" }).click();
  await page.getByRole("menuitem", { name: "Uninstall" }).click();
  const ask = page.getByRole("alertdialog", { name: "Uninstall tea-timer?" });
  await expect(ask).toBeVisible();
  await captureScreenshot(page, testInfo, "desktop-extensions-uninstall");
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(settings.getByText("tea-timer")).toBeVisible();

  await settings.getByRole("button", { name: "Actions for tea-timer" }).click();
  await page.getByRole("menuitem", { name: "Uninstall" }).click();
  await ask.getByRole("button", { name: "Uninstall", exact: true }).click();
  await expect(settings.getByText("tea-timer")).toHaveCount(0);
});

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
