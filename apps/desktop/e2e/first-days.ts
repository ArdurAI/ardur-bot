import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer, runCommand } from "../../web/e2e/first-start";
import type { startStandInModel } from "../../web/e2e/stand-in-model";
import { openWorkspaceView } from "../../web/e2e/workspace-view";

type Days = {
  folder: string;
  model: Awaited<ReturnType<typeof startStandInModel>>;
  picture: (name: string) => string;
};

const HELLO = "Hello from the stand-in model.";

/** Attaches a file and edits one that the bot wrote. The bot reads both. */
async function shareFiles(page: Page, { folder, picture }: Days) {
  const list = path.join(folder, "tea-list.txt");
  await writeFile(list, "green tea\nmint tea\n");
  await page.locator('input[type="file"]').first().setInputFiles(list);
  await expect(page.getByRole("button", { name: "Remove tea-list.txt" })).toBeVisible();
  await composer(page).fill("here is my list");
  await composer(page).press("Enter");
  await expect(page.getByRole("main").getByText(HELLO)).toBeVisible({ timeout: 60_000 });
  // A later message: the bot no longer hears where the file is, only its name.
  await runCommand(page, "cat attachments/tea-list-*.txt", "mint tea");

  await runCommand(page, "echo written by the bot > notes.txt; printf 'saved-%s' 5", "saved-5");
  await openWorkspaceView(page, "Files");
  const files = page.getByTestId("side-panel");
  await files.getByRole("button", { name: "notes.txt", exact: true }).click({ timeout: 30_000 });
  const text = files.locator("[data-ide-editor]");
  await expect(text).toContainText("written by the bot", { timeout: 30_000 });
  await text.fill("changed by the person");
  await files.getByRole("button", { name: "Save", exact: true }).click();
  await expect(files.getByText("Saved", { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: picture("files") });
  await runCommand(page, "cat notes.txt; printf 'read-%s' 6", "changed by the person");
}

/** Finds an old message with the search and opens it. */
async function findMessage(page: Page) {
  const search = page.getByTestId("sidebar-search").getByPlaceholder("Search");
  await search.fill("mint tea");
  const found = page.locator("aside").first().getByText("mint tea");
  await found.first().click({ timeout: 30_000 });
  await expect(page.getByRole("main").getByText("mint tea").first()).toBeInViewport();
  await search.fill("");
}

/** The provider refuses the key. The chat leads to the settings and back to an answer. */
async function repairKey(page: Page, { model, picture }: Days) {
  const answers = page.getByRole("main").getByText(HELLO);
  const before = await answers.count();
  model.keys.refused = true;
  await composer(page).fill("are you there?");
  await composer(page).press("Enter");
  const problem = page.getByTestId("composer-error");
  await expect(problem).toContainText("rejected the connection key", { timeout: 60_000 });
  await page.screenshot({ path: picture("key-refused") });
  await problem.getByRole("button", { name: "Open Settings", exact: true }).click();
  const settings = page.locator('[data-settings-section="models"]');
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  model.keys.refused = false;
  await problem.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(composer(page)).toHaveValue(/^Continue the interrupted run/);
  await composer(page).press("Enter");
  await expect(answers).toHaveCount(before + 1, { timeout: 60_000 });
}

/** Saves a routine that runs at the times of a cron expression. */
export async function saveRoutine(page: Page, cron: string) {
  await openWorkspaceView(page, "Routines");
  await page.getByRole("button", { name: "Create Routine" }).click();
  await page.locator("label:has-text('Name') input").fill("Tea time");
  const task = page.locator("label:has-text('Instruction') textarea");
  await task.fill("run: printf 'steeped-%s' 8");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "On a schedule" }).hover();
  await page.getByRole("menuitem", { name: "Advanced...", exact: true }).click();
  await page.getByLabel("Cron expression").fill(cron);
  await page.getByRole("button", { name: "Save", exact: true }).click();
}

/** A routine runs by itself when its time comes. */
async function waitForRoutine(page: Page, { picture }: Days) {
  await saveRoutine(page, "* * * * *");
  const answer = page.getByRole("main").getByText("steeped-8").first();
  await expect(answer).toBeVisible({ timeout: 120_000 });
  // The run history on the open page knows about it too.
  await expect(page.getByTestId("side-panel").getByText("Done", { exact: true })).toBeVisible();
  await page.screenshot({ path: picture("routine") });
}

/** What a person does in the first days after the first answer. */
export async function useFirstDays(page: Page, days: Days) {
  await shareFiles(page, days);
  await findMessage(page);
  await repairKey(page, days);
  await waitForRoutine(page, days);
}
