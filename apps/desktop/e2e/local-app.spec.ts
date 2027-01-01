import { cp, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";
import { selectCatalogModel } from "../../web/e2e/catalog-model-picker";
import { openUserSettings } from "../../web/e2e/helpers";
import { settingsSections, watch } from "../../web/e2e/page-watch";
import { STAND_IN_MODEL, startStandInModel } from "./stand-in-model";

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

async function launch() {
  const env = { ...process.env, ARDURBOT_PERFORMANCE_USER_DATA: userData };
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

async function signUp(page: Page) {
  await page.goto(new URL("/sign-up", page.url()).href);
  await page.getByPlaceholder("Your name").fill("App Person");
  await page.getByPlaceholder("Your email address").fill("app-person@example.test");
  await page.getByPlaceholder("Password").fill("password12");
  await page.getByRole("button", { name: "Create account" }).click();
}

async function connectModel(page: Page) {
  const heading = page.getByRole("heading", { name: "Connect a model" });
  await expect(heading).toBeVisible({ timeout: 30_000 });
  await selectCatalogModel(page, "openai-compatible");
  await page.getByLabel("OpenAI-compatible server URL").fill(model.url);
  await page.getByRole("button", { name: "Find models" }).click();
  const found = page.getByRole("combobox", { name: "Models from server" });
  await expect(found).toContainText(STAND_IN_MODEL, { timeout: 15_000 });
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

test("a fresh install answers, runs a command, opens every page and keeps it all", async () => {
  test.setTimeout(420_000);
  const first = await launch();
  const setup = await first.firstWindow();
  const ready = setup.locator("#stack-phase");
  await expect(ready).toHaveText("Ardur is ready.", { timeout: 330_000 });
  await setup.getByRole("button", { name: "Continue" }).click();
  const page = await readyWindow(first);

  await signUp(page);
  await connectModel(page);
  const composer = page.locator('textarea[name="chat-message"]');
  const skip = page.getByRole("button", { name: "Skip", exact: true });
  await expect(composer.or(skip).first()).toBeVisible({ timeout: 30_000 });
  if (await skip.isVisible()) await skip.click();
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  await page.screenshot({ path: path.join(SCREENS, "14-local-app-first-bot.png") });

  await composer.fill("run: echo kettle-$((40+2))");
  await composer.press("Enter");
  await expect(page.getByText("kettle-42").last()).toBeVisible({ timeout: 90_000 });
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
  console.log(JSON.stringify({ problems: seen.problems, doubts: seen.doubts }, null, 2));

  // What was said is still there after the app was closed and opened again.
  await first.close();
  const again = await readyWindow(await launch());
  await again.goto(new URL(chat, again.url()).href);
  await expect(again.locator('textarea[name="chat-message"]')).toBeVisible({ timeout: 60_000 });
  await expect(again.getByRole("main").getByText("kettle-42").last()).toBeVisible();
  // The bot works after the restart too.
  await again.locator('textarea[name="chat-message"]').fill("run: echo teapot-$((50+5))");
  await again.locator('textarea[name="chat-message"]').press("Enter");
  const answer = again.getByRole("main").getByText("teapot-55").last();
  await expect(answer).toBeVisible({ timeout: 90_000 });
  await again.screenshot({ path: path.join(SCREENS, "17-local-app-reopened.png") });
  const open = seen.problems.filter((line) => !EXPECTED.some((text) => line.includes(text)));
  expect(open).toEqual([]);
});
