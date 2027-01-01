import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { selectCatalogModel } from "./catalog-model-picker";
import { STAND_IN_MODEL } from "./stand-in-model";

/** The message field of the chat that is open. */
export const composer = (page: Page) => page.locator('textarea[name="chat-message"]');

/** Goes through the first start with a real server: account, model, and the first bot. */
export async function firstStart(page: Page, email: string, modelUrl: string) {
  await signUp(page, email);
  await connectModel(page, modelUrl);
}

export async function signUp(page: Page, email: string) {
  await page.getByPlaceholder("Your name").fill("First Person");
  await page.getByPlaceholder("Your email address").fill(email);
  await page.getByPlaceholder("Password").fill("password12");
  await page.getByRole("button", { name: "Create account" }).click();
}

const chooseOwnServer = (page: Page) => selectCatalogModel(page, "openai-compatible");

/** Connects the model on the page after the first sign-in, and waits for the first bot. */
export async function connectModel(page: Page, modelUrl: string, choose = chooseOwnServer) {
  const heading = page.getByRole("heading", { name: "Connect a model" });
  await expect(heading).toBeVisible({ timeout: 30_000 });
  await choose(page);
  await page.getByLabel("OpenAI-compatible server URL").fill(modelUrl);
  await page.getByRole("button", { name: "Find models" }).click();
  const found = page.getByRole("combobox", { name: "Models from server" });
  await expect(found).toContainText(STAND_IN_MODEL, { timeout: 15_000 });
  await page.getByRole("button", { name: "Continue", exact: true }).click();

  const skip = page.getByRole("button", { name: "Skip", exact: true });
  await expect(composer(page).or(skip).first()).toBeVisible({ timeout: 30_000 });
  if (await skip.isVisible()) await skip.click();
  await expect(composer(page)).toBeEnabled({ timeout: 30_000 });
}

/** Lets the bot run one command. The answer must not stand in the question already. */
export async function runCommand(page: Page, command: string, answer: string, timeout = 90_000) {
  await composer(page).fill(`run: ${command}`);
  await composer(page).press("Enter");
  const said = page.getByRole("main").getByText(answer).last();
  await expect(said).toBeVisible({ timeout });
}
