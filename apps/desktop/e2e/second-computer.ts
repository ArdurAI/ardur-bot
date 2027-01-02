import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer, runCommand } from "../../web/e2e/first-start";
import { openUserSettings } from "../../web/e2e/helpers";
import { openWorkspaceView } from "../../web/e2e/workspace-view";
import type { startStandInMachine } from "./stand-in-machine";

type Walk = {
  /** The data folder of the app. */
  data: string;
  machine: Awaited<ReturnType<typeof startStandInMachine>>;
  picture: (name: string) => string;
};

const NAME = "Tea room";

/** Adds the machine in the settings. Its host key is not known at first, and the page says so. */
async function addMachine(page: Page, { data, machine, picture }: Walk) {
  const settings = await openUserSettings(page, "computer");
  await settings.getByRole("button", { name: "Add computer", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Add computer" });
  await form.getByLabel("Connection type").selectOption("ssh");
  await form.getByLabel("Name", { exact: true }).fill(NAME);
  await form.getByLabel("Host", { exact: true }).fill("127.0.0.1");
  await form.getByLabel("User", { exact: true }).fill(machine.user);
  await form.getByLabel("Authentication").selectOption("private-key");
  await form.getByLabel("Private key path on this computer").fill(machine.key);
  await form.getByText("Advanced", { exact: true }).click();
  await form.getByLabel("Port", { exact: true }).fill(String(machine.port));
  await form.getByLabel("Remote base directory").fill(machine.homes);
  await page.screenshot({ path: picture("form") });
  await form.locator('button[type="submit"]').click();
  await expect(form).toBeHidden({ timeout: 60_000 });

  const row = settings.locator("[data-fleet-target]").filter({ hasText: NAME });
  const test = row.getByRole("button", { name: "Test", exact: true });
  await test.click();
  await expect(row).toContainText("host key is not known yet", { timeout: 60_000 });
  await page.screenshot({ path: picture("host-key") });
  const fleet = path.join(data, "fleet");
  await mkdir(fleet, { recursive: true });
  await appendFile(path.join(fleet, "known_hosts"), machine.knownHost);
  await test.click();
  await expect(row).toContainText("Running", { timeout: 60_000 });
  await page.screenshot({ path: picture("added") });
  return settings;
}

/** The bot still saves its files after it has answered. */
async function turnEnds(page: Page) {
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toHaveCount(0, { timeout: 60_000 });
}

/** The Files panel asks the machine itself, so it names the same problem. */
async function expectFilesProblem(page: Page, message: string) {
  const files = page.getByTestId("side-panel");
  await files.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(files.getByRole("alert")).toContainText(message, { timeout: 60_000 });
}

/** Sends a command that cannot run, and waits for the message that says why. */
async function expectProblem(page: Page, command: string, message: string) {
  await composer(page).fill(`run: ${command}`);
  await composer(page).press("Enter");
  const problem = page.getByTestId("composer-error");
  await expect(problem).toContainText(message, { timeout: 120_000 });
}

/** A bot moves to the second machine with its files and works there. */
export async function useSecondComputer(page: Page, walk: Walk) {
  const { machine, picture } = walk;
  await runCommand(page, "echo oolong > tea.txt; printf 'poured-%s' 3", "poured-3");

  const settings = await addMachine(page, walk);
  const computer = settings.getByTestId("computer-profiles-settings").locator("section").first();
  await computer.getByLabel("Connection", { exact: true }).selectOption({ label: NAME });
  await computer.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alertdialog")).toBeHidden({ timeout: 120_000 });
  await page.screenshot({ path: picture("moved") });
  await page.keyboard.press("Escape");

  await runCommand(page, "pwd", "/tea-room/");
  await runCommand(page, "rev tea.txt", "gnoloo");
  await openWorkspaceView(page, "Files");
  const files = page.getByTestId("side-panel");
  const file = files.getByRole("button", { name: "tea.txt", exact: true });
  await expect(file).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: picture("files") });

  // The machine is switched off for a while.
  await turnEnds(page);
  machine.stop();
  await expectFilesProblem(page, "Could not reach this bot's computer");
  await page.screenshot({ path: picture("files-off") });
  await expectProblem(page, "printf 'lost-%s' 5", "Could not reach this bot's computer");
  await page.screenshot({ path: picture("off") });
  machine.start();
  await runCommand(page, "printf 'again-%s' 4", "again-4");
  await expect(file).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: picture("again") });

  // It is on, but it no longer takes the key.
  await turnEnds(page);
  await machine.refuse();
  await expectFilesProblem(page, "Could not connect to this bot's computer");
  await expectProblem(page, "printf 'shut-%s' 6", "Could not connect to this bot's computer");
  await page.screenshot({ path: picture("refused") });
  await machine.allow();
  await runCommand(page, "printf 'open-%s' 7", "open-7");
}
