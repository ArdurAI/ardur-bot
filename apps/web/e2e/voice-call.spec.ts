import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

type Heard = { hear: (text: string) => boolean };
type Thread = {
  run: { id: string; status: string } | null;
  messages: { id: string; runId?: string; blocks: { kind: string; status?: string }[] }[];
};

/** The browser's speech recognition and player, without a microphone or a speaker. */
async function installVoice(page: Page) {
  await page.addInitScript(() => {
    type Result = { resultIndex: number; results: { transcript: string }[][] };
    let active: Recognition | null = null;
    class Recognition {
      onresult: ((event: Result) => void) | null = null;
      onerror = null;
      onend = null;
      start() {
        active = this;
      }
      stop() {
        if (active === this) active = null;
      }
      abort() {
        this.stop();
      }
    }
    class Player {
      src = "";
      onended: (() => void) | null = null;
      onerror = null;
      play() {
        setTimeout(() => this.onended?.(), 50);
        return Promise.resolve();
      }
      pause() {}
    }
    const hear = (transcript: string) => {
      if (!active?.onresult) return false;
      active.onresult({ resultIndex: 0, results: [[{ transcript }]] });
      return true;
    };
    Object.assign(window, { SpeechRecognition: Recognition, Audio: Player, hear });
  });
}

const hear = (page: Page, text: string) =>
  page.evaluate((words) => (window as unknown as Heard).hear(words), text);

/** Speaks as soon as the call listens. */
const speak = (page: Page, text: string) =>
  expect.poll(() => hear(page, text), { timeout: 30_000 }).toBe(true);

test("a call sends the whole answer and leaves an approval to the screen", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await installVoice(page);
  const stamp = Date.now();
  await signup(page, `voice-call-${stamp}@example.test`, "password12", `Call ${stamp}`);
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "voice/connect", { provider: "scripted", apiKey: "fake-scripted-voice-key" });
  await rpc(page, "approvalRules/set", {
    effect: "require_approval",
    matchKind: "connector",
    matchValue: "destination.write",
  });
  // Voice is pressed before the page knows whether it is set up.
  const pressed = Promise.withResolvers<void>();
  await page.route("**/rpc/voice/status", async (route) => {
    await pressed.promise;
    await route.continue();
  });
  await page.reload({ waitUntil: "domcontentloaded" });

  const spoken: string[] = [];
  const answers: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/voice/speak") spoken.push(request.postDataJSON().text);
    if (path === "/rpc/threads/answer") answers.push(request.postDataJSON().json.answer);
  });
  const said = () => spoken.join(" ");

  await page
    .getByTestId("composer-bar")
    .getByRole("button", { name: "Voice", exact: true })
    .click();
  pressed.resolve();
  const call = page.getByTestId("call-view");
  await expect(call).toContainText("Listening…");

  await speak(page, "Ask me which city to use");
  await expect.poll(said, { timeout: 30_000 }).toContain("Which city should I use?");
  const answer = "Yes, Berlin, but not the second one";
  await speak(page, answer);
  await expect.poll(() => answers, { timeout: 15_000 }).toEqual([answer]);

  await speak(page, "Write this to the destination crm as a note");
  await expect(call).toContainText("Needs you", { timeout: 45_000 });
  await expect(call).toContainText("Hang up first, then answer on screen.");
  await expect.poll(said).toContain("Hang up first, then answer on screen.");
  // The microphone is off, so nothing that is said can count as an approval.
  expect(await hear(page, "Yes")).toBe(false);
  await captureScreenshot(page, testInfo, "voice-call-approval");

  // Allowed somewhere else, for example on the phone: the call goes on by itself.
  const thread = await rpc<Thread>(page, "threads/get", { botId });
  const ask = thread.messages.findLast(({ blocks }) =>
    blocks.some((block) => block.kind === "ask" && block.status !== "answered"),
  );
  const runId = thread.run!.id;
  await rpc(page, "threads/answer", { botId, runId, messageId: ask!.id, answer: "allow" });
  await expect(call).toContainText("Listening…", { timeout: 45_000 });
  expect(answers).toEqual([answer]);
  await call.getByRole("button", { name: "Hang up", exact: true }).click();
  await expect(call).toHaveCount(0);

  // The keys of the app rest during a call. Space on "Hang up" hangs up while the bot works.
  const sent = Promise.withResolvers<void>();
  await page.route("**/rpc/threads/send", async (route) => {
    await sent.promise;
    await route.continue();
  });
  await page
    .getByTestId("composer-bar")
    .getByRole("button", { name: "Voice", exact: true })
    .click();
  await speak(page, "Say hello");
  await expect(call).toContainText("Working…");
  await page.evaluate(() => {
    const keys: string[] = [];
    Object.assign(window, { keptFromBrowser: keys });
    window.addEventListener("keydown", (event) => {
      if (event.defaultPrevented) keys.push(event.key.toLowerCase());
    });
  });
  await page.keyboard.press("ControlOrMeta+K");
  await page.keyboard.press("ControlOrMeta+,");
  expect(
    await page.evaluate(() => (window as unknown as { keptFromBrowser: string[] }).keptFromBrowser),
  ).toEqual(["k", ","]);
  await captureScreenshot(page, testInfo, "voice-call-keys");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(page.getByTestId("user-settings")).toHaveCount(0);
  await call.getByRole("button", { name: "Hang up", exact: true }).focus();
  await page.keyboard.press("Space");
  await expect(call).toHaveCount(0);
  sent.resolve();
  await page.keyboard.press("ControlOrMeta+K");
  await expect(page.getByTestId("command-palette")).toBeVisible();
});

test("leaving the chat ends its call", async ({ page }) => {
  test.setTimeout(120_000);
  await installVoice(page);
  const stamp = Date.now();
  await signup(page, `voice-leave-${stamp}@example.test`, "password12", `Leave ${stamp}`);
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "voice/connect", { provider: "scripted", apiKey: "fake-scripted-voice-key" });
  const other = await rpc<{ id: string }>(page, "bots/create", {
    name: "Helper",
    title: "",
    description: "",
    instructions: "",
    notifyOnFinish: true,
  });
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Tea group",
    botIds: [botId, other.id],
  });
  await page.goto(`/app/${botId}`);
  const voice = page
    .getByTestId("composer-bar")
    .getByRole("button", { name: "Voice", exact: true });
  const call = page.getByTestId("call-view");
  // The way a click on a notification changes the chat: without loading the page again.
  const show = (path: string) =>
    page.evaluate((to) => {
      window.history.pushState(null, "", to);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, path);
  await voice.click();
  await expect(call).toContainText("Listening…");
  await show(`/app/g/${group.id}`);
  await expect(page.getByPlaceholder(/^Message Tea group/)).toBeVisible();
  await expect(call).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+K");
  await expect(page.getByTestId("command-palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await show(`/app/${botId}`);
  await expect(voice).toBeVisible();
  await expect(call).toHaveCount(0);
  expect(await hear(page, "Nobody should hear this")).toBe(false);
});
