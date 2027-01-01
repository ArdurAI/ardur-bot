// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Bundle fixtures contain literal protocol placeholders.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer } from "../../web/e2e/first-start";
import { openUserSettings } from "../../web/e2e/helpers";

const NAME = "tea-timer";

const MANIFEST = {
  manifest_version: "0.3",
  name: NAME,
  version: "1.0.0",
  description: "Says how long tea needs",
  author: { name: "Test" },
  server: {
    type: "node",
    entry_point: "server.js",
    mcp_config: {
      command: "node",
      args: ["${__dirname}/server.js"],
      env: { MINUTES: "${user_config.minutes}", WORD: "${user_config.word}" },
    },
  },
  user_config: {
    minutes: {
      type: "number",
      title: "Minutes",
      description: "How long",
      required: true,
      default: 3,
      min: 1,
      max: 9,
    },
    word: {
      type: "string",
      title: "Secret word",
      description: "Kept private",
      sensitive: true,
      required: true,
    },
  },
  tools: [{ name: "get_steep_time", description: "Says how long a tea needs" }],
};

/** A tool server with one tool. It says only how long the secret word is. */
const SERVER = `
const tool = {
  name: "get_steep_time",
  description: "Says how long a tea needs",
  inputSchema: { type: "object", properties: { tea: { type: "string" } }, required: ["tea"] },
};
function answer({ method, params }) {
  if (method === "initialize") {
    const serverInfo = { name: "tea-timer", version: "1.0.0" };
    return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo };
  }
  if (method === "tools/list") return { tools: [tool] };
  if (method !== "tools/call") return {};
  const { MINUTES, WORD } = process.env;
  const text = params.arguments.tea + " needs " + MINUTES + " minutes, word of " + WORD.length;
  return { content: [{ type: "text", text }] };
}
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const asked = JSON.parse(line);
  if (asked.id === undefined) return;
  console.log(JSON.stringify({ jsonrpc: "2.0", id: asked.id, result: answer(asked) }));
});
`;

/**
 * What a CI machine lacks: a password store, the packed app, and somebody who picks the file.
 * The first and the last stay in place until the app closes.
 */
async function asOnADesktop(running: ElectronApplication, packaged: boolean, file = "") {
  await running.evaluate(
    ({ app, dialog, safeStorage }, { packaged, file }) => {
      Object.defineProperty(app, "isPackaged", { value: packaged, configurable: true });
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
      Object.assign(safeStorage, {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => "gnome_libsecret",
        encryptString: (text: string) => Buffer.from(`locked:${text}`),
        decryptString: (bytes: Buffer) => bytes.toString().replace("locked:", ""),
      });
    },
    { packaged, file },
  );
}

type Section = "extensions" | "import" | "mcp" | "plugins" | "skills";

export async function openSection(page: Page, section: Section) {
  const settings = await openUserSettings(page);
  await settings.getByTestId(`settings-nav-${section}`).click();
  return settings;
}

export async function closeSettings(page: Page, settings: Locator) {
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
}

/** The names of the tool servers that this person's space has now. */
async function toolServers(page: Page) {
  const answer = await page.evaluate(async () => {
    const headers = { "content-type": "application/json" };
    const asked = { method: "POST", headers, body: JSON.stringify({ json: {} }) };
    const response = await fetch("/rpc/mcp/servers/list", asked);
    return (await response.json()) as { json: Array<{ name: string }> };
  });
  return answer.json.map((server) => server.name);
}

/** The files below a folder that contain this text. */
function filesWith(text: string, folder: string) {
  return spawnSync("grep", ["-rlsF", "--", text, folder]).stdout.toString().trim();
}

const chat = (page: Page) => page.getByRole("main");

export async function askForTool(page: Page, name: string, input: unknown) {
  await composer(page).fill(`tool: ${name} ${JSON.stringify(input)}`);
  await composer(page).press("Enter");
}

/** The bot asks before it uses the tool, and the answer has the settings of the extension. */
async function steep(page: Page, id: string, tea: string, minutes: number, letters = 11) {
  await askForTool(page, "connectors_execute_tool", { id, arguments: { tea } });
  await page.getByRole("button", { name: "Allow once", exact: true }).click({ timeout: 60_000 });
  const answer = `${tea} needs ${minutes} minutes, word of ${letters}`;
  await expect(chat(page).getByText(answer).last()).toBeVisible({ timeout: 60_000 });
}

/** The id of the tool that the bot finds now. */
export async function findTool(page: Page, earlier = "") {
  await askForTool(page, "connectors_search_tools", { query: "steep" });
  let id = "";
  const look = async () => {
    const found = (await chat(page).innerText()).matchAll(/"id":\s*"([^"]+:get_steep_time)"/g);
    id = [...found].at(-1)?.[1] ?? "";
    return id !== "" && id !== earlier;
  };
  await expect.poll(look, { timeout: 60_000 }).toBe(true);
  return id;
}

/** Bots get the tools once the person has seen them. */
export async function reviewTool(page: Page) {
  const review = page.getByRole("dialog", { name: "Review tools" });
  const permission = review.getByLabel("Permission for get_steep_time");
  await expect(permission).toBeVisible({ timeout: 60_000 });
  await review.getByRole("button", { name: "Save", exact: true }).click();
  await expect(review).toBeHidden();
}

async function remove(page: Page, settings: Locator, name: string, label: string) {
  await settings.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: label }).click();
  const question = page.getByRole("alertdialog", { name: `${label.split(" ")[0]} ${name}?` });
  await question.getByRole("button", { name: label, exact: true }).click();
  await expect(settings.getByRole("button", { name: `Actions for ${name}` })).toBeHidden();
}

/** Installs an extension from a file and lets the bot use it. Returns the id of its tool. */
export async function installExtension(running: ElectronApplication, page: Page, folder: string) {
  const files = await mkdtemp(path.join(folder, "tea-"));
  await writeFile(path.join(files, "manifest.json"), JSON.stringify(MANIFEST));
  await writeFile(path.join(files, "server.js"), SERVER);
  const bundle = path.join(files, "tea.mcpb");
  execFileSync("zip", ["-q", bundle, "manifest.json", "server.js"], { cwd: files });

  await asOnADesktop(running, true, bundle);
  const settings = await openSection(page, "extensions");
  await settings.getByRole("button", { name: "Add", exact: true }).click();
  const form = page.getByRole("dialog", { name: `Install ${NAME}` });
  await expect(form.getByLabel("Minutes")).toHaveValue("3");
  await form.getByLabel("Minutes").fill("4");
  await form.getByLabel("Secret word").fill("oolong-word");
  await form.getByRole("button", { name: "Install", exact: true }).click();
  await reviewTool(page);
  await expect(settings.getByText("Says how long tea needs")).toBeVisible();
  await closeSettings(page, settings);

  const id = await findTool(page);
  await steep(page, id, "Oolong", 4);
  await asOnADesktop(running, false);
  return id;
}

/** After a restart: the extension still works, takes a new setting, and can be removed. */
export async function removeExtension(
  running: ElectronApplication,
  page: Page,
  { id, userData }: { id: string; userData: string },
) {
  await steep(page, id, "Sencha", 4);

  await asOnADesktop(running, true);
  const settings = await openSection(page, "extensions");
  await settings.getByRole("button", { name: "Configure", exact: true }).click();
  const form = page.getByRole("dialog", { name: `Configure ${NAME}` });
  await expect(form.getByLabel("Minutes")).toHaveValue("4");
  await expect(form.getByLabel("Secret word")).toHaveValue("");
  await form.getByLabel("Minutes").fill("5");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(form).toBeHidden();
  await closeSettings(page, settings);
  await steep(page, id, "Assam", 5);

  // The private word is nowhere in a form that somebody could read.
  const installed = path.join(userData, "extensions");
  const program = expect.stringMatching(/server\.js$/);
  expect(filesWith("get_steep_time", installed)).not.toBe("");
  expect(filesWith("oolong-word", userData)).toBe("");
  expect(await toolServers(page)).toContain(NAME);
  expect(await readdir(installed, { recursive: true })).toContainEqual(program);

  await openSection(page, "extensions");
  await remove(page, settings, NAME, "Uninstall");
  expect(await toolServers(page)).not.toContain(NAME);
  expect(await readdir(installed, { recursive: true })).not.toContainEqual(program);
  await closeSettings(page, settings);
  await asOnADesktop(running, false);
}

const MARKETPLACE = {
  name: "tea-shop",
  owner: { name: "Test" },
  plugins: [{ name: "tea-kit", source: "./tea-kit", description: "Tools for tea" }],
};

const PLUGIN_SERVERS = {
  kettle: {
    command: "node",
    args: ["${CLAUDE_PLUGIN_ROOT}/server.js"],
    env: { MINUTES: "7", WORD: "tea" },
  },
};

/** Adds a marketplace from a folder, uses a plugin of it, and removes both. */
export async function usePlugin(
  running: ElectronApplication,
  page: Page,
  { folder, picture, earlier }: { folder: string; picture: string; earlier: string },
) {
  const shop = await mkdtemp(path.join(folder, "shop-"));
  const write = async (file: string, value: unknown) => {
    await mkdir(path.dirname(path.join(shop, file)), { recursive: true });
    const text = typeof value === "string" ? value : JSON.stringify(value);
    await writeFile(path.join(shop, file), text);
  };
  await write(".claude-plugin/marketplace.json", MARKETPLACE);
  await write("tea-kit/.claude-plugin/plugin.json", { name: "tea-kit" });
  await write("tea-kit/.mcp.json", { mcpServers: PLUGIN_SERVERS });
  await write("tea-kit/server.js", SERVER);
  await write("tea-kit/commands/brew.md", "Say how long the tea needs.");
  await write("tea-kit/skills/serving/SKILL.md", SKILL.replace("tea-brewing", "serving"));
  await write("tea-kit/skills/serving/cups.md", "Small cups keep the tea warm.");

  await asOnADesktop(running, true, shop);
  const settings = await openSection(page, "plugins");
  await settings.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitem", { name: "From folder" }).click();
  // The page shows what was added.
  const entry = settings.getByText("tea-kit", { exact: true }).locator("../..");
  await expect(entry).toBeVisible();
  await page.screenshot({ path: picture });
  await entry.getByRole("button", { name: "Install", exact: true }).click();
  const install = page.getByRole("dialog", { name: "Install tea-kit" });
  await expect(install.getByText("kettle")).toBeVisible();
  await install.getByRole("button", { name: "Install", exact: true }).click();
  await reviewTool(page);
  await closeSettings(page, settings);
  await steep(page, await findTool(page, earlier), "Darjeeling", 7, 3);
  await readSkill(page, { name: "tea-kit:serving", file: "cups.md" }, /Small cups keep the tea/);

  expect(await toolServers(page)).toContain("tea-kit: kettle");
  await openSection(page, "plugins");
  await remove(page, settings, "tea-kit", "Uninstall");
  expect(await toolServers(page)).not.toContain("tea-kit: kettle");
  await settings.getByRole("tab", { name: "Catalog" }).click();
  await remove(page, settings, "tea-shop", "Remove marketplace");
  await closeSettings(page, settings);
  await asOnADesktop(running, false);
}

const SKILL = `---
name: tea-brewing
description: How to brew tea
---

Warm the pot first, then count to forty-two. The warmth of the water is in warmth.md.
`;

/** The bot reads the recipe of a skill, or another file of it. */
async function readSkill(page: Page, input: { name: string; file?: string }, answer: RegExp) {
  await askForTool(page, "skill_read", input);
  await expect(chat(page).getByText(answer).last()).toBeVisible({ timeout: 60_000 });
}

/** Imports a skill from a folder, lets the bot read it, turns it off and removes it. */
export async function useSkill(
  running: ElectronApplication,
  page: Page,
  { folder, picture }: { folder: string; picture: string },
) {
  const skill = await mkdtemp(path.join(folder, "skill-"));
  await writeFile(path.join(skill, "SKILL.md"), SKILL);
  await writeFile(path.join(skill, "warmth.md"), "Seventy degrees are enough.");
  const name = "tea-brewing";

  await asOnADesktop(running, false, skill);
  const settings = await openSection(page, "skills");
  await settings.getByRole("tab", { name: "Catalog" }).click();
  await settings.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitem", { name: "From folder" }).click();
  // The page shows what was imported.
  await expect(settings.getByRole("button", { name: "tea-brewing", exact: true })).toBeVisible();
  await page.screenshot({ path: picture });
  await closeSettings(page, settings);
  await readSkill(page, { name }, /"files":\["warmth\.md"\].*count to forty-two/);
  await readSkill(page, { name, file: "warmth.md" }, /Seventy degrees are enough/);

  await openSection(page, "skills");
  await settings.getByRole("button", { name: "Actions for tea-brewing" }).click();
  await page.getByRole("menuitem", { name: "Disable" }).click();
  await expect(settings.getByText("Disabled", { exact: true })).toBeVisible();
  await closeSettings(page, settings);
  await readSkill(page, { name }, /Skill not found/);

  await openSection(page, "skills");
  await remove(page, settings, "tea-brewing", "Remove");
  await closeSettings(page, settings);
}

/**
 * Brings over what another program keeps in its folder, replaces a skill by its whole folder, as
 * the page says, and removes the rest again. The app only reads folders in the person's home.
 */
export async function useImport(
  running: ElectronApplication,
  page: Page,
  { folder, picture }: { folder: string; picture: string },
) {
  const source = await mkdtemp(path.join(userInfo().homedir, "ardur-test-import-"));
  const word = "oolong-and-nobody-knows";
  const skill = path.join(source, "skills", "serving-tea");
  const servers = { cups: { command: "node", args: ["cups.js"], env: { WORD: word } } };
  try {
    await mkdir(skill, { recursive: true });
    await writeFile(path.join(source, "CLAUDE.md"), "Always offer a second cup.");
    await writeFile(path.join(source, "settings.json"), JSON.stringify({ mcpServers: servers }));
    // Other words than in the other skill: the chat still shows those.
    const recipe = SKILL.replace("tea-brewing", "serving-tea").replace("forty-two", "ninety");
    await writeFile(path.join(skill, "SKILL.md"), recipe);
    await writeFile(path.join(skill, "warmth.md"), "Eighty degrees are hot.");

    const settings = await openSection(page, "import");
    const found = settings.getByRole("article", { name: "Claude Code" });
    await found.getByText("Source folder", { exact: true }).click();
    await found.getByLabel("Source folder for Claude Code").fill(source);
    await found.getByRole("button", { name: "Use folder" }).click();
    for (const label of ["Instructions", "Skills", "MCP servers", "Other files"]) {
      await expect(found.getByText(`${label} (1)`, { exact: true })).toBeVisible();
    }
    await found.getByLabel("Preview Claude Code Other files").click();
    await expect(found.getByText(/remove the imported skill under Settings/)).toBeVisible();
    await page.screenshot({ path: picture });
    await found.getByRole("button", { name: "Import from Claude Code" }).click();
    await expect(settings.getByText(/^3 imported, .* 0 conflicts, 0 failed\.$/)).toBeVisible();
    await closeSettings(page, settings);
    await readSkill(page, { name: "serving-tea" }, /count to ninety/);
    expect(await toolServers(page)).toContain("cups");
    expect(filesWith(word, folder)).toBe("");

    await asOnADesktop(running, false, skill);
    await openSection(page, "skills");
    await remove(page, settings, "serving-tea", "Remove");
    await settings.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("menuitem", { name: "From folder" }).click();
    const own = settings.getByRole("button", { name: "serving-tea", exact: true });
    await expect(own).toBeVisible();
    await closeSettings(page, settings);
    await readSkill(page, { name: "serving-tea", file: "warmth.md" }, /Eighty degrees are hot/);

    await openSection(page, "import");
    await found.getByRole("button", { name: "Remove imported items from Claude Code" }).click();
    await expect(settings.getByText(/ 3 removed, .* 0 conflicts, 0 failed\.$/)).toBeVisible();
    expect(await toolServers(page)).not.toContain("cups");
    // The folder that the person added stays.
    await settings.getByTestId("settings-nav-skills").click();
    await expect(own).toBeVisible();
    await remove(page, settings, "serving-tea", "Remove");
    await closeSettings(page, settings);
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}
