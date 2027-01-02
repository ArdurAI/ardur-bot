import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";
import { composer, firstStart, runCommand } from "../../web/e2e/first-start";
import { openUserSettings } from "../../web/e2e/helpers";
import { settingsSections, watch } from "../../web/e2e/page-watch";
import { startStandInModel } from "../../web/e2e/stand-in-model";
import { startStandInTools } from "../../web/e2e/stand-in-tools";
import { openWorkspaceView } from "../../web/e2e/workspace-view";
import { useBoard } from "./board";
import { saveRoutine, useFirstDays } from "./first-days";
import { useGroup } from "./group-chat";
import { useLearning } from "./learning";
import { chatWithOllama } from "./ollama";
import { useSecondComputer } from "./second-computer";
import { startStandInMachine } from "./stand-in-machine";
import { stepAway } from "./step-away";
import { installExtension, removeExtension, useImport, usePlugin, useSkill } from "./tea-extension";
import { useToolServer } from "./tool-server";

const desktopDir = path.resolve(import.meta.dirname, "..");
const SCREENS = path.join(import.meta.dirname, "screenshots");

/** The app's own database program. CI on Linux installs it with the workspace. */
function hasDatabase() {
  try {
    const app = createRequire(path.join(desktopDir, "package.json"));
    const own = createRequire(app.resolve("embedded-postgres"));
    const platform = process.platform === "win32" ? "windows" : process.platform;
    own.resolve(`@embedded-postgres/${platform}-${process.arch}`);
    return true;
  } catch {
    return false;
  }
}

/** Right on a machine without a password store and without Beads, as in CI. */
const EXPECTED = [
  "Unlock this computer's password store, then quit and reopen the app.",
  "Beads is not installed on this computer",
];

test.skip(!hasDatabase(), "The app's database program is not installed for this platform.");

const PERSON = "app-person@example.test";

let userData: string;
let app: ElectronApplication | undefined;
let model: Awaited<ReturnType<typeof startStandInModel>>;

test.beforeEach(async () => {
  userData = await mkdtemp(path.join(tmpdir(), "ardurbot-desktop-app-"));
  model = await startStandInModel();
});

test.afterEach(async () => {
  const failed = test.info().status !== test.info().expectedStatus;
  for (const [index, window] of (failed && app ? app.windows() : []).entries()) {
    const file = path.join(SCREENS, `local-app-failed-${index}.png`);
    await window.screenshot({ path: file }).catch(() => undefined);
  }
  await app?.close();
  app = undefined;
  model.close();
  if (failed) {
    const logs = test.info().outputPath("logs");
    await cp(path.join(userData, "logs"), logs, { recursive: true }).catch(() => undefined);
  }
  await rm(userData, { recursive: true, force: true });
});

async function launch(extra: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, ...extra, ARDURBOT_PERFORMANCE_USER_DATA: userData };
  // A stale ARDURBOT_WEB_URL from the developer's shell would bypass setup entirely.
  delete env.ARDURBOT_WEB_URL;
  app = await electron.launch({ args: ["."], cwd: desktopDir, env });
  return app;
}

async function readyWindow(running: ElectronApplication): Promise<Page> {
  let ready: Page | undefined;
  // At the start a hidden window can look for old data on the same address and close again.
  const look = async () => {
    for (const window of running.windows()) {
      if (!window.url().startsWith("http")) continue;
      const shown = await running
        .browserWindow(window)
        .then((handle) => handle.evaluate((own) => own.isVisible()))
        .catch(() => false);
      const state = window.locator('[data-ardur-app-state="ready"]');
      if (shown && (await state.isVisible().catch(() => false))) ready = window;
    }
    return Boolean(ready);
  };
  await expect.poll(look, { timeout: 180_000 }).toBe(true);
  return ready!;
}

const SHORTCUT = "Control+Space";

const hasShortcut = (running: ElectronApplication) =>
  running.evaluate(({ globalShortcut }, key) => globalShortcut.isRegistered(key), SHORTCUT);

/**
 * Chooses the quick access shortcut in the settings and sends a message from its small window.
 * The key press itself is left out: a CI machine has no desktop that passes it on.
 */
async function useQuickAccess(running: ElectronApplication, page: Page, settings: Locator) {
  await running.evaluate(({ globalShortcut }, key) => {
    const register = globalShortcut.register.bind(globalShortcut);
    globalShortcut.register = (shortcut, pressed) => {
      if (shortcut === key) Object.assign(globalThis, { pressQuickAccess: pressed });
      return register(shortcut, pressed);
    };
  }, SHORTCUT);
  await settings.getByTestId("settings-nav-system").click();
  await settings.getByLabel("Quick access shortcut").selectOption(SHORTCUT);
  await expect.poll(() => hasShortcut(running)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();

  const answers = page.getByRole("main").getByText("Hello from the stand-in model.");
  const before = await answers.count();
  const opened = running.waitForEvent("window");
  await running.evaluate(() => Reflect.get(globalThis, "pressQuickAccess")());
  const quick = await opened;
  await expect(quick.getByLabel("Bot", { exact: true })).not.toHaveValue("");
  await quick.getByLabel("Message", { exact: true }).fill("quick tea");
  await quick.screenshot({ path: path.join(SCREENS, "17-local-app-quick-access.png") });
  const closed = quick.waitForEvent("close");
  await quick.getByRole("button", { name: "Send" }).click();
  await closed;
  await expect(page.getByRole("main").getByText("quick tea").last()).toBeVisible();
  await expect(answers).toHaveCount(before + 1, { timeout: 60_000 });
}

/** Presses a button of the app's next questions. They are windows of the system, not pages. */
async function answerQuestions(running: ElectronApplication, button: number) {
  await running.evaluate(({ dialog }, response) => {
    dialog.showMessageBox = async (...asked: unknown[]) => {
      Object.assign(globalThis, { lastQuestion: asked.at(-1) });
      return { response, checkboxChecked: false };
    };
  }, button);
}

/** Resets the local data and goes through the first start again. */
async function resetLocalData(running: ElectronApplication, page: Page) {
  const settings = await openUserSettings(page);
  await settings.getByTestId("settings-nav-system").click();
  const reset = settings.getByRole("button", { name: "Reset local data", exact: true });

  await answerQuestions(running, 0);
  await reset.click();
  const question = () => running.evaluate(() => Reflect.get(globalThis, "lastQuestion"));
  await expect.poll(question).toMatchObject({
    message: "Reset local data?",
    buttons: ["Cancel", "Reset"],
    defaultId: 0,
    cancelId: 0,
  });
  await expect(reset).toBeEnabled();
  expect(existsSync(path.join(userData, "backups"))).toBe(false);
  await page.keyboard.press("Escape");
  await runCommand(page, "echo ladle-$((80+8))", "ladle-88");

  await openUserSettings(page);
  await settings.getByTestId("settings-nav-system").click();
  await answerQuestions(running, 1);
  const opened = running.waitForEvent("window");
  await reset.click();
  const setup = await opened;
  // The setup window shows the new start and then opens the app by itself.
  if (!setup.isClosed()) await setup.waitForEvent("close", { timeout: 120_000 });
  const fresh = await readyWindow(running);
  await fresh.screenshot({ path: path.join(SCREENS, "19-local-app-after-reset.png") });
  // The same person again: the new database does not know them.
  await fresh.goto(new URL("/sign-up", fresh.url()).href);
  await firstStart(fresh, PERSON, model.url);
  await runCommand(fresh, "echo saucer-$((60+6))", "saucer-66");
  await expect(fresh.getByRole("main").getByText("kettle-42")).toHaveCount(0);
  await fresh.screenshot({ path: path.join(SCREENS, "20-local-app-started-over.png") });
}

/** Undoes the reset of a closed app, as the guide says. */
async function undoReset() {
  const [name, ...others] = await readdir(path.join(userData, "backups"));
  expect(name).toMatch(/^local-data-/);
  expect(others).toEqual([]);
  const backup = path.join(userData, "backups", name!);
  const files = ["data", "postgres", "secrets.env"];
  expect((await readdir(backup)).sort()).toEqual(files);
  const aside = path.join(userData, "aside");
  await mkdir(aside);
  for (const file of files) {
    await rename(path.join(userData, file), path.join(aside, file));
    await rename(path.join(backup, file), path.join(userData, file));
  }
}

/** Waits for the first setup and opens the page for the first account. */
async function openSignUp(running: ElectronApplication) {
  const setup = await running.firstWindow();
  const ready = setup.locator("#stack-phase");
  await expect(ready).toHaveText("Ardur is ready.", { timeout: 330_000 });
  await setup.getByRole("button", { name: "Continue" }).click();
  const page = await readyWindow(running);

  await page.goto(new URL("/sign-up", page.url()).href);
  return page;
}

/** Creates the account, connects the model and opens the first bot. */
async function setUp(running: ElectronApplication) {
  const page = await openSignUp(running);
  await firstStart(page, PERSON, model.url);
  return page;
}

/** The folder of Beads, which the Board runs. The other test needs a machine without it. */
const BEADS = process.env.ARDURBOT_TEST_BEADS_FOLDER;

test("a person and a bot share the Board", async () => {
  // CI always brings Beads along, so a renamed variable must not skip this test in silence.
  test.skip(!BEADS && !process.env.CI, "ARDURBOT_TEST_BEADS_FOLDER names no folder.");
  expect(BEADS).toBeTruthy();
  test.setTimeout(300_000);
  const running = await launch({ PATH: `${BEADS}${path.delimiter}${process.env.PATH}` });
  const page = await setUp(running);
  await useBoard(page, path.join(SCREENS, "26-local-app-board.png"));
});

test("files, search, a refused key and a routine work with a real bot", async () => {
  test.setTimeout(300_000);
  const page = await setUp(await launch());
  const picture = (name: string) => path.join(SCREENS, `27-local-app-${name}.png`);
  await useFirstDays(page, { folder: userData, model, picture });
});

test("the bot reads a folder of this computer, and its notification opens the chat", async () => {
  test.setTimeout(300_000);
  const running = await launch();
  const page = await setUp(running);
  const picture = (name: string) => path.join(SCREENS, `29-local-app-${name}.png`);
  await stepAway(running, page, { folder: userData, picture });
});

test("a person starts with Ollama, pulls a model and chats", async () => {
  test.setTimeout(300_000);
  const page = await openSignUp(await launch());
  await chatWithOllama(page, PERSON, (name) =>
    path.join(SCREENS, `28-local-app-ollama-${name}.png`),
  );
});

test("two bots work in a group chat", async () => {
  test.setTimeout(480_000);
  const page = await setUp(await launch());
  await useGroup(page, (name) => path.join(SCREENS, `30-local-app-group-${name}.png`));
});

test("a bot learns from a chat, and the person can undo it", async () => {
  test.setTimeout(480_000);
  const page = await setUp(await launch());
  await useLearning(page, (name) => path.join(SCREENS, `31-local-app-learning-${name}.png`));
});

test("a bot moves to a second computer and works there", async () => {
  test.skip(!process.env.CI, "It starts an SSH server, which a person's own machine should not.");
  test.setTimeout(480_000);
  const machine = await startStandInMachine(path.join(userData, "second-computer"));
  try {
    const page = await setUp(await launch());
    const picture = (name: string) => path.join(SCREENS, `32-local-app-second-${name}.png`);
    await useSecondComputer(page, { data: path.join(userData, "data"), machine, picture });
  } finally {
    machine.stop();
  }
});

test("a bot uses a tool server that wants a sign-in", async () => {
  test.setTimeout(480_000);
  const tools = await startStandInTools();
  try {
    const running = await launch();
    const page = await setUp(running);
    const picture = (name: string) => path.join(SCREENS, `29-local-app-tools-${name}.png`);
    await useToolServer(running, page, tools, picture);
  } finally {
    tools.close();
  }
});

test("the person stays signed in when the app is killed and started again", async () => {
  test.skip(process.platform === "win32", "Reads the processes with ps.");
  test.setTimeout(300_000);
  /** The server and worker with this process as their parent. */
  const services = (parent: number) =>
    execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => /apps\/(api|worker)\/src/.test(line))
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(([, ppid]) => ppid === parent)
      .map(([pid]) => pid!);
  const runs = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const first = await launch();
  const page = await setUp(first);
  await runCommand(page, "echo cold-$((40+2))", "cold-42");
  const chat = new URL(page.url());
  // Chromium writes a new sign-in to the disk up to half a minute later.
  await first.evaluate(({ BrowserWindow }) =>
    Promise.all(
      BrowserWindow.getAllWindows().map((one) => one.webContents.session.cookies.flushStore()),
    ),
  );
  const killed = first.process().pid!;
  const left = services(killed);
  expect(left).toHaveLength(2);
  process.kill(killed, "SIGKILL");

  const again = await readyWindow(await launch());
  expect(new URL(again.url()).origin).toBe(chat.origin);
  await again.goto(chat.href);
  await expect(again.getByText("cold-42").first()).toBeVisible();
  await expect.poll(() => left.filter(runs), { timeout: 30_000 }).toEqual([]);
  await runCommand(again, "echo warm-$((50+5))", "warm-55");
  await again.screenshot({ path: path.join(SCREENS, "36-local-app-after-a-kill.png") });
});

/** Counts the ends of the channels of both services, and those among its own open files. */
function lookForChannels(app: number) {
  return `
mine=$(ls -l /proc/self/fd)
ends=0
seen=0
for service in $(pgrep -P ${app} -f '/(api|worker)/src/index.ts'); do
  end=$(readlink /proc/$service/fd/3 | tr -dc 0-9)
  other=$(ss -xH | awk -v end="$end" '$6 == end { print $8 }')
  for number in $end $other; do
    ends=$((ends + 1))
    case $mine in *"[$number]"*) seen=$((seen + 1)) ;; esac
  done
done
[ -n "$mine" ] || seen=unknown
echo "ends-$ends seen-$seen"
`;
}

test("a person who forgot the password sets a new one in the app", async () => {
  test.setTimeout(300_000);
  const running = await launch();
  const page = await setUp(running);
  if (process.platform === "linux") {
    // The app talks with each service over a channel. The commands of a bot must not get an end.
    const app = await running.evaluate(() => process.pid);
    const script = path.join(await mkdtemp(path.join(tmpdir(), "ardurbot-channel-")), "look.sh");
    await writeFile(script, lookForChannels(app));
    await runCommand(page, `bash ${script}`, "ends-4 seen-0");
    await rm(path.dirname(script), { recursive: true });
  }
  const start = () => page.evaluate(() => window.ardurbotDesktop!.passwordReset!.start());
  await expect(start()).rejects.toThrow("Could not reset password");

  await page.goto(new URL("/app?view=dashboard", page.url()).href);
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Log out" }).click();
  await page.getByRole("link", { name: "Forgot password?" }).click();
  const choose = page.getByRole("button", { name: "Choose a new password" });
  await expect(choose).toBeVisible();
  await page.screenshot({ path: path.join(SCREENS, "37-local-app-forgot-password.png") });

  await answerQuestions(running, 0);
  await choose.click();
  const question = () => running.evaluate(() => Reflect.get(globalThis, "lastQuestion"));
  await expect.poll(question).toMatchObject({
    message: "Choose a new password?",
    detail: `This is for ${PERSON}. All sign-ins of this account end.`,
    defaultId: 0,
    cancelId: 0,
  });
  await expect(choose).toBeEnabled();
  await expect(page).toHaveURL(/\/forgot-password$/);

  await answerQuestions(running, 1);
  await choose.click();
  await expect(page).toHaveURL(/\/reset-password/);
  await page.getByLabel("New password").fill("another-kettle-12");
  await page.getByLabel("Confirm password").fill("another-kettle-12");
  await page.getByRole("button", { name: "Reset password" }).click();
  await expect(page.getByText("Password updated")).toBeVisible();
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Email").fill(PERSON);
  await page.getByLabel("Password", { exact: true }).fill("another-kettle-12");
  await page.getByRole("button", { name: "Continue with email" }).click();
  await expect(page).toHaveURL(/\/app/);
  await expect(page.getByRole("link", { name: "Dashboard" })).toBeVisible();
  await page.screenshot({ path: path.join(SCREENS, "38-local-app-new-password.png") });
});

test("the backup of the guide brings everything to another data folder", async () => {
  test.setTimeout(480_000);
  const first = await launch();
  const page = await setUp(first);
  await runCommand(page, "echo leaf-$((30+3)) > leaves.txt; echo packed-$((40+2))", "packed-42");
  const chat = new URL(page.url()).pathname;
  await first.close();

  // As the guide says: one archive of the whole folder, unpacked in another home.
  const old = userData;
  const archive = `${old}.tgz`;
  execFileSync("tar", ["-czf", archive, "-C", path.dirname(old), path.basename(old)]);
  userData = `${old} new home`;
  await mkdir(userData);
  execFileSync("tar", ["-xzf", archive, "-C", userData, "--strip-components=1"]);
  await rm(archive);
  await rm(old, { recursive: true });

  const moved = await readyWindow(await launch());
  await moved.goto(new URL(chat, moved.url()).href);
  await expect(moved.getByRole("main").getByText("packed-42").last()).toBeVisible({
    timeout: 60_000,
  });
  await runCommand(moved, "cat leaves.txt; echo unpacked-$((50+5))", "unpacked-55");
  await expect(moved.getByRole("main").getByText("leaf-33").last()).toBeVisible();
  await moved.screenshot({ path: path.join(SCREENS, "33-local-app-moved.png") });
  // Nothing went back to the place of the old folder.
  expect(existsSync(old)).toBe(false);
});

test("a routine whose time passes while the app is closed runs once at the next start", async () => {
  test.setTimeout(480_000);
  const first = await launch();
  const page = await setUp(first);
  const chat = new URL(page.url()).pathname;
  // The next full minute that leaves enough time to save and to close the app.
  const due = new Date(Date.now() + 120_000);
  due.setSeconds(0, 0);
  await saveRoutine(page, `${due.getMinutes()} ${due.getHours()} * * *`);
  await expect(page.getByRole("button", { name: "Test run", exact: true })).toBeVisible();
  await first.close();
  expect(Date.now()).toBeLessThan(due.getTime());
  await new Promise((done) => setTimeout(done, due.getTime() + 5_000 - Date.now()));

  const again = await readyWindow(await launch());
  await again.goto(new URL(chat, again.url()).href);
  const answers = again.getByRole("main").getByText("steeped-8");
  await expect(answers.first()).toBeVisible({ timeout: 120_000 });
  await again.screenshot({ path: path.join(SCREENS, "34-local-app-routine-late.png") });
  // It is late once, not again: the next time is tomorrow.
  await openWorkspaceView(again, "Routines");
  await again.getByText("Tea time").first().click();
  await expect(again.getByTestId("side-panel").getByText("Done", { exact: true })).toHaveCount(1);
  await expect(answers).toHaveCount(1);
});

test("a fresh install answers, runs a command, opens every page and keeps it all", async () => {
  test.setTimeout(540_000);
  const first = await launch();
  const page = await setUp(first);
  await page.screenshot({ path: path.join(SCREENS, "14-local-app-first-bot.png") });

  await runCommand(page, "echo kettle-$((40+2))", "kettle-42");
  await page.screenshot({ path: path.join(SCREENS, "15-local-app-command.png") });
  const chat = new URL(page.url()).pathname;

  const seen = watch(page, (name) => path.join(SCREENS, `local-app-${name}.png`));
  const settings = await openUserSettings(page);
  const sections = await settingsSections(settings);
  for (const own of ["system", "storage", "extensions", "developer"]) {
    expect(sections).toContain(own);
  }
  const width = await page.evaluate(() => window.innerWidth);
  for (const section of sections) {
    await seen.visit(`settings ${section}`, async () => {
      await settings.getByTestId(`settings-nav-${section}`).click();
      await expect(settings).toHaveAttribute("data-settings-section", section);
      await seen.settle(settings);
      // A command-line tool can be slow on its first start. The page has to ask it again by itself.
      const slow = settings.getByText("Could not check this computer.");
      if (section === "integrations") await expect(slow).toHaveCount(0, { timeout: 45_000 });
      await seen.inspect(settings, width);
      await page.screenshot({ path: path.join(SCREENS, `16-local-app-${section}.png`) });
    });
  }
  await seen.visit("clear caches", async () => {
    await settings.getByTestId("settings-nav-storage").click();
    const clear = settings.getByRole("button", { name: "Clear caches", exact: true });
    await clear.click();
    await expect(clear).toBeEnabled();
    await seen.settle(settings);
    await seen.inspect(settings, width);
  });
  await useQuickAccess(first, page, settings);
  const tool = await installExtension(first, page, userData);
  await page.screenshot({ path: path.join(SCREENS, "22-local-app-extension.png") });
  console.log(JSON.stringify({ problems: seen.problems, doubts: seen.doubts }, null, 2));

  // What was said is still there after the app was closed and opened again.
  await first.close();
  const second = await launch();
  const again = await readyWindow(second);
  await expect.poll(() => hasShortcut(second)).toBe(true);
  await again.goto(new URL(chat, again.url()).href);
  await expect(composer(again)).toBeVisible({ timeout: 60_000 });
  await expect(again.getByRole("main").getByText("kettle-42").last()).toBeVisible();
  // The bot works after the restart too.
  await runCommand(again, "echo teapot-$((50+5))", "teapot-55");
  await again.screenshot({ path: path.join(SCREENS, "18-local-app-reopened.png") });
  await removeExtension(second, again, { id: tool, userData });
  const picture = path.join(SCREENS, "23-local-app-marketplace.png");
  await usePlugin(second, again, { folder: userData, picture, earlier: tool });
  const skills = path.join(SCREENS, "24-local-app-skills.png");
  await useSkill(second, again, { folder: userData, picture: skills });
  // It needs a folder in the real home, where a developer has data of these programs.
  const imported = path.join(SCREENS, "25-local-app-import.png");
  if (process.env.CI) await useImport(second, again, { folder: userData, picture: imported });

  await resetLocalData(second, again);
  await second.close();
  await undoReset();
  const third = await launch();
  const back = await readyWindow(third);
  await back.goto(new URL("/sign-in", back.url()).href);
  await back.getByPlaceholder("Your email address").fill(PERSON);
  await back.getByPlaceholder("Password").fill("password12");
  await back.getByRole("button", { name: "Continue with email" }).click();
  await expect(back).not.toHaveURL(/sign-in/);
  await back.goto(new URL(chat, back.url()).href);
  await expect(back.getByRole("main").getByText("teapot-55").last()).toBeVisible({
    timeout: 60_000,
  });
  await runCommand(back, "echo spoon-$((70+7))", "spoon-77");
  await back.screenshot({ path: path.join(SCREENS, "21-local-app-reset-undone.png") });
  const open = seen.problems.filter((line) => !EXPECTED.some((text) => line.includes(text)));
  expect(open).toEqual([]);
});
