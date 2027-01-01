import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import {
  asServerOwner,
  captureScreenshot,
  claimDeploymentOwner,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "./helpers";

test("the owner's settings appear although the first answer was lost", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await signup(page, `lost-answer-${Date.now()}@example.test`, "password12", "Lost answer");
  await completeOnboarding(page);
  const release = await claimDeploymentOwner(page);
  try {
    // The network drops both the first answer and the first try to make up for it.
    const lost = { bootstrap: 0, me: 0 };
    await page.route("**/rpc/bootstrap", async (route) => {
      lost.bootstrap += 1;
      await route.abort("connectionreset");
    });
    await page.route(
      "**/rpc/me",
      async (route) => {
        lost.me += 1;
        await route.abort("connectionreset");
      },
      { times: 1 },
    );
    await page.reload();
    const settings = await openUserSettings(page);
    expect(lost.bootstrap).toBeGreaterThan(0);
    await expect(settings.getByTestId("settings-nav-computer")).toBeVisible({ timeout: 30_000 });
    expect(lost.me).toBe(1);
    await expect(settings.getByTestId("settings-nav-import")).toBeVisible();
    await captureScreenshot(page, testInfo, "owner-settings-after-a-lost-answer");
  } finally {
    await release();
  }
});

test("a chat shows its model although the model list was lost", async ({ page }, testInfo) => {
  await signup(page, `lost-models-${Date.now()}@example.test`, "password12", "Lost models");
  await completeOnboarding(page);
  const model = page.getByRole("button", { name: /^Change model: / });
  await expect(model).toBeVisible({ timeout: 30_000 });
  const network = { down: true, lost: 0 };
  await page.route("**/rpc/models/list", async (route) => {
    if (!network.down) return route.fallback();
    network.lost += 1;
    await route.abort("connectionreset");
  });
  await page.reload();
  await expect(page.getByTestId("composer-bar")).toBeVisible();
  await expect.poll(() => network.lost).toBeGreaterThan(0);
  await expect(model).toBeHidden();
  network.down = false;
  await expect(model).toBeVisible({ timeout: 30_000 });
  await captureScreenshot(page, testInfo, "chat-model-after-a-lost-list");
});

test("settings shell is two-pane and deep-links Models Memory Voice Usage", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  const userName = `Settings shell ${stamp}`;
  await signup(page, `settings-shell-${stamp}@example.test`, "password12", userName);
  await completeOnboarding(page);

  const botPath = new URL(page.url()).pathname;
  // Let bootstrap finish mid-press. Replacing the trigger before mouseup loses the click.
  const pressed = Promise.withResolvers<void>();
  await page.route("**/rpc/bootstrap", async (route) => {
    await pressed.promise;
    await route.continue();
  });
  await page.goto("/app?view=dashboard");
  await page.getByTestId("user-menu-trigger").hover();
  await page.mouse.down();
  // The Now panel only starts loading once React has committed the space.
  const loadingPanel = page.waitForRequest("**/rpc/dashboard/now");
  pressed.resolve();
  await loadingPanel;
  await page.mouse.up();
  await page.unroute("**/rpc/bootstrap");
  // Only the owner of a server is offered one of its folders for memory.
  await asServerOwner(page);
  const menu = page.locator('[data-slot="popover-content"]');
  await expect(menu.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Usage", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Log out", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Models", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "settings-account-menu-lean");
  await page.keyboard.press("Escape");
  await page.goto(botPath);
  await page
    .locator("header.app-drag")
    .getByRole("button", { name: "Settings", exact: true })
    .click();
  const settings = page.getByTestId("user-settings");
  for (const [name, href] of [
    ["Report an issue", "https://github.com/ArdurAI/ardur-bot/issues/new/choose"],
    ["Discussions", "https://github.com/ArdurAI/ardur-bot/discussions"],
  ]) {
    const link = settings.getByRole("link", { name, exact: true });
    await expect(link).toHaveAttribute("href", href!);
    await expect(link).toHaveAttribute("target", "_blank");
  }
  await page.getByRole("button", { name: "Close user settings" }).click();
  await expect(settings).not.toBeVisible();
  await page.keyboard.press("ControlOrMeta+,");
  await expect(settings).toBeVisible();
  await expect(settings.getByTestId("settings-nav")).toBeVisible();
  await expect(settings.getByTestId("settings-nav-general")).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
  await expect(settings.getByRole("group", { name: "Customize", exact: true })).toBeVisible();
  await expect(settings.getByRole("group", { name: "Desktop app", exact: true })).toHaveCount(0);
  await settings.getByRole("combobox", { name: "Chat font", exact: true }).selectOption("serif");
  await settings.getByRole("combobox", { name: "Motion", exact: true }).selectOption("reduced");
  await expect(page.locator("html")).toHaveAttribute("data-chat-font", "serif");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduced");
  await captureScreenshot(page, testInfo, "settings-shell-general");

  await settings.getByRole("searchbox", { name: "Search settings" }).fill("Chat font");
  await expect(settings.locator('[data-settings-row="Theme"]')).toBeHidden();
  await expect(settings.locator('[data-settings-row="Chat font"]')).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Tasks", exact: true })).toBeHidden();
  await expect(settings.getByRole("heading", { name: "Notifications", exact: true })).toBeHidden();
  await captureScreenshot(page, testInfo, "settings-shell-search");
  await settings.getByRole("searchbox", { name: "Search settings" }).fill("Privacy");
  const botId = new URL(page.url()).pathname.split("/").at(-1)!;
  const upload = await rpc<{ id: string }>(page, "artifacts/create", {
    botId,
    name: "settings-fixture.txt",
    mimeType: "text/plain",
    contentBase64: "aGVsbG8=",
  });
  await settings.getByTestId("settings-nav-privacy").click();
  await expect(settings.getByRole("searchbox")).toHaveValue("");
  await expect(settings.getByRole("heading", { name: "Your data", exact: true })).toBeVisible();
  await settings
    .locator('[data-settings-row="Uploaded files"]')
    .getByRole("button", { name: "Manage" })
    .click();
  await expect(settings.getByText("settings-fixture.txt", { exact: true })).toBeVisible();
  await expect(settings.getByText(/5 bytes/)).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-privacy");
  const downloadPromise = page.waitForEvent("download");
  await settings
    .getByRole("group", { name: "Export data" })
    .getByRole("button", { name: "Export" })
    .click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("account-v2.tar.gz");
  const archive = (await download.path())!;
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOzf", archive, "manifest.json"], { encoding: "utf8" }),
  );
  const exportedUpload = manifest.spaces
    .flatMap((space: { uploads: Array<{ id: string; archivePath: string }> }) => space.uploads)
    .find((item: { id: string }) => item.id === upload.id);
  expect(exportedUpload).toBeDefined();
  expect(
    execFileSync("tar", ["-xOzf", archive, exportedUpload.archivePath], { encoding: "utf8" }),
  ).toBe("hello");
  await settings.getByRole("button", { name: "Delete settings-fixture.txt", exact: true }).click();
  await settings.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(settings.getByText("settings-fixture.txt", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "Delete settings-fixture.txt", exact: true }).click();
  await settings
    .getByRole("button", { name: "Confirm delete settings-fixture.txt", exact: true })
    .click();
  await expect(settings.getByText("No uploaded files", { exact: true })).toBeVisible();
  await settings.getByTestId("settings-nav-account").click();
  await expect(
    settings.getByRole("heading", { name: "Account", exact: true }).first(),
  ).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Appearance", exact: true })).toHaveCount(0);

  await settings.getByTestId("settings-nav-models").click();
  await expect(settings).toHaveAttribute("data-settings-section", "models");
  await expect(settings.getByRole("heading", { name: "Models", exact: true })).toBeVisible();
  await expect(settings.getByTestId("model-settings")).toBeVisible();
  await expect(settings.getByRole("link", { name: "Learn more about Models" })).toHaveAttribute(
    "href",
    "https://ardur.ai/docs/features/models/",
  );
  await captureScreenshot(page, testInfo, "settings-shell-models");

  await settings.getByTestId("settings-nav-memory").click();
  await expect(settings).toHaveAttribute("data-settings-section", "memory");
  await expect(settings.getByRole("heading", { name: "Memory", exact: true })).toBeVisible();
  await expect(settings.getByTestId("memory-settings-page")).toBeVisible();
  const memoryDocs = settings.getByRole("link", { name: "Learn more about Memory" });
  await expect(memoryDocs).toHaveAttribute(
    "href",
    "https://ardur.ai/docs/features/memory-documents/",
  );
  await expect(memoryDocs).toHaveAttribute("target", "_blank");
  // This account has no model of its own yet, so there is none to name.
  await expect(
    settings.getByText("Choose a model in Models to enable memory suggestions.", { exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-memory");
  await settings
    .getByRole("group", { name: "Memory storage", exact: true })
    .getByRole("button", { name: "Manage", exact: true })
    .click();
  await expect(settings).toHaveAttribute("data-settings-section", "memory");
  await expect(settings.getByTestId("memory-settings")).toBeVisible();
  const memory = settings.getByTestId("memory-settings");
  await expect(memory.getByLabel("Memory location")).toHaveValue("postgres");
  await expect(memory.getByRole("tab", { name: "Documents", exact: true })).toBeVisible();
  await expect(memory.getByRole("tab", { name: "Skills", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-memory-documents");
  await memory.getByLabel("Memory location").selectOption("obsidian");
  await expect(memory.getByLabel("Memory folder on your server")).toBeVisible();
  await memory.getByLabel("Memory folder on your server").fill("/no/such/folder");
  await memory.getByRole("button", { name: "Preview migration" }).click();
  // Only the first account of a server owns it, and other tests may have signed up before this one.
  await expect(memory.getByRole("alert")).toHaveText(
    /^(This folder does not exist\. Create it first, or check the path\.|Only the owner of this server can keep memory in one of its folders\.)$/,
  );
  await captureScreenshot(page, testInfo, "settings-memory-obsidian");
  await memory.getByLabel("Memory location").selectOption("git");
  await expect(memory.getByLabel("Repository URL")).toBeVisible();
  await expect(memory.getByLabel("Repository token", { exact: true })).toBeVisible();
  await memory.getByLabel("Publication mode").selectOption("propose");
  await expect(memory.getByRole("button", { name: "Test connection and preview" })).toBeDisabled();
  await captureScreenshot(page, testInfo, "settings-memory-git");
  await memory.getByLabel("Memory location").selectOption("service");
  await memory.getByLabel("Memory service").selectOption("mem0");
  await expect(memory.getByText("Sends memory text to api.mem0.ai", { exact: true })).toBeVisible();
  await expect(memory.getByLabel("API key", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-memory-mem0-platform");
  await memory.getByLabel("Memory service").selectOption("mem0-oss");
  await memory.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:8000");
  await expect(
    memory.getByText("Sends memory text to 127.0.0.1:8000", { exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-memory-mem0-oss");
  await memory.getByLabel("Memory service").selectOption("graphiti");
  await memory.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:8001");
  await expect(memory.getByLabel("Bearer token (optional)")).toBeVisible();
  await expect(memory.getByRole("button", { name: "Test connection", exact: true })).toBeEnabled();
  await captureScreenshot(page, testInfo, "settings-memory-graphiti");
  await memory.getByLabel("Memory service").selectOption("serenity");
  await expect(memory.getByLabel("MCP endpoint")).toBeVisible();
  await expect(memory.getByLabel("Bearer token")).toBeVisible();
  await expect(memory.getByRole("button", { name: "Recall only" })).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-memory-serenity");

  await settings.getByTestId("settings-nav-voice").click();
  await expect(settings).toHaveAttribute("data-settings-section", "voice");
  await expect(settings.getByRole("heading", { name: "Voice", exact: true })).toBeVisible();
  await expect(settings.getByTestId("voice-settings")).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-voice");

  await page.getByRole("button", { name: "Close voice settings" }).click();
  await expect(page.getByTestId("user-settings")).toHaveCount(0);

  await openUserSettings(page, "usage");
  await expect(page.getByTestId("user-settings")).toHaveAttribute("data-settings-section", "usage");
  await expect(page.getByTestId("usage-settings")).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-usage");
});
