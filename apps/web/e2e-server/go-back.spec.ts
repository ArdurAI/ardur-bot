import { execSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { composer, connectModel, runCommand, signUp } from "../e2e/first-start";
import { captureScreenshot } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";
import { chooseInLastRelease } from "./last-release";

const { MODEL_HOST = "", MODEL_PORT = "0", UPGRADE = "", GO_BACK = "" } = process.env;

/** Runs one of the guide's commands while the page is closed, and opens the chat again. */
async function replaceServer(page: Page, command: string, chat: string) {
  await page.goto("about:blank");
  execSync(command, { stdio: "inherit" });
  await expect(async () => {
    await page.goto(chat);
    await expect(composer(page)).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 180_000 });
}

/** Starts on the last published release, in a checkout. */
test("going back after an upgrade brings the state of the backup", async ({ page }, testInfo) => {
  test.setTimeout(40 * 60_000);
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    await page.goto("/sign-up");
    await signUp(page, "owner@example.test");
    await connectModel(page, `http://${MODEL_HOST}:${model.port}/v1`, chooseInLastRelease);
    await runCommand(page, "printf 'kettle-%s' 42 | tee ~/tea.txt", "kettle-42", 240_000);
    const chat = new URL(page.url()).pathname;
    const said = (text: string) => page.getByRole("main").getByText(text);

    await replaceServer(page, UPGRADE, chat);
    await expect(said("kettle-42").last()).toBeVisible();
    await runCommand(page, "printf 'later-%s' 7 | tee ~/later.txt", "later-7", 240_000);
    await captureScreenshot(page, testInfo, "server-before-going-back");

    await replaceServer(page, GO_BACK, chat);
    await expect(said("kettle-42").last()).toBeVisible();
    await expect(said("later-7")).toHaveCount(0);
    // The bot has the file of the backup, and not the one that came after it.
    const look = "test -e ~/later.txt || sed s/^/again-/ ~/tea.txt";
    await runCommand(page, look, "again-kettle-42", 240_000);
    await captureScreenshot(page, testInfo, "server-gone-back");
  } finally {
    model.close();
  }
});
