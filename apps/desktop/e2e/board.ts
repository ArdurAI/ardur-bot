import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer } from "../../web/e2e/first-start";
import { openUserSettings } from "../../web/e2e/helpers";

const column = (page: Page, name: string) => page.locator(`[data-board-column="${name}"]`);

async function openBoard(page: Page) {
  await page.goto(new URL("/app/board", page.url()).href);
  await expect(page.locator("[data-board-column]")).toHaveCount(5, { timeout: 30_000 });
}

async function create(page: Page, title: string, more?: { description: string; blocker: string }) {
  await page.getByRole("button", { name: "New item", exact: true }).first().click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Title").fill(title);
  if (more) {
    await form.getByLabel("Description").fill(more.description);
    await form.getByText("More", { exact: true }).click();
    await form.locator("select[multiple]").selectOption({ label: more.blocker });
  }
  await form.getByRole("button", { name: "New item", exact: true }).click();
  await expect(form).toHaveCount(0, { timeout: 30_000 });
}

/** Starts a board with Beads itself. A person and a bot then create and finish items on it. */
export async function useBoard(page: Page, picture: string) {
  const chat = page.url();
  const settings = await openUserSettings(page);
  await settings.getByTestId("settings-nav-boards").click();
  await settings.getByRole("button", { name: "Start board" }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByText("Start board?")).toBeHidden({ timeout: 60_000 });

  await openBoard(page);
  await create(page, "Boil the water");
  const command = "run: printf 'poured-%s' 3";
  await create(page, "Pour the tea", { description: command, blocker: "Boil the water" });
  await expect(column(page, "blocked")).toContainText("Pour the tea", { timeout: 30_000 });

  await column(page, "ready").getByText("Boil the water").click();
  const item = page.getByRole("dialog");
  const done = item.getByRole("button", { name: "Mark done", exact: true });
  await done.click({ timeout: 30_000 });
  await expect(column(page, "ready")).toContainText("Pour the tea", { timeout: 30_000 });
  await item.getByRole("button", { name: "Undo", exact: true }).click({ timeout: 30_000 });
  await expect(column(page, "blocked")).toContainText("Pour the tea", { timeout: 30_000 });
  await done.click({ timeout: 30_000 });
  await expect(column(page, "done")).toContainText("Boil the water", { timeout: 30_000 });

  await openBoard(page);
  await column(page, "ready").getByText("Pour the tea").click({ timeout: 30_000 });
  const close = item.getByRole("switch", { name: "Close when the bot reports done" });
  await close.click({ timeout: 30_000 });
  await expect(close).toBeChecked({ timeout: 30_000 });
  await item.getByRole("button", { name: /^Send to / }).click({ timeout: 30_000 });
  const answers = page.getByRole("main");
  await expect(answers.getByText("poured-3").last()).toBeVisible({ timeout: 90_000 });

  await page.goto(chat);
  const input = { item: { title: "Wash the cups", type: "task" } };
  await composer(page).fill(`tool: board_create ${JSON.stringify(input)}`);
  await composer(page).press("Enter");
  const created = answers.getByText(/^The command said: .*Wash the cups/);
  await expect(created.last()).toBeVisible({ timeout: 90_000 });

  await openBoard(page);
  await expect(column(page, "ready")).toContainText("Wash the cups", { timeout: 30_000 });
  await expect(column(page, "done")).toContainText("Pour the tea", { timeout: 60_000 });
  await page.screenshot({ path: picture });
}
