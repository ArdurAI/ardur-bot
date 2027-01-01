import { execFileSync, execSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { composer, firstStart, runCommand } from "../e2e/first-start";
import { captureScreenshot, openUserSettings } from "../e2e/helpers";
import { settingsSections, watch } from "../e2e/page-watch";
import { startStandInModel } from "../e2e/stand-in-model";

// How the containers reach this machine, and how the installed stack is restarted.
const { MODEL_HOST = "host.docker.internal", SERVER_COMPOSE } = process.env;

/** The computers of the bots. They are not part of the Compose file. */
function computers() {
  const filter = "label=ardurbot.managed=true";
  const args = ["ps", "--filter", filter, "--format", "{{.Names}}"];
  return execFileSync("docker", args, { encoding: "utf8" }).split("\n").filter(Boolean);
}

/** The owner of a new server is asked once where bots run. */
async function chooseDocker(page: Page) {
  const question = page.getByText("Where should bots run?", { exact: true });
  await page.addLocatorHandler(question, async () => {
    await page.getByRole("button", { name: "Docker", exact: true }).click();
  });
}

test("a new server answers, runs a command in a container, and keeps it all", async ({
  page,
}, testInfo) => {
  const model = await startStandInModel("0.0.0.0");
  try {
    await chooseDocker(page);
    await page.goto("/sign-up");
    await firstStart(page, "owner@example.test", `http://${MODEL_HOST}:${model.port}/v1`);
    await captureScreenshot(page, testInfo, "server-first-bot");

    // The first command starts the bot's computer.
    await runCommand(page, "echo kettle-$((40+2))", "kettle-42", 240_000);
    expect(computers()).toHaveLength(1);
    await captureScreenshot(page, testInfo, "server-command");

    const chat = new URL(page.url()).pathname;
    const seen = watch(page, (name) => testInfo.outputPath(`${name}.png`));
    const settings = await openUserSettings(page);
    for (const section of await settingsSections(settings)) {
      await seen.visit(`settings ${section}`, async () => {
        await settings.getByTestId(`settings-nav-${section}`).click();
        await expect(settings).toHaveAttribute("data-settings-section", section);
        await seen.settle(settings);
        await seen.inspect(settings, 1280);
        await captureScreenshot(page, testInfo, `server-settings-${section}`);
      });
    }
    // The restart below cuts connections, which is no finding.
    const problems = [...seen.problems];
    console.log(JSON.stringify({ problems, doubts: seen.doubts }, null, 2));

    // What was said, the account and the bot's computer are still there after a restart.
    await page.goto("about:blank");
    execSync(`${SERVER_COMPOSE} restart`, { stdio: "inherit" });
    await expect(async () => {
      await page.goto(chat);
      await expect(composer(page)).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
    await expect(page.getByRole("main").getByText("kettle-42").last()).toBeVisible();
    await runCommand(page, "echo teapot-$((50+5))", "teapot-55", 240_000);
    expect(computers()).toHaveLength(1);
    await captureScreenshot(page, testInfo, "server-after-restart");
    expect(problems).toEqual([]);
  } finally {
    model.close();
  }
});
