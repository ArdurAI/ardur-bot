import { execFileSync, execSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { composer, firstStart, runCommand } from "../e2e/first-start";
import { captureScreenshot, openUserSettings } from "../e2e/helpers";
import { settingsSections, watch } from "../e2e/page-watch";
import { startStandInModel } from "../e2e/stand-in-model";

const { INSTALL = "", REPLACE_CONTAINERS = "" } = process.env;

/** What the Boards page rightly says on a server without a board program. */
const BOARDS: Record<string, string> = {
  images: "Open the desktop app to use this board.",
  compose: "Beads is not installed on this computer",
};

/** The computers of the bots. They are not part of the Compose file. */
function computers() {
  const filter = "label=ardurbot.managed=true";
  const args = ["ps", "--filter", filter, "--format", "{{.ID}}"];
  return execFileSync("docker", args, { encoding: "utf8" }).split("\n").filter(Boolean);
}

test("a new server answers, runs a command in a container, and keeps it all", async ({
  page,
}, testInfo) => {
  expect(Object.keys(BOARDS)).toContain(INSTALL);
  // The containers reach this machine only when the model listens on every address.
  const model = await startStandInModel("0.0.0.0");
  try {
    await page.goto("/sign-up");
    const address = `http://host.docker.internal:${model.port}/v1`;
    await firstStart(page, "owner@example.test", address);
    await captureScreenshot(page, testInfo, "server-first-bot");

    // The first command starts the bot's computer and leaves a file in its home.
    await runCommand(page, "echo kettle-$((40+2)) | tee ~/tea.txt", "kettle-42", 240_000);
    const before = computers();
    expect(before).toHaveLength(1);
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
    // New containers below cut connections, which is no finding.
    const problems = seen.problems.filter((line) => !line.includes(BOARDS[INSTALL]!));
    console.log(JSON.stringify({ problems: seen.problems, doubts: seen.doubts }, null, 2));

    // As in an update, every service gets a new container. What is not in a volume is gone.
    await page.goto("about:blank");
    execSync(REPLACE_CONTAINERS, { stdio: "inherit" });
    await expect(async () => {
      await page.goto(chat);
      await expect(composer(page)).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
    await expect(page.getByRole("main").getByText("kettle-42").last()).toBeVisible();
    await runCommand(page, "echo teapot-$(cat ~/tea.txt)", "teapot-kettle-42", 240_000);
    expect(computers()).toEqual(before);
    await captureScreenshot(page, testInfo, "server-new-containers");
    expect(problems).toEqual([]);
  } finally {
    model.close();
  }
});
