import type { CommandBlock } from "@ardurbot/contracts";
import { COMMAND_REFUSALS } from "@ardurbot/contracts";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";

test("rerun remains disabled when current access cannot be checked", async ({ page }) => {
  let deny: (() => void) | undefined;
  await page.route("**/rpc/commands/open", async (route) => {
    await new Promise<void>((resolve) => {
      deny = resolve;
    });
    await route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Unavailable" } });
  });
  await page.goto("/e2e/fixtures/command-blocks.html");
  const block = page.getByTestId("command-block").first();
  await block.getByRole("button", { name: /Ran/ }).click();
  await expect(block.getByRole("button", { name: "Rerun", exact: true })).toBeDisabled();
  await expect.poll(() => typeof deny).toBe("function");
  deny!();
  await expect(
    block.getByText("Rerun is unavailable; reopen this block to check again."),
  ).toBeVisible();
  await expect(block.getByRole("button", { name: "Rerun", exact: true })).toBeDisabled();
});

test("command blocks fold, show inert output, search a run and export a log", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/commands/**", async (route) => {
    expect(route.request().headers()["x-ardurbot-space-id"]).toBe("space-1");
    const procedure = new URL(route.request().url()).pathname.split("/").at(-1);
    const json =
      procedure === "export"
        ? { text: "Run: run-1\n[Redacted export]\nexit 0\n", filename: "run-run-1.log" }
        : procedure === "list"
          ? { blocks: [] }
          : {
              rerunDisabledReason: "The computer or its workspace changed since this command ran.",
            };
    await route.fulfill({ json: { json } });
  });
  await page.goto("/e2e/fixtures/command-blocks.html");
  const block = page.getByTestId("command-block").first();
  const toggle = block.getByRole("button", { name: /Ran/ });
  await expect(toggle).toContainText("Ran pnpm test in ~/work · 12 s · exit 0");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("Completion not recorded")).toBeVisible();
  await expect(block.getByText("Tests passed.", { exact: false })).not.toBeVisible();
  const foldedHeight = (await block.boundingBox())!.height;
  await captureScreenshot(page, testInfo, "command-blocks-folded");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(block.locator("pre")).toContainText("stdout:");
  await expect(block.locator("pre")).toContainText("stderr:");
  await expect(block.locator("pre")).toContainText("<script>");
  expect(await page.evaluate(() => "commandExecuted" in window)).toBe(false);
  await expect(block.getByRole("button", { name: "Rerun", exact: true })).toBeDisabled();
  await block.getByLabel("Search run output").fill("missing");
  await block.getByRole("button", { name: "Search", exact: true }).click();
  await expect(block.getByText("No matching output.")).toBeVisible();
  const downloaded = page.waitForEvent("download");
  await block.getByRole("button", { name: "Export run", exact: true }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe("run-run-1.log");
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString("utf8")).toContain("[Redacted export]");
  await captureScreenshot(page, testInfo, "command-blocks-expanded");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.poll(async () => (await block.boundingBox())!.height).toBe(foldedHeight);
  await expect(block.getByRole("button", { name: "Export run", exact: true })).not.toBeVisible();
});

test("conversation command refusals use the selected language", async ({ page }, testInfo) => {
  const match: CommandBlock = {
    commandId: "refused-path-command",
    runId: "run-1",
    attemptId: null,
    executionId: "execution-2",
    command: "cat ../outside.txt",
    cwd: "~/work",
    computerId: null,
    computer: null,
    startedAt: null,
    durationMs: null,
    exitCode: null,
    outcome: "cancelled",
    stdout: null,
    stderr: null,
    error: COMMAND_REFUSALS["file-location"],
    refusalId: "file-location",
    redacted: false,
    truncated: false,
    replayOf: null,
    rerunDisabledReason: null,
  };
  await page.route("**/rpc/commands/open", (route) =>
    route.fulfill({ status: 403, json: { code: "FORBIDDEN" } }),
  );
  await page.route("**/rpc/commands/list", async (route) => {
    expect(route.request().headers()["x-ardurbot-space-id"]).toBe("space-1");
    expect(route.request().postDataJSON()).toEqual({
      json: { runId: "run-1", query: "registered folder" },
    });
    await route.fulfill({ json: { json: { blocks: [match] } } });
  });
  await page.goto("/e2e/fixtures/command-blocks.html?translated");
  const block = page.getByTestId("command-block").first();
  await block.getByRole("button", { name: /Ran/ }).click();
  await expect(block.locator("pre")).toContainText(
    "Команда не выполнена, потому что её размер превышает 64 КБ. Сохраните код в файл и запустите этот файл.",
  );
  await expect(block.locator("pre")).not.toContainText("This command was not run");
  await captureScreenshot(page, testInfo, "command-refusal-translated");
  await block.getByLabel("Search run output").fill("registered folder");
  await block.getByRole("button", { name: "Поиск", exact: true }).click();
  const result = block.locator("details");
  await expect(result).toHaveCount(1);
  await result.locator("summary").click();
  await expect(result.locator("pre")).toBeVisible();
  await expect(result.locator("pre")).toContainText(
    "Используйте путь внутри папки этого бота или зарегистрированной папки.",
  );
  await expect(result.locator("pre")).not.toContainText(COMMAND_REFUSALS["file-location"]);
  await captureScreenshot(page, testInfo, "command-refusal-search-translated");
});

test("refused commands keep their text and explain the folder boundary", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/commands/open", async (route) => {
    await route.fulfill({
      json: {
        json: {
          rerunDisabledReason: "Run commands inside this bot's folder or a registered folder.",
        },
      },
    });
  });
  await page.goto("/e2e/fixtures/command-blocks.html?refusal");
  const block = page.getByTestId("command-block").first();
  await expect(block).toContainText("git rev-parse HEAD");
  await block.getByRole("button", { expanded: false }).click();
  await expect(block.locator("pre")).toContainText(
    "Run commands inside this bot's folder or a registered folder.",
  );
  await expect(block.locator("pre")).not.toContainText("managed credential variables");
  await expect(block.getByRole("button", { name: "Rerun", exact: true })).toBeDisabled();
  await captureScreenshot(page, testInfo, "command-folder-refusal");
});

test("a command link opens with its output, copies without the clipboard permission and leads back", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `command-link-${stamp}@example.test`, "password12", `Command ${stamp}`);
  await completeOnboarding(page);
  const shared: CommandBlock = {
    commandId: "shared-command",
    runId: "run-1",
    attemptId: "attempt-1",
    executionId: "execution-1",
    command: "pnpm test",
    cwd: "~/work",
    computerId: "computer-1",
    computer: "docker:example-container",
    startedAt: "2026-09-23T12:00:00.000Z",
    durationMs: 12000,
    exitCode: 0,
    outcome: "completed",
    stdout: "Tests passed.\n",
    stderr: null,
    error: null,
    redacted: false,
    truncated: false,
    replayOf: null,
    rerunDisabledReason: null,
  };
  await page.route("**/rpc/commands/open", (route) =>
    route.request().postDataJSON().json.commandId === shared.commandId
      ? route.fulfill({ json: { json: shared } })
      : route.fulfill({ status: 403, json: { code: "FORBIDDEN" } }),
  );
  await page.route("**/rpc/commands/share", (route) =>
    route.fulfill({ json: { json: { path: "/commands/run-1/shared-command?space=space-1" } } }),
  );
  // A page opened over plain http has no clipboard object at all.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  });
  await page.goto("/commands/run-1/shared-command?space=space-1");
  const block = page.getByTestId("command-block");
  await expect(block.locator("pre")).toContainText("Tests passed.");
  await expect(block.getByRole("button", { name: "Rerun", exact: true })).toBeEnabled();
  await expect(page.getByRole("link", { name: "Back to home" })).toBeVisible();
  await block.getByRole("button", { name: "Copy block link", exact: true }).click();
  await expect(page.getByText("Block link copied.")).toBeVisible();
  await captureScreenshot(page, testInfo, "command-link-page");

  await page.goto("/commands/run-1/another-command?space=space-1");
  await expect(page.getByText("This command is not available to this account.")).toBeVisible();
  await captureScreenshot(page, testInfo, "command-link-unavailable");
  await page.getByRole("link", { name: "Back to home" }).click();
  await page.waitForURL(/\/app/);
});
