import { expect, type Page, test } from "@playwright/test";
import { composer, firstStart, runCommand } from "../e2e/first-start";
import { captureScreenshot } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";
import { openWorkspaceView } from "../e2e/workspace-view";

const { MODEL_HOST = "host.docker.internal", MODEL_PORT = "0" } = process.env;

test("bot screen", async ({ page }, testInfo) => {
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  let n = 0;
  const shot = (name: string) => captureScreenshot(page, testInfo, `screen-${String(++n).padStart(2, "0")}-${name}`);
  const step = async (name: string, work: () => Promise<unknown>) => {
    const start = Date.now();
    try {
      const said = await work();
      console.log(`TRIAL OK ${name} ${Date.now() - start}ms ${said ?? ""}`);
    } catch (error) {
      console.log(`TRIAL FAILED ${name} ${Date.now() - start}ms ${String(error).slice(0, 1200)}`);
    }
    await shot(name.replaceAll(/\W+/g, "-")).catch(() => undefined);
  };
  page.on("console", (line) => line.type() === "error" && console.log("PAGE", line.text().slice(0, 300)));
  page.on("pageerror", (error) => console.log("PAGEERROR", String(error).slice(0, 300)));
  page.on("response", (answer) => {
    if (answer.status() >= 400) console.log("HTTP", answer.status(), answer.url().slice(0, 160));
  });
  page.setDefaultTimeout(30_000);
  page.on("requestfailed", (r) => console.log("LOST", r.method(), r.url().slice(0, 120), r.failure()?.errorText));
  try {
    await page.goto("/sign-up");
    await firstStart(page, "owner@example.test", `http://${MODEL_HOST}:${model.port}/v1`);
    await runCommand(page, "printf 'kettle-%s' 42", "kettle-42", 240_000);
    const chrome = page.getByTestId("computer-chrome");
    const screen = page.frameLocator('iframe[title="Bot screen"]').locator("canvas");
    const pane = page.getByTestId("side-panel");

    await step("open xterm", () =>
      runCommand(page, "setsid -f xterm -fs 14 -geometry 90x30+40+40 >/dev/null 2>&1; printf 'open-%s' 1", "open-1"));
    await step("see processes", () => runCommand(page, "pgrep -a xterm; printf 'seen-%s' 2", "seen-2"));
    await step("preview", async () => {
      await openWorkspaceView(page, "Screen");
      await expect(pane.locator('iframe[title="Bot screen preview"]')).toBeVisible({ timeout: 60_000 });
      await expect(page.frameLocator('iframe[title="Bot screen preview"]').locator("canvas")).toBeVisible();
      await page.waitForTimeout(3_000);
    });
    await step("full window", async () => {
      await pane.getByTestId("computer-preview").hover();
      await pane.getByTestId("computer-preview-open").click();
      await expect(screen).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(3_000);
    });
    await step("take control", async () => {
      await chrome.getByRole("button", { name: "Take control" }).click();
      await expect(chrome.getByText("You have control")).toBeVisible();
      await page.waitForTimeout(3_000);
    });
    await step("type", async () => {
      // The browser of the bot is in front. The bar below brings the other window forward.
      const box = (await screen.boundingBox())!;
      await screen.click({ position: { x: box.width * 0.33, y: box.height * 0.98 } });
      await page.waitForTimeout(1_000);
      await shot("window-in-front");
      await screen.click({ position: { x: box.width * 0.2, y: box.height * 0.3 } });
      await page.keyboard.type("echo written by hand > ~/hand.txt", { delay: 40 });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(2_000);
    });
    await step("release", async () => {
      await chrome.getByRole("button", { name: "Release", exact: true }).click();
      await expect(chrome.getByText("You have control")).toBeHidden();
    });
    await step("close", async () => {
      await page.waitForTimeout(1_000);
      const close = page.getByRole("button", { name: "Close computer" });
      if (await close.isVisible()) await close.click();
      await expect(page.getByTestId("computer-viewport")).toBeHidden();
    });
    await step("bot reads", () => runCommand(page, "cat ~/hand.txt; printf 'read-%s' 3", "written by hand"));

    await step("bot asks", async () => {
      await composer(page).fill('tool: request_takeover {"reason":"Please sign in"}');
      await composer(page).press("Enter");
      await expect(page.getByTestId("computer-card").last()).toBeVisible({ timeout: 60_000 });
    });
    await step("open from card", async () => {
      await page.getByTestId("computer-card-open").last().click();
      await expect(screen).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(3_000);
    });
    await step("type for the bot", async () => {
      // The browser of the bot is in front. The bar below brings the other window forward.
      const box = (await screen.boundingBox())!;
      await screen.click({ position: { x: box.width * 0.33, y: box.height * 0.98 } });
      await page.waitForTimeout(1_000);
      await shot("window-in-front");
      await screen.click({ position: { x: box.width * 0.2, y: box.height * 0.3 } });
      await page.keyboard.type("echo signed in by hand > ~/sign.txt", { delay: 40 });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(1_000);
    });
    await step("done", async () => {
      await page.getByRole("button", { name: "I’m done", exact: true }).last().click();
      await expect(page.getByTestId("computer-viewport")).toBeHidden();
      await expect(page.getByRole("main").getByText("Thank you for signing in.").last()).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(4_000);
      return (await page.getByRole("main").innerText()).slice(-400);
    });
    await step("bot reads again", () => runCommand(page, "cat ~/sign.txt; printf 'read-%s' 4", "signed in by hand"));

    await step("browser tool", async () => {
      await composer(page).fill('tool: browser_navigate {"url":"http://127.0.0.1:9/"}');
      await composer(page).press("Enter");
      await page.waitForTimeout(20_000);
      return (await page.getByRole("main").innerText()).slice(-500);
    });
    await step("computer tool", async () => {
      await composer(page).fill("tool: computer_observe {}");
      await composer(page).press("Enter");
      await page.waitForTimeout(15_000);
      return (await page.getByRole("main").innerText()).slice(-500);
    });

    await step("terminal", async () => {
      await openWorkspaceView(page, "Terminal");
      await pane.getByRole("button", { name: "Take control" }).click();
      await expect(pane.getByRole("region", { name: "Terminal", exact: true })).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(2_000);
      await page.getByRole("textbox", { name: "Terminal", exact: true }).focus();
      await page.keyboard.type("expr 40 + 2 > ~/term.txt; cat ~/hand.txt; whoami; pwd", { delay: 30 });
      await page.keyboard.press("Enter");
      await expect(pane.locator(".xterm-accessibility-tree")).toContainText("written by hand");
      return (await pane.locator(".xterm-accessibility-tree").innerText()).trim().slice(0, 500);
    });
    await step("message while in control", async () => {
      await composer(page).fill("run: printf 'while-%s' 5");
      await composer(page).press("Enter");
      await page.waitForTimeout(15_000);
      return (await page.getByRole("main").innerText()).slice(-400);
    });
    await step("release terminal", async () => {
      page.once("dialog", (dialog) => void dialog.accept());
      await pane.getByRole("button", { name: "Release", exact: true }).click();
      await page.waitForTimeout(10_000);
      return (await page.getByRole("main").innerText()).slice(-400);
    });
    await step("bot reads the terminal's file", () => runCommand(page, "cat ~/term.txt; printf 'read-%s' 6", "42"));
    await step("after reload", async () => {
      await page.reload();
      await openWorkspaceView(page, "Screen");
      await expect(pane.locator('iframe[title="Bot screen preview"]')).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(3_000);
    });
  } finally {
    model.close();
  }
});
