import type { ElectronApplication, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer } from "../../web/e2e/first-start";
import type { startStandInTools } from "../../web/e2e/stand-in-tools";
import { askForTool, closeSettings, findTool, openSection, reviewTool } from "./tea-extension";

type Opened = { opened?: string };

/** Catches the address that the app hands to the browser of this computer. */
async function catchBrowser(running: ElectronApplication) {
  await running.evaluate(({ shell }) => {
    shell.openExternal = async (url) => {
      (globalThis as Opened).opened = url;
    };
  });
}

/** What a person does in that browser. Returns the text of the page at the end. */
async function inBrowser(running: ElectronApplication, choice: "allow" | "deny") {
  let address = "";
  const look = async () => {
    address = (await running.evaluate(() => (globalThis as Opened).opened)) ?? "";
    return address;
  };
  await expect.poll(look, { timeout: 30_000 }).not.toBe("");
  await running.evaluate(() => {
    (globalThis as Opened).opened = "";
  });
  const links = (await (await fetch(address)).json()) as { allow: string; deny: string };
  return (await fetch(links[choice])).text();
}

async function ask(page: Page, id: string, tea: string) {
  await askForTool(page, "connectors_execute_tool", { id, arguments: { tea } });
  await page.getByRole("button", { name: "Allow once", exact: true }).click({ timeout: 60_000 });
}

/** Adds a tool server by its address, signs in there, and lets the bot use it. */
export async function useToolServer(
  running: ElectronApplication,
  page: Page,
  tools: Awaited<ReturnType<typeof startStandInTools>>,
  picture: (name: string) => string,
) {
  const shot = (name: string) => page.screenshot({ path: picture(name) });
  const said = (text: string) => page.getByRole("main").getByText(text).last();
  await catchBrowser(running);
  let settings = await openSection(page, "mcp");
  await settings.getByRole("button", { name: "Add MCP server" }).click();
  await settings.getByLabel("Server name").fill("Tea house");
  await settings.getByLabel("Server URL").fill(tools.url);
  await settings.getByRole("button", { name: "Add server" }).click();
  const signIn = settings.getByRole("button", { name: "Sign in", exact: true });
  await expect(signIn).toBeVisible({ timeout: 30_000 });
  await shot("added");
  await expect(settings.getByRole("alert")).toHaveCount(0);

  await signIn.click();
  await expect(settings.getByText("Waiting for sign-in in the other window.")).toBeVisible();
  await inBrowser(running, "deny");
  await expect(settings.getByRole("alert")).toHaveText("Sign-in was declined.");
  await expect(settings.getByText(/^(sign-in expired|credential saved)$/)).toHaveCount(0);
  await shot("declined");

  await signIn.click();
  expect(await inBrowser(running, "allow")).toContain("Connected to Tea house.");
  await expect(settings.getByText("signed in", { exact: true })).toBeVisible();
  await expect(settings.getByRole("alert")).toHaveCount(0);
  await shot("signed-in");
  await settings.getByRole("button", { name: "Review tools" }).click();
  await reviewTool(page);
  await closeSettings(page, settings);

  const id = await findTool(page);
  await ask(page, id, "Oolong");
  await expect(said("Oolong needs 5 minutes")).toBeVisible({ timeout: 60_000 });
  await shot("used");

  // The key got too old. Nobody has to notice that.
  tools.expire();
  await ask(page, id, "Sencha");
  await expect(said("Sencha needs 5 minutes")).toBeVisible({ timeout: 60_000 });
  expect(tools.seen.renewed).toBeGreaterThan(0);

  // The bot has lost the tool, and knows what would help.
  tools.signOut();
  await composer(page).fill("repeat: Tools missing until a new sign-in");
  await composer(page).press("Enter");
  await expect(said('"name":"Tea house","page":"Settings → MCP"')).toBeVisible({ timeout: 60_000 });
  await shot("signed-out-there");
  settings = await openSection(page, "mcp");
  await expect(settings.getByText("sign-in expired", { exact: true })).toBeVisible();
  await shot("expired");
  await settings.getByRole("button", { name: "Sign in again" }).click();
  await inBrowser(running, "allow");
  await expect(settings.getByText("signed in", { exact: true })).toBeVisible();
  await closeSettings(page, settings);
  await ask(page, await findTool(page), "Rooibos");
  await expect(said("Rooibos needs 5 minutes")).toBeVisible({ timeout: 60_000 });

  settings = await openSection(page, "mcp");
  await settings.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(signIn).toBeVisible();
  await settings.getByRole("button", { name: "Delete", exact: true }).click();
  await settings.getByRole("button", { name: "Confirm delete", exact: true }).click();
  await expect(settings.getByText("No MCP servers yet.")).toBeVisible();
  await shot("deleted");
}
