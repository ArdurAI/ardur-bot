import { execFileSync, execSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { composer, firstStart, runCommand } from "../e2e/first-start";
import { captureScreenshot } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";
import { walkSettings } from "./settings-walk";

const {
  INSTALL = "",
  MODEL_HOST = "host.docker.internal",
  MODEL_PORT = "0",
  REPLACE_CONTAINERS = "",
} = process.env;

/** The computers of the bots. They are not part of the Compose file. */
function computers() {
  const filter = "label=ardurbot.managed=true";
  const args = ["ps", "--filter", filter, "--format", "{{.ID}}"];
  return execFileSync("docker", args, { encoding: "utf8" }).split("\n").filter(Boolean);
}

test("a new server answers, runs a command in a container, and keeps it all", async ({
  page,
}, testInfo) => {
  // The containers reach this machine only when the model listens on every address.
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    await page.goto("/sign-up");
    const address = `http://${MODEL_HOST}:${model.port}/v1`;
    await firstStart(page, "owner@example.test", address);
    await captureScreenshot(page, testInfo, "server-first-bot");

    // The first command starts the bot's computer and leaves a file in its home.
    await runCommand(page, "printf 'kettle-%s' 42 | tee ~/tea.txt", "kettle-42", 240_000);
    const before = computers();
    expect(before).toHaveLength(1);
    await captureScreenshot(page, testInfo, "server-command");

    const chat = new URL(page.url()).pathname;
    // Before the new containers below cut connections, which is no finding.
    const problems = await walkSettings(page, testInfo, INSTALL);

    // The engine that runs the bots is in the list already. The search must not offer it again.
    const search = page.waitForResponse((answer) => answer.url().endsWith("/rpc/fleet/discover"));
    await page.getByTestId("settings-nav-computer").click();
    const { json: found } = (await (await search).json()) as { json: { kind: string }[] };
    expect(found.filter((engine) => engine.kind === "docker")).toEqual([]);

    // As in an update, every service gets a new container. What is not in a volume is gone.
    await page.goto("about:blank");
    execSync(REPLACE_CONTAINERS, { stdio: "inherit" });
    await expect(async () => {
      await page.goto(chat);
      await expect(composer(page)).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
    await expect(page.getByRole("main").getByText("kettle-42").last()).toBeVisible();
    await runCommand(page, "sed s/^/teapot-/ ~/tea.txt", "teapot-kettle-42", 240_000);
    expect(computers()).toEqual(before);
    await captureScreenshot(page, testInfo, "server-new-containers");
    expect(problems).toEqual([]);
  } finally {
    model.close();
  }
});
