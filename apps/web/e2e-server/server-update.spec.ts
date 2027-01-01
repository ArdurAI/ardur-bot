import { execSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { composer, connectModel, runCommand, signUp } from "../e2e/first-start";
import { captureScreenshot } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";
import { walkSettings } from "./settings-walk";

const { MODEL_PORT = "0", UPDATE = "" } = process.env;

/** 0.1.0-alpha.2 lists the providers first. A later release does not: leave this out then. */
async function chooseOwnServer(page: Page) {
  await page.getByRole("combobox", { name: "Provider" }).click();
  await page.getByRole("option", { name: "OpenAI-compatible" }).click();
}

const ASK_IMAGE =
  "docker ps -q --filter label=ardurbot.managed=true | xargs docker inspect -f '{{.Config.Image}}'";
/** The image of the bot's computer. */
const computerImage = () => execSync(ASK_IMAGE).toString().trim();

/** Starts on the last published release. UPDATE puts this version in its place. */
test("an update keeps the account, the chat and the bot's files", async ({ page }, testInfo) => {
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    await page.goto("/sign-up");
    const address = `http://host.docker.internal:${model.port}/v1`;
    await signUp(page, "owner@example.test");
    await connectModel(page, address, chooseOwnServer);
    await runCommand(page, "printf 'kettle-%s' 42 | tee ~/tea.txt", "kettle-42", 240_000);
    await captureScreenshot(page, testInfo, "server-before-update");
    expect(computerImage()).toMatch(/^ghcr\.io\//);

    const chat = new URL(page.url()).pathname;
    await page.goto("about:blank");
    execSync(UPDATE, { stdio: "inherit" });
    await expect(async () => {
      await page.goto(chat);
      await expect(composer(page)).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
    await expect(page.getByRole("main").getByText("kettle-42").last()).toBeVisible();
    await runCommand(page, "sed s/^/teapot-/ ~/tea.txt", "teapot-kettle-42", 240_000);
    expect(computerImage()).toBe("ardurbot-install/computer:test");
    await captureScreenshot(page, testInfo, "server-after-update");
    expect(await walkSettings(page, testInfo, "images")).toEqual([]);
  } finally {
    model.close();
  }
});
