import type { ThreadSnapshot } from "@ardurbot/contracts";
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer } from "../../web/e2e/first-start";
import { createBotFromPicker, openNewGroup } from "../../web/e2e/helpers";

const HELLO = "Hello from the stand-in model.";

/** The open group as the server has it. */
async function group(page: Page) {
  const groupId = new URL(page.url()).pathname.split("/").at(-1);
  return page.evaluate(async (id) => {
    const answer = await fetch("/rpc/threads/get", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { groupId: id } }),
    });
    return ((await answer.json()) as { json: ThreadSnapshot }).json;
  }, groupId);
}

/** Every answer once no bot works any more, oldest first, with the name of its bot. */
async function answers(page: Page): Promise<string[]> {
  const thread = await group(page);
  if (thread.activeRuns?.length) return [];
  const names = new Map(thread.members?.map((member) => [member.botId, member.name]));
  return thread.messages.flatMap((message) =>
    message.blocks.flatMap((block) =>
      message.role === "bot" && block.kind === "text"
        ? [`${names.get(message.botId ?? "")}: ${block.text}`]
        : [],
    ),
  );
}

async function say(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveValue("");
}

/** Two bots share a group. One is asked, both are asked, and one asks the other. */
export async function useGroup(page: Page, picture: (name: string) => string) {
  for (const name of ["Tea Maker", "Cup Finder"]) await createBotFromPicker(page, { name });
  await openNewGroup(page);
  const panel = page.getByTestId("side-panel");
  await panel.getByPlaceholder("Name this group").fill("Kitchen");
  await panel.getByRole("button", { name: "Tea Maker" }).click();
  await panel.getByRole("button", { name: "Cup Finder" }).click();
  await panel.getByRole("button", { name: "Create group", exact: true }).click();
  await page.waitForURL(/\/app\/g\/[^/]+$/);
  await expect(composer(page)).toBeEnabled();

  const slow = { timeout: 120_000 };
  const said = (name: string, output: string) =>
    `${name}: The command said: ${JSON.stringify({ stdout: output, stderr: "", code: 0 })}`;
  const greetings = [`Cup Finder: ${HELLO}`, `Tea Maker: ${HELLO}`];
  await say(page, "@Cup Finder run: printf 'cup-%s' 1");
  await expect.poll(() => answers(page), slow).toEqual([said("Cup Finder", "cup-1")]);
  await say(page, "@everyone good morning");
  await expect.poll(async () => (await answers(page)).slice(1).sort(), slow).toEqual(greetings);
  await page.screenshot({ path: picture("everyone") });

  await page.getByRole("button", { name: "Views", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Group settings", exact: true }).click();
  await panel.getByLabel("Coordinator").selectOption({ label: "Tea Maker" });
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await expect(panel).toHaveAttribute("data-panel", "closed");
  const ask = { members: ["Cup Finder"], request: "run: printf 'pot-%s' 3" };
  await say(page, `tool: ask_members ${JSON.stringify(ask)}`);
  // The answer comes back to the one that asked, which then has the last word.
  const asked = expect.stringContaining('Tea Maker: The command said: {"ok":true,"asked":');
  const after = [asked, said("Cup Finder", "pot-3"), `Tea Maker: ${HELLO}`];
  await expect.poll(async () => (await answers(page)).slice(3), slow).toEqual(after);
  await page.screenshot({ path: picture("asked") });
}
