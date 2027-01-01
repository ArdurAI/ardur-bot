import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { selectCatalogModel } from "../../web/e2e/catalog-model-picker";
import { composer, runCommand, signUp } from "../../web/e2e/first-start";
import { startStandInModel } from "../../web/e2e/stand-in-model";
import { OLLAMA_MODEL } from "../../web/e2e/stand-in-ollama";

/** A first start with Ollama: connect it, pull a model, and chat. Then Ollama stops for a while. */
export async function chatWithOllama(page: Page, email: string, picture: (name: string) => string) {
  let ollama = await startStandInModel();
  const { port } = ollama;
  try {
    await signUp(page, email);
    const heading = page.getByRole("heading", { name: "Connect a model" });
    await expect(heading).toBeVisible({ timeout: 30_000 });
    await selectCatalogModel(page, "ollama");
    const address = page.getByLabel("Ollama server URL");
    await expect(address).toHaveValue("http://127.0.0.1:11434");
    await address.fill(`http://127.0.0.1:${port}`);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    await expect(page.getByText("No models installed. Pull one to start.")).toBeVisible();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Pull model", { exact: true }).click();
    await page.getByLabel("Model name", { exact: true }).fill(OLLAMA_MODEL);
    await page.screenshot({ path: picture("pull") });
    await page.getByRole("button", { name: "Pull", exact: true }).click();
    await expect(page.getByLabel("Installed models")).toContainText("tea-leaf");
    await page.screenshot({ path: picture("pulled") });
    await page.getByRole("button", { name: "Use this model" }).click();

    const skip = page.getByRole("button", { name: "Skip", exact: true });
    await expect(composer(page).or(skip).first()).toBeVisible({ timeout: 30_000 });
    if (await skip.isVisible()) await skip.click();
    await expect(composer(page)).toBeEnabled({ timeout: 30_000 });
    await runCommand(page, "echo kettle-$((40+2))", "kettle-42");
    await page.screenshot({ path: picture("chat") });

    ollama.close();
    await composer(page).fill("are you there?");
    await composer(page).press("Enter");
    const problem = page.getByTestId("composer-error");
    await expect(problem).toContainText("Ollama is not running", { timeout: 90_000 });
    await page.screenshot({ path: picture("stopped") });
    ollama = await startStandInModel("127.0.0.1", port);
    ollama.ollama.installed.add(OLLAMA_MODEL);
    await problem.getByRole("button", { name: "Retry" }).click();
    await expect(composer(page)).toHaveValue(/^Continue the interrupted run/);
    await runCommand(page, "echo teapot-$((50+5))", "teapot-55");
  } finally {
    ollama.close();
  }
}
