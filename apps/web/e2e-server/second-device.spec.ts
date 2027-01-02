import { execFile, execSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, openUserSettings, rpc } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";

const {
  RESTART = "",
  CLI = "../cli/dist/ardur.mjs",
  DEVICE_ORIGIN: ORIGIN = "https://127.0.0.1:43119",
} = process.env;

/** What the guide tells the owner of a server from source. With Docker, RESTART has it. */
const SWITCHED_ON = {
  ARDURBOT_DEVICE_LISTENER_ENABLED: "true",
  ARDURBOT_DEVICE_LISTENER_ORIGIN: ORIGIN,
};

/** The command-line tool on a computer with this settings folder. */
function commandLine(folder: string) {
  const env = { ...process.env, XDG_CONFIG_HOME: folder };
  return (...words: string[]) =>
    new Promise<{ code: number; said: string }>((resolve) => {
      execFile("node", [CLI, ...words], { env, timeout: 240_000 }, (error, out, problem) => {
        const code = error ? Number(error.code ?? 1) : 0;
        resolve({ code, said: `${out}${problem}`.trim() });
      });
    });
}

async function restart(page: Page) {
  await page.goto("about:blank");
  execSync(RESTART, { stdio: "inherit", env: { ...process.env, ...SWITCHED_ON } });
}

async function openDevices(page: Page) {
  await expect(async () => {
    await page.goto("/app");
    const settings = page.locator("header.app-drag").getByRole("button", { name: "Settings" });
    await expect(settings).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 180_000 });
  await openUserSettings(page, "devices");
  return page.getByTestId("devices-settings");
}

/** Runs after server-install.spec.ts, on the same server. */
test("the command-line tool is a second device until the owner removes it", async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const model = await startStandInModel("0.0.0.0", Number(process.env.MODEL_PORT));
  const folder = await mkdtemp(path.join(tmpdir(), "second-device-"));
  const ardur = commandLine(path.join(folder, "one"));
  try {
    await page.goto("/sign-in");
    await page.getByPlaceholder("Your email address").fill("owner@example.test");
    await page.getByPlaceholder("Password").fill("password12");
    await page.getByRole("button", { name: "Continue with email" }).click();
    await page.waitForURL((url) => url.pathname.startsWith("/app"));
    const bots = await rpc<Array<{ id: string; name: string }>>(page, "bots/list", {});
    const bot = bots[0]!;

    // A new server lets no device in, and says how to change that.
    let devices = await openDevices(page);
    const pair = page.getByRole("button", { name: "Pair device", exact: true });
    const off = devices.getByRole("status");
    await expect(off).toContainText("Pairing phones is switched off on this server.");
    await expect(off.getByRole("link", { name: "How to switch it on" })).toBeVisible();
    await expect(pair).toBeDisabled();
    await captureScreenshot(page, testInfo, "server-devices-off");

    await restart(page);
    devices = await openDevices(page);
    await pair.click();
    await devices.getByRole("button", { name: "Copy pairing code" }).click();
    await expect(devices.getByText("Expires in five minutes.")).toBeVisible();
    await captureScreenshot(page, testInfo, "server-devices-code");
    const code = await page.evaluate(() => navigator.clipboard.readText());
    expect(JSON.parse(code).hints[0]).toBe(ORIGIN);

    const paired = await ardur("pair", code);
    expect(paired.said).toContain("Paired with");
    expect(paired.code).toBe(0);
    // The code is good for one device.
    const again = await commandLine(path.join(folder, "two"))("pair", code);
    expect(again.code).not.toBe(0);
    expect(again.said).toContain("This pairing code has expired or was used before.");

    expect((await ardur("status")).said).toContain("Device is valid.");
    expect((await ardur("bots")).said).toBe(`${bot.id}\t${bot.name}`);
    const hello = await ardur("send", bot.name, "Good morning", "--wait");
    expect(hello).toEqual({ code: 0, said: "Hello from the stand-in model." });

    // A command of a task from a device waits for the owner at home.
    const asked = await ardur("send", bot.name, "run: printf 'cup-%s' 42", "--wait");
    expect(asked.said).toContain("This run needs input at home");
    expect(asked.code).toBe(4);
    const wait = /ardur (wait --run \S+)$/.exec(asked.said)?.[1]?.split(" ") ?? [];
    await page.goto(`/app/${bot.id}`);
    const allow = page.getByRole("button", { name: "Allow once", exact: true });
    await expect(allow).toBeVisible();
    await expect(page.getByText("A paired device or chat account sent this task.")).toBeVisible();
    await captureScreenshot(page, testInfo, "server-devices-asked");
    await allow.click();
    const answer = await ardur(...wait);
    expect(answer.said).toContain("cup-42");
    expect(answer.code).toBe(0);
    // The yes was for that one command. The next one asks again, and a no keeps it from running.
    const next = await ardur("send", bot.name, "run: printf 'cup-%s' 44", "--wait");
    const nextWait = /ardur (wait --run \S+)$/.exec(next.said)?.[1]?.split(" ") ?? [];
    await page.getByRole("button", { name: "Deny", exact: true }).click();
    const denied = await ardur(...nextWait);
    console.log("denied", denied.code, denied.said);
    expect(denied.said).not.toContain("cup-44");

    devices = await openDevices(page);
    const device = devices.getByRole("listitem").filter({ hasText: "Command line" });
    await expect(device).toContainText("Last used");
    await expect(device).not.toContainText("Last used: Never");
    await device.getByRole("button", { name: "Rename" }).click();
    await device.getByLabel("Device name").fill("Kitchen");
    await device.getByRole("button", { name: "Save" }).click();
    await expect(device).toContainText("Kitchen");
    await captureScreenshot(page, testInfo, "server-devices-paired");
    // What the tool sent stands in the chat of the bot.
    await page.goto(`/app/${bot.id}`);
    await expect(page.getByRole("main").getByText("cup-42").last()).toBeVisible();

    await restart(page);
    devices = await openDevices(page);
    expect((await ardur("status")).said).toContain("Device is valid.");

    await device.getByRole("button", { name: "Revoke" }).click();
    await expect(device).toContainText("Revoked");
    await captureScreenshot(page, testInfo, "server-devices-revoked");
    for (const words of [["status"], ["bots"], ["send", bot.id, "run: printf 'cup-%s' 43"]]) {
      const refused = await ardur(...words);
      console.log(words[0], refused.code, refused.said);
      expect(refused.code).not.toBe(0);
    }
    await page.goto(`/app/${bot.id}`);
    await expect(page.getByRole("main").getByText("cup-42").last()).toBeVisible();
    await expect(page.getByText("cup-%s' 43")).toHaveCount(0);
  } finally {
    model.close();
    await rm(folder, { recursive: true, force: true });
  }
});
