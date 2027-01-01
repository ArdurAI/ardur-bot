import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { composer, connectModel, signUp } from "../e2e/first-start";
import { captureScreenshot, rpc } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";
import { walkSettings } from "./settings-walk";
import { startStandInMail } from "./stand-in-mail";

const {
  INSTALL = "",
  MAIL_FILES = "",
  MAIL_PORT = "0",
  MODEL_HOST = "",
  MODEL_PORT = "0",
  REPLACE_CONTAINERS = "",
} = process.env;
const ANSWER = "Hello from the stand-in model.";
const OWNER = "owner@example.test";

async function signIn(page: Page) {
  await page.getByPlaceholder("Your email address").fill(OWNER);
  await page.getByPlaceholder("Password").fill("password12");
  await page.getByRole("button", { name: "Continue with email" }).click();
}

/** Sends a message and waits for one more answer. Without a provider key bots have no computer. */
async function say(page: Page, text: string) {
  const answers = page.getByRole("main").getByText(ANSWER);
  const before = await answers.count();
  await composer(page).fill(text);
  await composer(page).press("Enter");
  await expect(answers).toHaveCount(before + 1, { timeout: 90_000 });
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

    await page.goto("about:blank");
    execSync(REPLACE_CONTAINERS, { stdio: "inherit" });
    await expect(async () => {
      await page.goto(chat);
      await expect(composer(page)).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
    await expect(page.getByRole("main").getByText("first tea").last()).toBeVisible();
    await say(page, "second tea");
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
  } finally {
    model.close();
  }
});
