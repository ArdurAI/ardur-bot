import { execFileSync, execSync } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { composer, firstStart, runCommand } from "../e2e/first-start";
import { captureScreenshot } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";
import { walkScreen } from "./bot-screen";
import { walkSettings } from "./settings-walk";

const {
  INSTALL = "",
  MODEL_HOST = "host.docker.internal",
  MODEL_PORT = "0",
  REPLACE_CONTAINERS = "",
  SERVER_COMPOSE = "",
} = process.env;

/** The computers of the bots. They are not part of the Compose file. */
function computers() {
  const filter = "label=ardurbot.managed=true";
  const args = ["ps", "--filter", filter, "--format", "{{.ID}}"];
  return execFileSync("docker", args, { encoding: "utf8" }).split("\n").filter(Boolean);
}

/** Long enough that a running turn asks the database in vain. */
const AWAY_MS = 15_000;

/** Sends a command and stops the database for a while as soon as the command runs. */
async function runWithoutDatabase(page: Page, command: string, answer: string) {
  await composer(page).fill(`run: ${command}`);
  await composer(page).press("Enter");
  await page.waitForTimeout(6_000);
  execSync(`${SERVER_COMPOSE} stop postgres`, { stdio: "inherit" });
  await page.waitForTimeout(AWAY_MS);
  execSync(`${SERVER_COMPOSE} start postgres`, { stdio: "inherit" });
  const said = page.getByRole("main").getByText(answer).last();
  await expect(said).toBeVisible({ timeout: 120_000 });
}

/** The server sends no email, so the person who runs it makes the link for a new password. */
function resetLink(email: string) {
  const said = execSync(`${SERVER_COMPOSE} exec -T api pnpm password:reset ${email}`).toString();
  return /^https?:\/\/\S+\/reset-password\?token=\w+$/m.exec(said)?.[0] ?? "";
}

async function resetPassword(page: Page, link: string, password: string) {
  await page.goto(link);
  await page.getByLabel("New password").fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Reset password" }).click();
}

async function forgetPassword(page: Page, email: string) {
  const link = resetLink(email);
  await resetPassword(page, link, "another-kettle-12");
  await expect(page.getByText("Password updated")).toBeVisible();
  // The link works once, and the old sign-in has ended.
  await resetPassword(page, link, "third-kettle-123");
  await expect(page.getByRole("alert")).toHaveText("This reset link is invalid or expired");
  await page.goto("/app");
  await expect(page).toHaveURL(/\/sign-in/);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill("another-kettle-12");
  await page.getByRole("button", { name: "Continue with email" }).click();
  await expect(page).toHaveURL(/\/app/);
  // The next walks sign in with the password of the first start.
  await resetPassword(page, resetLink(email), "password12");
  await expect(page.getByText("Password updated")).toBeVisible();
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

    // The development server has no Compose file of its own.
    if (SERVER_COMPOSE) {
      await walkScreen(page, testInfo);
      await runWithoutDatabase(page, "sleep 40 && printf 'cup-%s' 1", "cup-1");
      // Nobody could record how this one ended. The bot hears that and goes on.
      await runWithoutDatabase(page, "sleep 12 && printf 'cup-%s' 2", "its outcome is unknown");
      await runCommand(page, "printf 'cup-%s' 3", "cup-3");
      await captureScreenshot(page, testInfo, "server-database-was-away");
      await forgetPassword(page, "owner@example.test");
    }
    expect(problems).toEqual([]);
  } finally {
    model.close();
  }
});
