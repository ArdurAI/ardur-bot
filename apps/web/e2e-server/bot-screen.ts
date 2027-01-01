import type { Page, Request, TestInfo } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer, runCommand } from "../e2e/first-start";
import { captureScreenshot } from "../e2e/helpers";
import { openWorkspaceView } from "../e2e/workspace-view";

/** Opens the screen for the first time. Nobody on the server may lose the connection by that. */
async function look(page: Page, testInfo: TestInfo) {
  const lost: string[] = [];
  const note = (request: Request) => {
    const reason = request.failure()?.errorText;
    // The page itself gives up a request that it no longer needs. And this browser runs beside
    // Docker, so it notices each new network there; a browser on another computer does not.
    if (reason === "net::ERR_ABORTED" || reason === "net::ERR_NETWORK_CHANGED") return;
    lost.push(`${request.url()} ${reason}`);
  };
  page.on("requestfailed", note);
  await openWorkspaceView(page, "Screen");
  const preview = page.frameLocator('iframe[title="Bot screen preview"]');
  await expect(preview.locator("canvas")).toBeVisible({ timeout: 60_000 });
  await captureScreenshot(page, testInfo, "server-bot-screen");
  page.off("requestfailed", note);
  expect(lost).toEqual([]);
  // That notice comes a few seconds late and would stop the next screen while it loads.
  await page.waitForTimeout(5_000);
}

/** Types a command into the terminal window on the bot's screen, like a person at the computer. */
async function typeOnScreen(page: Page, command: string) {
  // The screen to look at is replaced by one that takes the mouse and the keyboard.
  const frame = page.frameLocator('iframe[title="Bot screen"][src*="/session/control/"]');
  const screen = frame.locator("canvas");
  await expect(screen).toBeVisible({ timeout: 60_000 });
  const box = (await screen.boundingBox())!;
  // The browser of the bot can be in front. The bar below brings the other window forward.
  await screen.click({ position: { x: box.width * 0.33, y: box.height * 0.98 } });
  await page.waitForTimeout(1_000);
  await screen.click({ position: { x: box.width * 0.2, y: box.height * 0.3 } });
  await page.keyboard.type(command, { delay: 40 });
  await page.keyboard.press("Enter");
}

async function typeInTerminal(page: Page, command: string, answer: string) {
  const pane = page.getByTestId("side-panel");
  await expect(pane.getByRole("region", { name: "Terminal", exact: true })).toBeVisible();
  const shown = pane.locator(".xterm-accessibility-tree");
  await expect(shown).toContainText("$", { timeout: 30_000 });
  await page.getByRole("textbox", { name: "Terminal", exact: true }).focus();
  await page.keyboard.type(command, { delay: 30 });
  await page.keyboard.press("Enter");
  await expect(shown).toContainText(answer);
}

/** Watches the bot's screen, takes control and gives it back. Then the bot asks for help there. */
export async function walkScreen(page: Page, testInfo: TestInfo) {
  const terminal = "setsid -f xterm -geometry 90x30+40+40 >/dev/null 2>&1";
  await runCommand(page, `${terminal}; printf 'open-%s' 1`, "open-1");
  await look(page, testInfo);

  const pane = page.getByTestId("side-panel");
  const chrome = page.getByTestId("computer-chrome");
  await pane.getByTestId("computer-preview").hover();
  await pane.getByTestId("computer-preview-open").click();
  await chrome.getByRole("button", { name: "Take control" }).click();
  await expect(chrome.getByText("You have control")).toBeVisible();
  await typeOnScreen(page, "echo written by hand > ~/hand.txt");
  await captureScreenshot(page, testInfo, "server-bot-screen-control");
  await chrome.getByRole("button", { name: "Release", exact: true }).click();
  await expect(chrome).toBeHidden();
  await runCommand(page, "cat ~/hand.txt; printf 'read-%s' 2", "written by hand");

  await composer(page).fill('tool: request_takeover {"reason":"Please sign in"}');
  await composer(page).press("Enter");
  await page.getByTestId("computer-card-open").last().click({ timeout: 60_000 });
  await typeOnScreen(page, "echo signed in by hand > ~/sign.txt");
  await page.getByRole("button", { name: "I’m done", exact: true }).last().click();
  const thanks = page.getByRole("main").getByText("Thank you for signing in.");
  await expect(thanks).toBeVisible({ timeout: 60_000 });
  await runCommand(page, "cat ~/sign.txt; printf 'read-%s' 3", "signed in by hand");

  await openWorkspaceView(page, "Terminal");
  await pane.getByRole("button", { name: "Take control" }).click();
  await typeInTerminal(page, "cat ~/sign.txt", "signed in by hand");
  await typeInTerminal(page, "KEPT=here; expr 40 + 1", "41");
  // A message starts a turn of the bot. The person keeps control, and the terminal stays. A new
  // terminal would not know the word.
  await runCommand(page, "printf 'while-%s' 4", "A person has control of this computer");
  await typeInTerminal(page, "echo $KEPT-still", "here-still");
  await captureScreenshot(page, testInfo, "server-bot-terminal");
  page.once("dialog", (dialog) => void dialog.accept());
  await pane.getByRole("button", { name: "Release", exact: true }).click();
  await expect(pane.getByRole("button", { name: "Take control" })).toBeVisible();
  await pane.getByRole("button", { name: "Close panel", exact: true }).click();
}
