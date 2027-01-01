import { expect, test } from "@playwright/test";
import { composer, runCommand } from "../e2e/first-start";
import { captureScreenshot, openUserSettings } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";
import { walkSettings } from "./settings-walk";

const { HOME_URL = "", INSTALL = "", MODEL_PORT = "0" } = process.env;

/**
 * Runs after server-restored.spec.ts, with the same server under a name of the home network and
 * without https. There browsers leave out the clipboard, random IDs and the microphone.
 */
test("a server at home works over plain http", async ({ page }, testInfo) => {
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  try {
    await page.goto(`${HOME_URL}/sign-in`);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    await page.getByPlaceholder("Your email address").fill("owner@example.test");
    await page.getByPlaceholder("Password").fill("password12");
    await page.getByRole("button", { name: "Continue with email" }).click();
    await page.waitForURL((url) => url.pathname.startsWith("/app"));
    await page.goto(`${HOME_URL}/app/bots`);
    await expect(composer(page)).toBeEnabled();
    await runCommand(page, "printf 'plain-%s' 42", "plain-42", 240_000);

    // What was copied can be pasted.
    const settings = await openUserSettings(page, "account");
    await settings.getByRole("button", { name: "Copy Space ID" }).click();
    await expect(settings.getByText("Copied", { exact: true })).toBeVisible();
    const id = await settings.locator("code").first().innerText();
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await composer(page).focus();
    await page.keyboard.press("ControlOrMeta+V");
    await expect(composer(page)).toHaveValue(id);
    await captureScreenshot(page, testInfo, "server-plain-http");
    await composer(page).fill("");

    expect(await walkSettings(page, testInfo, INSTALL)).toEqual([]);
  } finally {
    model.close();
  }
});
