// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Bundle fixtures contain literal protocol placeholders.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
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

async function openExtensions(page: Page) {
  const settings = await openUserSettings(page);
  await settings.getByTestId("settings-nav-extensions").click();
  return settings;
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

async function askForTool(page: Page, name: string, input: unknown) {
  await composer(page).fill(`tool: ${name} ${JSON.stringify(input)}`);
  await composer(page).press("Enter");
}

/** The bot asks before it uses the tool, and the answer has the settings of the extension. */
async function steep(page: Page, id: string, tea: string, minutes: number) {
  await askForTool(page, "connectors_execute_tool", { id, arguments: { tea } });
  await page.getByRole("button", { name: "Allow once", exact: true }).click({ timeout: 60_000 });
  const answer = `${tea} needs ${minutes} minutes, word of 11`;
  await expect(chat(page).getByText(answer).last()).toBeVisible({ timeout: 60_000 });
}

/** Installs an extension from a file and lets the bot use it. Returns the id of its tool. */
export async function installExtension(running: ElectronApplication, page: Page, folder: string) {
  const files = await mkdtemp(path.join(folder, "tea-"));
  await writeFile(path.join(files, "manifest.json"), JSON.stringify(MANIFEST));
  await writeFile(path.join(files, "server.js"), SERVER);
  const bundle = path.join(files, "tea.mcpb");
  execFileSync("zip", ["-q", bundle, "manifest.json", "server.js"], { cwd: files });

  await asOnADesktop(running, true, bundle);
  const settings = await openExtensions(page);
  await settings.getByRole("button", { name: "Add", exact: true }).click();
  const form = page.getByRole("dialog", { name: `Install ${NAME}` });
  await expect(form.getByLabel("Minutes")).toHaveValue("3");
  await form.getByLabel("Minutes").fill("4");
  await form.getByLabel("Secret word").fill("oolong-word");
  await form.getByRole("button", { name: "Install", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review tools" });
  const permission = review.getByLabel("Permission for get_steep_time");
  await expect(permission).toBeVisible({ timeout: 60_000 });
  await review.getByRole("button", { name: "Save", exact: true }).click();
  await expect(review).toBeHidden();
  await expect(settings.getByText("Says how long tea needs")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();

  await askForTool(page, "connectors_search_tools", { query: "steep" });
  const found = /"id":\s*"([^"]+:get_steep_time)"/;
  await expect(chat(page).getByText(found).last()).toBeVisible({ timeout: 60_000 });
  const id = found.exec(await chat(page).innerText())![1]!;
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
  const settings = await openExtensions(page);
  await settings.getByRole("button", { name: "Configure", exact: true }).click();
  const form = page.getByRole("dialog", { name: `Configure ${NAME}` });
  await expect(form.getByLabel("Minutes")).toHaveValue("4");
  await expect(form.getByLabel("Secret word")).toHaveValue("");
  await form.getByLabel("Minutes").fill("5");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(form).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await steep(page, id, "Assam", 5);

  // The private word is nowhere in a form that somebody could read.
  const installed = path.join(userData, "extensions");
  const program = expect.stringMatching(/server\.js$/);
  expect(filesWith("get_steep_time", installed)).not.toBe("");
  expect(filesWith("oolong-word", userData)).toBe("");
  expect(await toolServers(page)).toContain(NAME);
  expect(await readdir(installed, { recursive: true })).toContainEqual(program);

  await openExtensions(page);
  await settings.getByRole("button", { name: `Actions for ${NAME}` }).click();
  await page.getByRole("menuitem", { name: "Uninstall" }).click();
  const question = page.getByRole("alertdialog", { name: `Uninstall ${NAME}?` });
  await question.getByRole("button", { name: "Uninstall", exact: true }).click();
  await expect(settings.getByText("Says how long tea needs")).toBeHidden();
  expect(await toolServers(page)).not.toContain(NAME);
  expect(await readdir(installed, { recursive: true })).not.toContainEqual(program);
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await asOnADesktop(running, false);
}
