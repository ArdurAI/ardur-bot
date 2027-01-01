import { execSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { composer, firstStart } from "../e2e/first-start";
import { captureScreenshot, openUserSettings, rpc } from "../e2e/helpers";
import { settingsSections, watch } from "../e2e/page-watch";
import { startStandInModel } from "../e2e/stand-in-model";

const { MODEL_HOST = "", MODEL_PORT = "0", REPLACE_CONTAINERS = "" } = process.env;
const ANSWER = "Hello from the stand-in model.";

/** Sends a message and waits for one more answer. Without a provider key the bot has no computer. */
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
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    await page.goto("/sign-up");
    const refused = await page.request.post("/api/auth/sign-up/email", {
      data: { name: "Stranger", email: "stranger@example.test", password: "password12" },
      headers: { origin: new URL(page.url()).origin },
    });
    expect(refused.status()).toBeGreaterThanOrEqual(400);
    await firstStart(page, "owner@example.test", `http://${MODEL_HOST}:${model.port}/v1`);
    await say(page, "first tea");
    await captureScreenshot(page, testInfo, "public-first-bot");

    const chat = new URL(page.url()).pathname;
    const seen = watch(page, (name) => testInfo.outputPath(`${name}.png`));
    const settings = await openUserSettings(page);
    for (const section of await settingsSections(settings)) {
      await seen.visit(`settings ${section}`, async () => {
        await settings.getByTestId(`settings-nav-${section}`).click();
        await expect(settings).toHaveAttribute("data-settings-section", section);
        await seen.settle(settings);
        await seen.inspect(settings, 1280);
        await captureScreenshot(page, testInfo, `public-settings-${section}`);
      });
    }
    const problems = [...seen.problems];
    console.log(JSON.stringify({ problems, doubts: seen.doubts }, null, 2));

    await page.goto("about:blank");
    execSync(REPLACE_CONTAINERS, { stdio: "inherit" });
    await page.goto(chat);
    await expect(page.getByRole("main").getByText("first tea").last()).toBeVisible();
    await say(page, "second tea");
    expect(problems).toEqual([]);
  } finally {
    model.close();
  }
});

test("a restored public server still has the account and the chat", async ({ page }, testInfo) => {
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    await page.goto("/sign-in");
    await page.getByPlaceholder("Your email address").fill("owner@example.test");
    await page.getByPlaceholder("Password").fill("password12");
    await page.getByRole("button", { name: "Continue with email" }).click();
    await page.waitForURL((url) => url.pathname.startsWith("/app"));
    const bots = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    expect(bots).toHaveLength(1);
    await page.goto(`/app/${bots[0]!.id}`);
    await expect(page.getByRole("main").getByText("second tea").last()).toBeVisible();
    await say(page, "third tea");
    await captureScreenshot(page, testInfo, "public-restored");
  } finally {
    model.close();
  }
});
