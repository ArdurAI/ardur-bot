import { encodeTerminalFrame } from "@ardurbot/core";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { workspaceIntentHref } from "../src/pages/workspace/open-intent";
import { captureScreenshot, openUserSettings } from "./helpers";
import { bots, installPerformanceFixture, tokenEvent } from "./performance-fixture";
import { openAgentComputer, openWorkspaceView as openView } from "./workspace-view";

const version = "a".repeat(64);

function computerFor(botId: string) {
  return {
    botId,
    computerId: "fixture-computer",
    mode: "team",
    kind: "kubernetes",
    runsOnHost: false,
    state: "running",
    capabilities: { graphical: false, interactiveTerminal: false },
    controlHolder: "none",
    controlBotId: null,
    takeoverRequested: false,
    screenAvailable: false,
    screenWidth: 1280,
    screenHeight: 800,
    homeRevision: "saved",
    busyBotName: null,
    canUpdate: false,
  };
}

function fileBody(context: { files: string }, content: string) {
  return {
    context,
    path: "notes.md",
    content,
    size: content.length,
    binary: false,
    readOnly: false,
    version,
  };
}

const teaRoom = {
  id: "tea-room",
  name: "Tea room",
  isDefault: false,
  hasContent: false,
  bots: [],
  groups: [],
  externalConversations: [],
  botSections: [],
};

/** Opens the second space twice. A no keeps this page in its space, and a yes is enough once. */
async function leaveForTeaRoom(page: Page, question: string, stillHere: () => Promise<void>) {
  const space = () => page.evaluate(() => localStorage.getItem("ardurbot:space-id"));
  const before = await space();
  const url = page.url();
  const asked: string[] = [];
  let leave = false;
  page.on("dialog", (dialog) => {
    asked.push(`${dialog.type()}: ${dialog.message()}`);
    return leave ? dialog.accept() : dialog.dismiss();
  });
  const other = page.locator("aside").first().getByRole("button", { name: "Open Tea room" });
  await other.click();
  await expect.poll(() => asked).toEqual([`confirm: ${question}`]);
  expect(await space()).toBe(before);
  await expect(page).toHaveURL(url);
  await stillHere();
  leave = true;
  const loaded = page.waitForEvent("load");
  await other.click();
  await loaded;
  expect(await space()).toBe("tea-room");
  expect(asked).toEqual([`confirm: ${question}`, `confirm: ${question}`]);
}

async function installWorkspace(
  page: Page,
  files: "live" | "saved",
  saveReason?: string,
  legacyContainer = false,
  hostBot = false,
  moreSpaces: object[] = [],
) {
  const botId = bots[0]!.id;
  const context = {
    botId,
    rootId: "sandbox-fixture-computer",
    computerId: "fixture-computer",
    generation: 1,
    files,
    // Local computers expose the read-only Git observation; paired hosts do not.
    git: !hostBot,
    runsOnHost: hostBot,
    observedAt: "2026-09-28T00:00:00.000Z",
  };
  await installPerformanceFixture(
    page,
    false,
    // Tests can play an event of the chat.
    true,
    {},
    {
      ...computerFor(botId),
      ...(legacyContainer ? { kind: "desktop", connectionId: "container-connection" } : {}),
      ...(hostBot
        ? { kind: "desktop", connectionId: null, runsOnHost: true, state: "suspended" }
        : {}),
    },
    `[notes.md:2](notes.md#L2) · [Open recorded change](${workspaceIntentHref({
      view: { type: "changes" },
      target: { botId, rootId: context.rootId, computerId: context.computerId, generation: 1 },
      changeId: "fixture-change",
      since: "2026-09-28T00:00:00.000Z",
      until: "2026-09-29T00:00:00.000Z",
    })})`,
    moreSpaces,
  );
  const run = {
    runId: "fixture-run",
    botId,
    botName: bots[0]!.name,
    groupId: null,
    groupName: null,
    threadId: bots[0]!.threadId,
    coordinatorThreadId: null,
    status: "running",
    trigger: "user",
    notificationsEnabled: false,
    promptSnippet: "Review the workspace",
    updatedAt: "2026-09-28T00:00:00.000Z",
    startedAt: "2026-09-28T00:00:00.000Z",
  };
  const unexpected: string[] = [];
  let reads = 0;
  await page.route("**/rpc/**", async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(5);
    if (
      ["computer/boot", "computer/screenUrl", "computer/takeover", "terminal/ticket"].includes(name)
    )
      unexpected.push(name);
    const body = route.request().postDataJSON() as { json?: { path?: string } } | null;
    const result =
      name === "workspace/git"
        ? body?.json?.path === "staged.md"
          ? {
              context,
              status: "ok",
              diff: {
                path: "staged.md",
                before: "Workspace notes\n",
                after: "Workspace notes updated\n",
                binary: false,
                truncated: false,
              },
            }
          : {
              context,
              status: "ok",
              head: version,
              entries: [
                {
                  path: "staged.md",
                  staged: true,
                  unstaged: false,
                  untracked: false,
                  conflict: false,
                },
                {
                  path: "untracked.md",
                  staged: false,
                  unstaged: false,
                  untracked: true,
                  conflict: false,
                },
              ],
              truncated: false,
            }
        : name === "ide/target"
          ? {
              id: context.rootId,
              kind: "sandbox",
              path: "/",
              computerId: context.computerId,
              botId,
              name: "Workspace",
            }
          : name === "ide/changes"
            ? {
                items: [
                  {
                    id: "fixture-change",
                    botId,
                    runId: "fixture-run",
                    path: "notes.md",
                    source: "tool",
                    before: "Workspace notes\n",
                    after: "Workspace notes updated\n",
                    createdAt: "2026-09-28T12:00:00.000Z",
                  },
                ],
                nextCursor: null,
              }
            : name === "workspace/describe"
              ? context
              : name === "workspace/tasks"
                ? { runs: [run], delegations: [], routines: [], observedAt: context.observedAt }
                : name === "workspace/list"
                  ? { context, entries: [{ path: "notes.md", kind: "file", size: 17 }] }
                  : name === "workspace/read"
                    ? fileBody(
                        context,
                        ++reads === 1 ? "Workspace notes\n" : "Workspace notes from disk\n",
                      )
                    : name === "workspace/save"
                      ? {
                          saved: false,
                          approvalRequired: false,
                          reason: saveReason ?? "The file changed. Open it again before saving.",
                        }
                      : undefined;
    if (result !== undefined) await route.fulfill({ json: { json: result } });
    else await route.fallback();
  });
  return { botId, unexpected, context };
}

async function openFiles(page: Page) {
  await openAgentComputer(page);
  const pane = page.getByTestId("side-panel");
  await expect(pane).toHaveAttribute("data-panel", "computer");
  await openView(page, "Files");
  await pane.getByRole("button", { name: "notes.md", exact: true }).click();
  await expect(pane).toContainText("Workspace notes");
  return pane;
}

for (const views of [["Files"], ["IDE"], ["Tasks", "Files"]]) {
  test(`one header close restores ${views.join(" + ")} from Views`, async ({ page }, testInfo) => {
    const { botId, unexpected } = await installWorkspace(page, "live");
    await page.addInitScript(
      ({ botId, views }) => {
        localStorage.setItem(
          `ardurbot:workspace-layout:${JSON.stringify(["fixture-user", "fixture-space", botId])}`,
          JSON.stringify({
            version: 1,
            open: views.map((label) => ({ type: label.toLowerCase() })),
            active: views.at(-1)!.toLowerCase(),
            visible: false,
            expanded: false,
            position: "right",
            width: 480,
            height: 280,
          }),
        );
      },
      { botId, views },
    );
    await page.goto(`/app/${botId}`);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    const pane = page.getByTestId("side-panel");
    const label = views.at(-1)!;
    const chooseView = async (name: string) => {
      await page.locator("[data-workspace-trigger]").click();
      await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
    };
    await chooseView(label);
    await expect(pane.getByRole("tab", { name: label, exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(pane.getByRole("tab")).toHaveText(views);
    await pane.getByRole("button", { name: "Expand", exact: true }).click();
    await expect(pane).toHaveAttribute("data-overlay", "true");
    await captureScreenshot(page, testInfo, `workspace-close-${label.toLowerCase()}-open`);
    await pane.getByRole("button", { name: "Close panel", exact: true }).click();
    await expect(pane).toHaveAttribute("data-panel", "closed");
    await expect(pane).toHaveAttribute("aria-hidden", "true");
    await expect(page.locator("[data-workspace-trigger]")).toBeFocused();
    await captureScreenshot(page, testInfo, `workspace-close-${label.toLowerCase()}-closed`);
    await chooseView(label);
    await expect(pane).toHaveAttribute("aria-hidden", "false");
    await expect(pane).toHaveAttribute("data-overlay", "false");
    await expect(pane.getByRole("tab")).toHaveText(views);
    await expect(pane.getByRole("tab", { name: label, exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await captureScreenshot(page, testInfo, `workspace-close-${label.toLowerCase()}-reopened`);
    await pane.getByRole("tab", { name: label, exact: true }).focus();
    await page.keyboard.press("Escape");
    await expect(pane).toHaveAttribute("data-panel", "closed");
    await chooseView("Workspace pane");
    await expect(pane.getByRole("tab")).toHaveText(views);
    expect(unexpected).toEqual([]);
  });
}

test("one header menu keeps views, computer and settings reachable by keyboard", async ({
  page,
}, testInfo) => {
  const { botId, unexpected } = await installWorkspace(page, "live");
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  const trigger = page.getByRole("button", { name: "Views", exact: true });
  const controls = trigger.locator("..");
  await expect(controls.getByRole("button")).toHaveCount(1);
  await expect(page.locator("[data-workspace-toggle]")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "header-menu-closed");

  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  const menu = page.getByRole("menu");
  const labels = [
    "Tasks",
    "Files",
    "IDE",
    "Recorded changes",
    "Git changes",
    "Routines",
    "Computer screen",
    "Workspace pane",
    "Bot settings",
  ];
  await expect(menu.getByRole("menuitemcheckbox")).toHaveText(labels);
  // Terminal stays in the menu as a disabled item with a reason on a host computer.
  const terminalItem = menu.getByRole("menuitem", { name: /Terminal/ });
  await expect(terminalItem).toContainText("Terminal is unavailable on this computer.");
  await expect(terminalItem).toBeDisabled();
  await expect(menu.getByRole("menuitem", { name: /Move split view/ })).toHaveText([
    "Move split view left",
    "Move split view right",
    "Move split view down",
  ]);
  await captureScreenshot(page, testInfo, "header-menu-open");
  await expect(menu.getByRole("menuitemcheckbox", { name: "Tasks", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitemcheckbox", { name: "Files", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitemcheckbox", { name: "Tasks", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  const pane = page.getByTestId("side-panel");
  await expect(pane.getByRole("tab", { name: "Tasks", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(menu).toBeHidden();
  // Opening helpers must leave an already selected view and its pane open.
  await openAgentComputer(page);
  await openAgentComputer(page);
  await openView(page, "Tasks");
  await openView(page, "Tasks");
  await trigger.click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Tasks", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.getByRole("menuitemcheckbox", { name: "Tasks", exact: true }).click();
  await expect(pane).toHaveAttribute("aria-hidden", "true");

  // Every view from Files through Computer screen (index 6) opens and closes beside chat.
  for (const label of labels.slice(1, labels.indexOf("Computer screen") + 1)) {
    await trigger.click();
    await page.getByRole("menuitemcheckbox", { name: label, exact: true }).click();
    await expect(pane.getByRole("tab", { name: label, exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await trigger.click();
    await expect(page.getByRole("menuitemcheckbox", { name: label, exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await page.getByRole("menuitemcheckbox", { name: label, exact: true }).click();
    await expect(pane).toHaveAttribute("aria-hidden", "true");
  }
  let refreshes = 0;
  page.on("request", (request) => {
    if (request.url().includes("/rpc/threads/get")) refreshes += 1;
  });
  await openAgentComputer(page);
  await expect(pane).toHaveAttribute("data-panel", "computer");
  await expect.poll(() => refreshes).toBeGreaterThan(0);
  await trigger.click();
  await expect(page.locator("[data-workspace-toggle]")).toHaveAttribute("aria-checked", "true");
  await page.locator("[data-workspace-toggle]").click();
  await expect(pane).toHaveAttribute("aria-hidden", "true");
  await trigger.click();
  await page.getByRole("menuitemcheckbox", { name: "Bot settings", exact: true }).click();
  await expect(pane).toHaveAttribute("data-panel", "settings");
  await trigger.click();
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Bot settings", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemcheckbox", { name: "Bot settings", exact: true }).click();
  await expect(pane).toHaveAttribute("aria-hidden", "true");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(trigger).toBeInViewport();
  const header = trigger.locator("xpath=../..");
  expect(await header.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await trigger.click();
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Workspace pane", exact: true }),
  ).toBeInViewport();
  await captureScreenshot(page, testInfo, "header-menu-narrow");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  // This journey explicitly opens Computer. Its screen requests are expected,
  // but opening the menu or a view must never boot, take control or start a terminal.
  expect(new Set(unexpected)).toEqual(new Set(["computer/screenUrl"]));
});

for (const hostBot of [false, true])
  test(`conversation file and recorded-change links open checked views beside chat (host: ${hostBot})`, async ({
    page,
  }, testInfo) => {
    const { botId, unexpected } = await installWorkspace(page, "live", undefined, false, hostBot);
    await page.goto(`/app/${botId}`);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    const pane = page.getByTestId("side-panel");
    await page.getByRole("link", { name: "notes.md:2", exact: true }).click();
    await expect(pane.getByRole("tab", { name: "IDE", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const editor = pane.locator("[data-ide-editor]");
    await expect(editor).toContainText("Workspace notes");
    await expect(editor.locator(".cm-line").nth(1)).toHaveClass(/cm-activeLine/);
    await expect(page).toHaveURL(`/app/${botId}`);
    if (hostBot) {
      await expect(pane).toContainText(`This computer · ${bots[0]!.name}'s folder`);
      await expect(pane.getByRole("tab", { name: "Terminal", exact: true })).toHaveCount(0);
    }
    await captureScreenshot(
      page,
      testInfo,
      hostBot ? "workspace-host-ide-beside-chat" : "workspace-ide-beside-chat",
    );
    await editor.fill("Unsaved IDE draft");
    await editor.evaluate((element) => element.setAttribute("data-draft-proof", "ide"));
    await pane.getByRole("button", { name: "Expand", exact: true }).click();
    await expect(pane.locator('[data-draft-proof="ide"]')).toBeVisible();
    await pane.getByRole("button", { name: "Back to chat", exact: true }).click();
    await page.getByRole("link", { name: "Open recorded change", exact: true }).click();
    await expect(pane.getByRole("tab", { name: "Recorded changes", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(pane.getByTestId("ide-diff")).toContainText("Workspace notes updated");
    await expect(page).toHaveURL(`/app/${botId}`);
    await captureScreenshot(
      page,
      testInfo,
      hostBot
        ? "workspace-host-recorded-changes-beside-chat"
        : "workspace-recorded-changes-beside-chat",
    );
    await pane.getByRole("tab", { name: "IDE", exact: true }).click();
    await expect(pane.locator('[data-draft-proof="ide"]')).toBeVisible();
    await expect(editor).toContainText("Unsaved IDE draft");
    page.once("dialog", (dialog) => dialog.dismiss());
    await pane
      .getByRole("tablist", { name: "Views", exact: true })
      .getByRole("button", { name: "Close IDE", exact: true })
      .click();
    await expect(pane.getByRole("tab", { name: "IDE", exact: true })).toBeVisible();
    expect(unexpected).toEqual([]);
  });

test("git changes show the bot's real worktree changes beside chat", async ({ page }, testInfo) => {
  const { botId, unexpected } = await installWorkspace(page, "live");
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  const pane = page.getByTestId("side-panel");
  await openAgentComputer(page);
  await openView(page, "Git changes");
  await expect(pane.getByRole("tab", { name: "Git changes", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(pane.getByText("Staged", { exact: true })).toBeVisible();
  await expect(pane.getByText("Untracked", { exact: true })).toBeVisible();
  await expect(pane.getByRole("button", { name: "staged.md", exact: true })).toBeVisible();
  await expect(pane.getByRole("button", { name: "untracked.md", exact: true })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Refresh", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "workspace-git-changes-beside-chat");
  await pane.getByRole("button", { name: "staged.md", exact: true }).click();
  await expect(pane.getByTestId("ide-diff")).toContainText("Workspace notes updated");
  await captureScreenshot(page, testInfo, "workspace-git-changes-diff-beside-chat");
  expect(unexpected).toEqual([]);
});

test("changing the space asks about an unsaved file first, and only once", async ({
  page,
}, testInfo) => {
  const { botId } = await installWorkspace(page, "live", undefined, false, false, [teaRoom]);
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await openView(page, "Files");
  const pane = page.getByTestId("side-panel");
  await pane.getByRole("button", { name: "notes.md", exact: true }).click();
  const editor = pane.locator("[data-ide-editor]");
  await editor.fill("Workspace notes changed");
  await leaveForTeaRoom(page, "Unsaved changes", async () => {
    await expect(editor).toContainText("Workspace notes changed");
    await captureScreenshot(page, testInfo, "workspace-unsaved-other-space");
  });
});

test("the end of a turn leaves the open file and the focus as they are", async ({
  page,
}, testInfo) => {
  const { botId, context } = await installWorkspace(page, "live");
  await page.route("**/rpc/workspace/list", (route) => {
    const { path } = route.request().postDataJSON().json as { path: string };
    const entries = path
      ? [{ path: "recipes/mint.md", kind: "file", size: 17 }]
      : [
          { path: "recipes", kind: "dir", size: 0 },
          { path: "notes.md", kind: "file", size: 17 },
        ];
    return route.fulfill({ json: { json: { context, entries } } });
  });
  // The files view loads anew after each turn, because the turn saved the folder of the bot.
  let turns = 0;
  await page.route("**/rpc/threads/get", (route) => {
    const computer = {
      ...computerFor(botId),
      homeRevision: turns ? `after-turn-${turns}` : "saved",
    };
    const { threadId } = bots[0]!;
    const thread = { botId, threadId, olderCursor: null, run: null, messages: [], computer };
    return route.fulfill({ json: { json: { ...thread, cursor: 200 + turns } } });
  });
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await openView(page, "Files");
  const pane = page.getByTestId("side-panel");
  await pane.getByRole("button", { name: "recipes", exact: true }).click();
  const inFolder = pane.getByRole("button", { name: "mint.md", exact: true });
  await expect(inFolder).toBeVisible();
  await pane.getByRole("button", { name: "notes.md", exact: true }).click();
  const editor = pane.locator("[data-ide-editor]");
  await expect(editor).toBeFocused();
  const endTurn = async () => {
    turns += 1;
    const shown = pane.getByTestId("ide-editor");
    await shown.evaluate((element) => element.setAttribute("data-before-turn", "true"));
    const ended = { id: `turn-${turns}`, seq: 200 + turns, type: "run.completed", payload: {} };
    await page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent("fixture:product-event", { detail })),
      { ...tokenEvent, ...ended },
    );
    await expect(pane.locator("[data-before-turn]")).toHaveCount(0);
    await expect(editor).toBeVisible();
    await expect(inFolder).toBeVisible();
  };

  // A person who types in the file goes on at the same place, and can still undo.
  await editor.fill("Tea for two");
  for (let step = 0; step < 3; step += 1) await page.keyboard.press("ArrowLeft");
  await endTurn();
  await expect(editor).toBeFocused();
  await page.keyboard.type("all ");
  await expect(editor).toHaveText("Tea for all two");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).toHaveText("Tea for two");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).toContainText("Workspace notes");

  // The editor uses this key to undo a selection. In the chat it opens the window for files.
  let windows = 0;
  page.on("filechooser", () => {
    windows += 1;
  });
  await page.keyboard.press("ControlOrMeta+u");
  await expect(editor).toBeFocused();
  await page.getByPlaceholder(/^Message /).focus();
  const opened = page.waitForEvent("filechooser");
  await page.keyboard.press("ControlOrMeta+u");
  await opened;
  expect(windows).toBe(1);

  // A person who types somewhere else stays there.
  const search = page.getByTestId("sidebar-search").getByPlaceholder("Search");
  await search.click();
  await page.keyboard.type("mint ");
  await endTurn();
  await page.keyboard.type("tea");
  await expect(search).toHaveValue("mint tea");
  await expect(editor).not.toContainText("tea");
  await captureScreenshot(page, testInfo, "workspace-file-after-turn");

  // So does one who types in the settings, which lie over the chat.
  await openUserSettings(page);
  const find = page.getByTestId("user-settings").getByPlaceholder("Search settings");
  await find.click();
  await page.keyboard.type("no");
  await endTurn();
  await page.keyboard.type("te");
  await expect(find).toHaveValue("note");
});

test("workspace pane opens Tasks and bot files without starting the computer", async ({
  page,
}, testInfo) => {
  const { botId, unexpected } = await installWorkspace(page, "live");
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await openAgentComputer(page);
  const pane = page.getByTestId("side-panel");
  await expect(pane).toHaveAttribute("data-panel", "computer");
  await expect(pane.getByRole("tab", { name: "Tasks" })).toBeVisible();
  await expect(pane.getByRole("tab", { name: "Routines", exact: true })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Show settings", exact: true })).toBeVisible();
  await expect(pane.getByRole("tab", { name: "Screen" })).toHaveCount(0);
  await expect(pane).toContainText("Review the workspace");
  await captureScreenshot(page, testInfo, "workspace-tasks-running");
  await openView(page, "Files");
  await pane.getByRole("button", { name: "notes.md", exact: true }).click();
  await expect(pane).toContainText("Workspace notes");
  await captureScreenshot(page, testInfo, "workspace-files-light");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await captureScreenshot(page, testInfo, "workspace-files-dark");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });
  const editor = pane.locator("[data-ide-editor]");
  await editor.fill("Workspace notes changed");
  await pane.getByRole("button", { name: "Save", exact: true }).click();
  await expect(pane.getByRole("alert")).toHaveText(
    "The file changed. Open it again before saving.",
  );
  await expect(editor).toContainText("changed");
  await captureScreenshot(page, testInfo, "workspace-files-conflict");
  await pane.getByRole("treeitem", { name: "notes.md" }).getByRole("button").click();
  await expect(pane.getByRole("alert")).toHaveCount(0);
  await expect(editor).toContainText("Workspace notes from disk");
  await expect(editor).not.toContainText("changed");
  await captureScreenshot(page, testInfo, "workspace-files-reopened");
  expect(unexpected).toEqual([]);
  await page.keyboard.press("ControlOrMeta+Shift+E");
  await expect(pane).toHaveAttribute("aria-hidden", "true");
});

test("workspace views retain drafts across docking, expansion and return to chat", async ({
  page,
}, testInfo) => {
  const { botId, unexpected } = await installWorkspace(page, "live");
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  const pane = await openFiles(page);
  const editor = pane.locator("[data-ide-editor]");
  await editor.fill("Unsaved workspace draft");
  await editor.evaluate((element) => element.setAttribute("data-draft-proof", "original"));
  await pane.getByRole("button", { name: "Expand", exact: true }).click();
  await expect(pane.locator('[data-draft-proof="original"]')).toBeVisible();
  await captureScreenshot(page, testInfo, "workspace-views-expanded");
  await pane.getByRole("button", { name: "Back to chat", exact: true }).click();
  for (const [direction, position] of [
    ["left", "left"],
    ["down", "bottom"],
    ["right", "right"],
  ]) {
    await page.getByRole("button", { name: "Views", exact: true }).click();
    await page.getByRole("menuitem", { name: `Move split view ${direction}`, exact: true }).click();
    await expect(pane).toHaveAttribute("data-position", position!);
    await expect(pane.locator('[data-draft-proof="original"]')).toBeVisible();
    await captureScreenshot(page, testInfo, `workspace-views-${position}`);
  }
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(pane).toHaveAttribute("data-overlay", "true");
  await expect(pane.getByRole("tree", { name: "Files", exact: true })).toBeHidden();
  await captureScreenshot(page, testInfo, "workspace-views-narrow");
  await pane.getByRole("button", { name: "Back to chat", exact: true }).click();
  await expect(pane).toHaveAttribute("aria-hidden", "true");
  await expect(page.getByRole("button", { name: "Views", exact: true })).toBeFocused();
  await openAgentComputer(page);
  await expect(pane.locator('[data-draft-proof="original"]')).toBeVisible();
  await expect(editor).toContainText("Unsaved workspace draft");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(pane).toHaveAttribute("data-overlay", "false");
  await pane.getByRole("tab", { name: "Tasks", exact: true }).click();
  page.once("dialog", (dialog) => dialog.accept());
  await pane.getByRole("button", { name: "Close Files", exact: true }).click();
  await expect(pane.getByRole("tab", { name: "Files", exact: true })).toHaveCount(0);
  await expect(pane.getByRole("tab", { name: "Tasks", exact: true })).toBeFocused();
  await captureScreenshot(page, testInfo, "workspace-views-closed");
  expect(unexpected).toEqual([]);
});

test("a host bot opens only its own Files view and keeps a conflicted draft", async ({
  page,
}, testInfo) => {
  const { botId, unexpected } = await installWorkspace(page, "live", undefined, false, true);
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  const pane = await openFiles(page);
  await expect(pane).toContainText(`This computer · ${bots[0]!.name}'s folder`);
  const editor = pane.locator("[data-ide-editor]");
  await editor.fill("Host folder draft");
  await pane.getByRole("button", { name: "Save", exact: true }).click();
  await expect(pane.getByRole("alert")).toHaveText(
    "The file changed. Open it again before saving.",
  );
  await expect(editor).toContainText("Host folder draft");
  await captureScreenshot(page, testInfo, "workspace-host-files-conflict");
  expect(unexpected).toEqual([]);
});

test("legacy desktop container opens its workspace files", async ({ page }, testInfo) => {
  const { botId, unexpected } = await installWorkspace(page, "live", undefined, true);
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await openFiles(page);
  await captureScreenshot(page, testInfo, "workspace-files-legacy-container");
  expect(unexpected).toEqual([]);
});

test("workspace pane shows saved files that can be edited", async ({ page }, testInfo) => {
  const { botId } = await installWorkspace(page, "saved");
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  const pane = await openFiles(page);
  await expect(pane).toContainText("Saved files");
  await captureScreenshot(page, testInfo, "workspace-files-saved");
});

test("workspace pane Terminal keeps its shell across views and releases explicitly", async ({
  page,
}, testInfo) => {
  const botId = bots[0]!.id;
  const computer = {
    botId,
    computerId: "fixture-computer",
    mode: "team",
    kind: "docker",
    state: "running",
    capabilities: { graphical: false, interactiveTerminal: true },
    controlHolder: "none",
    controlBotId: null,
    takeoverRequested: false,
    screenAvailable: false,
    screenWidth: 1280,
    screenHeight: 800,
    homeRevision: "saved",
    busyBotName: null,
    canUpdate: false,
  };
  const context = {
    botId,
    computerId: "fixture-computer",
    generation: 1,
    files: "unavailable",
    observedAt: "2026-09-28T00:00:00.000Z",
  };
  const calls: string[] = [];
  await installPerformanceFixture(page, false, false, {}, computer, undefined, [teaRoom]);
  await page.route("**/rpc/**", async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(5);
    if (name === "terminal/available")
      return route.fulfill({ json: { json: { available: true } } });
    if (name === "computer/takeover") {
      calls.push(name);
      computer.controlHolder = "user";
      computer.controlBotId = botId;
      return route.fulfill({
        json: { json: { leaseId: "fixture-lease", expiresAt: "2099-01-01T00:00:00.000Z" } },
      });
    }
    if (name === "computer/release") {
      calls.push(name);
      computer.controlHolder = "none";
      computer.controlBotId = null;
      return route.fulfill({ json: { json: { ok: true } } });
    }
    if (name === "terminal/ticket") {
      calls.push(name);
      return route.fulfill({
        json: {
          json: {
            sessionId: "pane-terminal",
            ticket: "fixture-ticket",
            path: "/api/terminal/socket",
          },
        },
      });
    }
    if (name === "terminal/close") {
      calls.push(name);
      return route.fulfill({ json: { json: { ok: true } } });
    }
    if (name === "workspace/describe") return route.fulfill({ json: { json: context } });
    await route.fallback();
  });
  let output = (_text: string) => {};
  await page.routeWebSocket("**/api/terminal/socket", (socket) => {
    output = (text) =>
      socket.send(Buffer.from(encodeTerminalFrame(1, new TextEncoder().encode(text))));
    socket.onMessage((message) => {
      if (typeof message === "string" && JSON.parse(message).type === "connect")
        socket.send(JSON.stringify({ type: "ready", inputSeq: 0 }));
    });
  });
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await openAgentComputer(page);
  const pane = page.getByTestId("side-panel");
  await expect(pane).toHaveAttribute("data-panel", "computer");
  const tab = await openView(page, "Terminal");
  await expect(tab).toBeVisible();
  await tab.click();
  // No ticket and no session before an explicit takeover.
  await expect(pane.getByText("Take control to open a terminal", { exact: true })).toBeVisible();
  expect(calls).not.toContain("terminal/ticket");
  await captureScreenshot(page, testInfo, "workspace-terminal-take-control");
  await pane.getByRole("button", { name: "Take control" }).click();
  await expect(pane.getByRole("region", { name: "Terminal", exact: true })).toBeVisible();
  expect(calls).toEqual(["computer/takeover", "terminal/ticket"]);
  await captureScreenshot(page, testInfo, "workspace-terminal-running");
  await pane.locator("[data-terminal-root]").evaluate((element) => {
    element.setAttribute("data-session-proof", "original");
  });
  // Hidden output still reaches the same xterm, while authority stays beside chat.
  await pane.getByRole("tab", { name: "Tasks" }).click();
  await expect(pane.getByText("You control the computer", { exact: true })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Release", exact: true })).toBeVisible();
  output("Background job still running\r\n");
  await captureScreenshot(page, testInfo, "workspace-terminal-hidden");
  await tab.click();
  await expect(pane.locator('[data-terminal-root][data-session-proof="original"]')).toBeVisible();
  await expect(pane.locator(".xterm-accessibility-tree")).toContainText(
    "Background job still running",
  );
  expect(calls).toEqual(["computer/takeover", "terminal/ticket"]);
  await pane.getByRole("button", { name: "Expand", exact: true }).click();
  await expect(pane.locator('[data-terminal-root][data-session-proof="original"]')).toBeVisible();
  await pane.getByRole("button", { name: "Back to chat", exact: true }).click();
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toBe("End this terminal?");
    await dialog.dismiss();
  });
  await pane
    .getByRole("tablist", { name: "Views", exact: true })
    .getByRole("button", { name: "Close Terminal", exact: true })
    .click();
  await expect(pane).toHaveAttribute("aria-hidden", "false");
  expect(calls).toEqual(["computer/takeover", "terminal/ticket"]);
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toBe("End this terminal?");
    await dialog.accept();
  });
  await pane.getByRole("button", { name: "Release", exact: true }).click();
  await expect.poll(() => calls.filter((name) => name === "computer/release").length).toBe(1);
  await expect.poll(() => calls.filter((name) => name === "terminal/close").length).toBe(1);
  await expect(pane.getByText("You control the computer", { exact: true })).toHaveCount(0);

  await pane.getByRole("button", { name: "Take control" }).click();
  const terminal = pane.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal).toBeVisible();
  await leaveForTeaRoom(page, "End this terminal?", () => expect(terminal).toBeVisible());
});

test("workspace pane Terminal reports an ended session instead of a dead terminal", async ({
  page,
}, testInfo) => {
  const botId = bots[0]!.id;
  const computer = {
    botId,
    computerId: "fixture-computer",
    mode: "team",
    kind: "docker",
    state: "running",
    capabilities: { graphical: false, interactiveTerminal: true },
    controlHolder: "user",
    controlBotId: botId,
    takeoverRequested: false,
    screenAvailable: false,
    screenWidth: 1280,
    screenHeight: 800,
    homeRevision: "saved",
    busyBotName: null,
    canUpdate: false,
  };
  await installPerformanceFixture(page, false, false, {}, computer);
  await page.route("**/rpc/**", async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(5);
    if (name === "terminal/available")
      return route.fulfill({ json: { json: { available: true } } });
    if (name === "terminal/ticket")
      return route.fulfill({
        status: 409,
        json: {
          json: {
            defined: false,
            code: "CONFLICT",
            status: 409,
            message: "A terminal is already open. Close it before opening another.",
          },
        },
      });
    if (name === "terminal/close") return route.fulfill({ json: { json: { ok: true } } });
    await route.fallback();
  });
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await openAgentComputer(page);
  const pane = page.getByTestId("side-panel");
  await openView(page, "Terminal");
  await expect(
    pane.getByText("A terminal is already open. Close it before opening another.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(pane.getByRole("button", { name: "Open a new terminal" })).toBeVisible();
  await captureScreenshot(page, testInfo, "workspace-terminal-ended");
});

test("workspace pane Terminal boots a stopped computer without taking control", async ({
  page,
}) => {
  const botId = bots[0]!.id;
  const computer = {
    botId,
    computerId: "fixture-computer",
    mode: "team",
    kind: "docker",
    state: "stopped",
    capabilities: { graphical: false, interactiveTerminal: true },
    controlHolder: "none",
    controlBotId: null,
    takeoverRequested: false,
    screenAvailable: false,
    screenWidth: 1280,
    screenHeight: 800,
    homeRevision: "saved",
    busyBotName: null,
    canUpdate: false,
  };
  const context = {
    botId,
    computerId: "fixture-computer",
    generation: 1,
    files: "unavailable",
    observedAt: "2026-09-28T00:00:00.000Z",
  };
  const calls: string[] = [];
  await installPerformanceFixture(page, false, false, {}, computer);
  await page.route("**/rpc/**", async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(5);
    if (name === "terminal/available")
      return route.fulfill({ json: { json: { available: true } } });
    if (name === "computer/boot") {
      calls.push(name);
      computer.state = "running";
      return route.fulfill({ json: { json: { ...computer, state: "running" } } });
    }
    if (name === "computer/takeover") {
      calls.push(name);
      return route.fulfill({
        json: { json: { leaseId: "fixture-lease", expiresAt: "2099-01-01T00:00:00.000Z" } },
      });
    }
    if (name === "workspace/describe") return route.fulfill({ json: { json: context } });
    await route.fallback();
  });
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await openAgentComputer(page);
  const pane = page.getByTestId("side-panel");
  await expect(pane).toHaveAttribute("data-panel", "computer");
  const tab = await openView(page, "Terminal");
  await expect(tab).toBeVisible();
  await tab.click();
  await expect(pane.getByText("Start computer to open a terminal", { exact: true })).toBeVisible();
  const startButton = pane.getByRole("button", { name: "Start computer" });
  await expect(startButton).toBeVisible();
  expect(calls).toEqual([]);
  await startButton.click();
  await expect.poll(() => calls).toEqual(["computer/boot"]);
  expect(calls).not.toContain("computer/takeover");
  await expect(pane.getByText("Take control to open a terminal", { exact: true })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Take control" })).toBeVisible();
});

for (const view of ["Files", "IDE"] as const) {
  test(`${view} recovers when the computer wakes during the opening read`, async ({
    page,
  }, testInfo) => {
    const { botId } = await installWorkspace(page, "live", undefined, false, true);
    let generation = 1;
    const lists: number[] = [];
    const reads: number[] = [];
    let describes = 0;
    const context = () => ({
      botId,
      rootId: "sandbox-fixture-computer",
      computerId: "fixture-computer",
      generation,
      files: "live",
      runsOnHost: true,
      observedAt: "2026-09-28T00:00:00.000Z",
    });
    await page.route("**/rpc/workspace/**", async (route) => {
      const name = new URL(route.request().url()).pathname.split("/").at(-1);
      if (name === "describe") {
        describes++;
        return route.fulfill({ json: { json: context() } });
      }
      if (name === "list" || name === "read") {
        const input = route.request().postDataJSON().json;
        const requests = name === "list" ? lists : reads;
        requests.push(input.generation);
        if (requests.length === 1) generation++;
        if (input.generation !== generation) {
          return route.fulfill({
            status: 409,
            json: {
              json: {
                defined: false,
                code: "CONFLICT",
                status: 409,
                message: "Computer changed. Refresh files.",
              },
            },
          });
        }
        expect(input.generation).toBe(generation);
        expect(input.rootId).toBe("sandbox-fixture-computer");
        return route.fulfill({
          json: {
            json:
              name === "list"
                ? { context: context(), entries: [{ path: "notes.md", kind: "file", size: 17 }] }
                : fileBody(context(), "Workspace notes after wake\n"),
          },
        });
      }
      await route.fallback();
    });
    await page.goto(`/app/${botId}`);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    await openAgentComputer(page);
    const pane = page.getByTestId("side-panel");
    const initialDescribes = describes;
    await openView(page, view);
    await pane.getByRole("button", { name: "notes.md", exact: true }).click();
    await expect(pane.locator("[data-ide-editor]")).toContainText("Workspace notes after wake");
    await expect(pane.getByRole("alert")).toHaveCount(0);
    // Strict Mode replays the opening effect; both stale requests must be refused.
    expect(lists).toEqual([1, 1, 2]);
    expect(reads).toEqual([2, 3]);
    expect(describes - initialDescribes).toBe(2);
    await captureScreenshot(page, testInfo, `workspace-${view.toLowerCase()}-wake-recovery`);
  });
}
