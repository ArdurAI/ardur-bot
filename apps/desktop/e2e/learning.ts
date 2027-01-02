import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer } from "../../web/e2e/first-start";
import { openUserSettings } from "../../web/e2e/helpers";

const LEARNED = "Learned: tea goes into the blue cup";

async function openLearning(page: Page) {
  await openUserSettings(page, "learning");
  return page.getByTestId("learning-inbox");
}

/** Asks the bot for its notes about the cup, and gives the answer. */
async function recall(page: Page) {
  const answers = page.getByRole("main").getByText("The command said:");
  const before = await answers.count();
  await composer(page).fill('tool: recall_memory {"query":"blue cup"}');
  await composer(page).press("Enter");
  await expect(answers).toHaveCount(before + 1, { timeout: 90_000 });
  return answers.last();
}

/** A turn leads to a suggestion. Approved, the bot finds it in its notes; undone, it is gone. */
export async function useLearning(page: Page, picture: (name: string) => string) {
  let inbox = await openLearning(page);
  const learns = inbox.getByRole("switch", { name: "Learning for this space" });
  await expect(learns).not.toBeChecked();
  await learns.click();
  await expect(learns).toBeChecked();
  await page.keyboard.press("Escape");

  await composer(page).fill("remember: tea goes into the blue cup");
  await composer(page).press("Enter");
  const hello = page.getByRole("main").getByText("Hello from the stand-in model.");
  await expect(hello).toBeVisible({ timeout: 90_000 });

  inbox = await openLearning(page);
  const waiting = inbox.getByTestId("learning-waiting").locator("article");
  await expect(waiting).toHaveCount(1, { timeout: 60_000 });
  await expect(waiting).toContainText(LEARNED);
  await page.screenshot({ path: picture("suggestion") });
  await page.keyboard.press("Escape");
  await expect(await recall(page)).not.toContainText(LEARNED);

  await openLearning(page);
  await waiting.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(inbox.getByText("Nothing to review.", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(await recall(page)).toContainText(LEARNED);
  await page.screenshot({ path: picture("remembered") });

  inbox = await openLearning(page);
  await inbox.getByRole("tab", { name: "Timeline", exact: true }).click();
  await inbox.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(inbox.getByText("Undone", { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: picture("undone") });
  await page.keyboard.press("Escape");
  await expect(await recall(page)).not.toContainText(LEARNED);
}
