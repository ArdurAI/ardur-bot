import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { composer, connectModel, signUp } from "../e2e/first-start";
import { captureScreenshot, openUserSettings, rpc } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";
import { walkSettings } from "./settings-walk";
import { startStandInGit } from "./stand-in-git";
import { startStandInMail } from "./stand-in-mail";

const {
  GIT_FOLDER = "",
  GIT_PORT = "0",
  GO_BACK = "",
  INSTALL = "",
  MAIL_FILES = "",
  MAIL_PORT = "0",
  MODEL_HOST = "",
  MODEL_PORT = "0",
  NEXT_COMMIT = "",
  REPLACE_CONTAINERS = "",
  SERVER_COMPOSE = "",
} = process.env;
const ANSWER = "Hello from the stand-in model.";
const OWNER = "owner@example.test";

async function signIn(page: Page) {
  await page.getByPlaceholder("Your email address").fill(OWNER);
  await page.getByPlaceholder("Password").fill("password12");
  await page.getByRole("button", { name: "Continue with email" }).click();
}

/** Sends a message and waits for one more answer. Bots have only a stand-in for a computer. */
async function say(page: Page, text: string) {
  const answers = page.getByRole("main").getByText(ANSWER);
  const before = await answers.count();
  await composer(page).fill(text);
  await composer(page).press("Enter");
  await expect(answers).toHaveCount(before + 1, { timeout: 90_000 });
}

/** Starts the board in the settings and adds an item. */
async function startBoard(page: Page, testInfo: TestInfo) {
  await page.goto("/app/bots");
  const settings = await openUserSettings(page, "boards");
  await settings.getByRole("button", { name: "Start board" }).click({ timeout: 60_000 });
  await page.getByRole("dialog").last().getByRole("button", { name: "Confirm" }).click();
  await expect(settings.getByText("Ready", { exact: true })).toBeVisible({ timeout: 60_000 });
  await page.goto("/app/board");
  await page.getByRole("button", { name: "New item" }).click();
  const form = page.getByRole("dialog", { name: "New item" });
  await form.getByLabel("Title").fill("Boil water");
  await form.getByRole("button", { name: "New item" }).click();
  await expect(form).toBeHidden({ timeout: 60_000 });
  await expectItem(page);
  await captureScreenshot(page, testInfo, "server-board");
}

async function expectItem(page: Page) {
  const ready = page.locator('[data-board-column="ready"]');
  await expect(ready).toContainText("Boil water", { timeout: 60_000 });
}

/** Asked inside the containers, because the page reads its version from the checkout. */
function expectRunning(commit: string) {
  for (const service of ["api", "worker", "web"]) {
    const running = execSync(`${SERVER_COMPOSE} exec -T ${service} printenv GIT_SHA`);
    expect(running.toString().trim(), service).toBe(commit);
  }
}

function image(service: string) {
  const container = execSync(`${SERVER_COMPOSE} ps -q ${service}`).toString().trim();
  return execSync(`docker inspect --format '{{.Config.Image}}' ${container}`).toString().trim();
}

/**
 * The browser gives up a page while Docker changes the networks of this machine. When it gives up
 * only some of the files, the page opens and stays blank.
 */
async function openPage(page: Page, address: string) {
  await expect(async () => {
    await page.goto(address);
    await expect(page.locator("#root > *").first()).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 60_000 });
}

test("a new public server lets only invited people in, answers, and keeps the chat", async ({
  page,
}, testInfo) => {
  // The containers reach this machine only when both servers listen on every address.
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  const mail = await startStandInMail(
    readFileSync(`${MAIL_FILES}/mail.key`),
    readFileSync(`${MAIL_FILES}/mail.pem`),
    Number(MAIL_PORT),
  );
  try {
    await page.goto("/sign-up");
    await signUp(page, "stranger@example.test");
    await expect(page.getByText("Email is not allowed to register")).toBeVisible();

    await page.goto("/sign-up");
    await signUp(page, OWNER);
    await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
    await expect.poll(() => mail.link(OWNER), { timeout: 30_000 }).toBeTruthy();
    await page.goto(mail.link(OWNER)!);
    await page.waitForURL((url) => url.pathname === "/sign-in");
    await signIn(page);
    await connectModel(page, `http://${MODEL_HOST}:${model.port}/v1`);
    await say(page, "first tea");
    await captureScreenshot(page, testInfo, "server-first-bot");

    const chat = new URL(page.url()).pathname;
    const problems = await walkSettings(page, testInfo, INSTALL);
    await startBoard(page, testInfo);

    await page.goto("about:blank");
    execSync(REPLACE_CONTAINERS, { stdio: "inherit" });
    await expect(async () => {
      await page.goto(chat);
      await expect(composer(page)).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
    await expect(page.getByRole("main").getByText("first tea").last()).toBeVisible();
    await say(page, "second tea");
    await page.goto("/app/board");
    await expectItem(page);
    expect(problems).toEqual([]);
  } finally {
    model.close();
    mail.close();
  }
});

test("a restored public server still has the account and the chat", async ({ page }, testInfo) => {
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    await page.goto("/sign-in");
    await signIn(page);
    await page.waitForURL((url) => url.pathname.startsWith("/app"));
    const bots = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    expect(bots).toHaveLength(1);
    await page.goto(`/app/${bots[0]!.id}`);
    await expect(page.getByRole("main").getByText("second tea").last()).toBeVisible();
    await say(page, "third tea");
    await captureScreenshot(page, testInfo, "server-restored");
    await page.goto("/app/board");
    await expectItem(page);
  } finally {
    model.close();
  }
});

test("the owner updates the public server with the button", async ({ page, context }, testInfo) => {
  test.setTimeout(720_000);
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  let git: Awaited<ReturnType<typeof startStandInGit>> | undefined;
  const nextVersion = async () => (await page.request.get("/next-version.txt")).text();
  try {
    await page.goto("/sign-in");
    await signIn(page);
    await page.waitForURL((url) => url.pathname.startsWith("/app"));
    const [bot] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    expect((await nextVersion()).trim()).not.toBe("The next version");

    await page.goto("/app/bots");
    const settings = await openUserSettings(page, "updates");
    const check = settings.getByRole("button", { name: "Check for updates" });
    await check.click();
    const noAnswer = settings.getByText(/^Could not read main from /);
    await expect(noAnswer).toBeVisible({ timeout: 60_000 });
    git = await startStandInGit(
      GIT_FOLDER,
      readFileSync(`${MAIL_FILES}/mail.key`),
      readFileSync(`${MAIL_FILES}/mail.pem`),
      Number(GIT_PORT),
    );
    await check.click();
    await expect(settings.getByText("Update available")).toBeVisible({ timeout: 60_000 });
    await expect(noAnswer).toBeHidden();
    await captureScreenshot(page, testInfo, "server-update-available");
    await settings.getByRole("button", { name: "Update", exact: true }).click();
    const updating = settings.getByText(/^Updating — your bots will continue/);
    await expect(updating).toBeVisible();

    // The guide says that bots keep working while the new version is built.
    const chat = await context.newPage();
    await chat.goto(`/app/${bot!.id}`);
    await expect(chat.getByRole("main").getByText("third tea").last()).toBeVisible();
    await say(chat, "tea during the update");
    await chat.close();
    await expect(updating).toBeVisible();

    const done = settings.getByText("Updated", { exact: true });
    await expect(done.or(settings.getByRole("alert")).first()).toBeVisible({ timeout: 600_000 });
    await captureScreenshot(page, testInfo, "server-updated");
    await expect(done).toBeVisible();

    await openPage(page, `/app/${bot!.id}`);
    expect((await nextVersion()).trim()).toBe("The next version");
    expectRunning(NEXT_COMMIT);
    await expect(page.getByRole("main").getByText("tea during the update").last()).toBeVisible();
    await say(page, "tea after the update");
    await openUserSettings(page, "updates");
    await check.click();
    await expect(settings.getByText("Up to date")).toBeVisible({ timeout: 60_000 });
  } finally {
    model.close();
    git?.close();
  }
});

test("the old version comes back when the new one cannot start", async ({ page }, testInfo) => {
  test.setTimeout(720_000);
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  const git = await startStandInGit(
    GIT_FOLDER,
    readFileSync(`${MAIL_FILES}/mail.key`),
    readFileSync(`${MAIL_FILES}/mail.pem`),
    Number(GIT_PORT),
  );
  const failure =
    "The update did not work. The server still runs the version it had. The updater's log says why.";
  try {
    await page.goto("/sign-in");
    await signIn(page);
    await page.waitForURL((url) => url.pathname.startsWith("/app"));
    const [bot] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    await page.goto("/app/bots");
    const settings = await openUserSettings(page, "updates");
    await settings.getByRole("button", { name: "Check for updates" }).click();
    await settings.getByRole("button", { name: "Update", exact: true }).click({ timeout: 60_000 });
    await expect(settings.getByText(/^Updating — your bots will continue/)).toBeVisible();
    await expect(settings.getByRole("alert")).toBeVisible({ timeout: 600_000 });
    await captureScreenshot(page, testInfo, "server-update-failed");
    await expect(settings.getByRole("alert")).toHaveText(failure);

    expectRunning(NEXT_COMMIT);
    const log = execSync(`${SERVER_COMPOSE} logs updater`).toString();
    expect(log).toContain("This version cannot start");
    // The version that runs again does not know the first change. Nothing is left of the second.
    const list = `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT tablename FROM pg_tables"`;
    const tables = execSync(`${SERVER_COMPOSE} exec -T postgres sh -c '${list}'`).toString();
    expect(tables.split("\n")).toContain("Cup");
    expect(tables.split("\n")).not.toContain("Plate");
    await openPage(page, `/app/${bot!.id}`);
    await expect(page.getByRole("main").getByText("tea after the update").last()).toBeVisible();
    await say(page, "tea after the failed update");
  } finally {
    model.close();
    git.close();
  }
});

test("the command of the guide goes back to the version before", async ({ page }, testInfo) => {
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    await page.goto("/sign-in");
    await signIn(page);
    await page.waitForURL((url) => url.pathname.startsWith("/app"));
    const [bot] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    await page.goto("about:blank");

    const goBack = () => execSync(GO_BACK, { shell: "/bin/bash" }).toString();
    const left = image("api");
    expect(goBack()).toMatch(/^Rolled back to /);
    expectRunning(NEXT_COMMIT);
    await openPage(page, `/app/${bot!.id}`);
    await expect(
      page.getByRole("main").getByText("tea after the failed update").last(),
    ).toBeVisible();
    await say(page, "tea after going back");
    await captureScreenshot(page, testInfo, "server-went-back");

    // Now the other image is the one to go to. Without its newest migrations it is an older version.
    const remove = "rm -r packages/db/prisma/migrations/2*";
    const older = "docker run --name older --network none --user root --entrypoint sh";
    execSync(`${older} ${left} -c '${remove}'`);
    execSync(`docker commit older ${left} && docker rm older`);
    expect(goBack()).toMatch(/^The update changed the database, /);
    expectRunning(NEXT_COMMIT);
    await say(page, "tea after the refusal");
  } finally {
    model.close();
  }
});

test("an older image starts with the new Compose file", async ({ page }) => {
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    const current = image("api");
    const remove = "rm infra/compose/start-api.sh";
    execSync(`docker run --name older --network none --user root ${current} ${remove}`);
    execSync(`docker commit --change "USER node" older ${current} && docker rm older`);
    const start = "up -d --wait --no-deps --no-build --pull never --force-recreate api";
    execSync(`${SERVER_COMPOSE} ${start}`);
    // What Prisma writes, so the start was the one from before the script.
    const log = execSync(`${SERVER_COMPOSE} logs api`).toString();
    expect(log).toContain("No pending migrations to apply.");

    await openPage(page, "/sign-in");
    await signIn(page);
    await page.waitForURL((url) => url.pathname.startsWith("/app"));
    const [bot] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    await openPage(page, `/app/${bot!.id}`);
    await expect(page.getByRole("main").getByText("tea after the refusal").last()).toBeVisible();
    await say(page, "tea with the older image");
  } finally {
    model.close();
  }
});
