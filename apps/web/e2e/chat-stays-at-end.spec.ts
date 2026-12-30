import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";
import { openWorkspaceView } from "./workspace-view";

function hiddenBelow(page: Page) {
  return page
    .getByTestId("transcript")
    .evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
}

test("keeps the latest message in view after a click, a new panel and a smaller window", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await signup(page, `chat-end-${Date.now()}@example.test`, "password12", "Chat End");
  await completeOnboarding(page);
  const transcript = page.getByTestId("transcript");
  const composer = page.locator('textarea[name="chat-message"]');
  const send = async (words: string) => {
    await composer.fill(`${words} ${"and a long line about tea ".repeat(30)}`);
    await composer.press("Enter");
    await expect(transcript).toContainText(words, { timeout: 60_000 });
    await expect(composer).toHaveValue("");
    // The next message would join a run that is still working, and then get no answer of its own.
    await expect(transcript).toContainText(`handled: ${words}`, { timeout: 60_000 });
  };
  await send("First kettle");
  await send("Second kettle");
  await expect.poll(() => hiddenBelow(page)).toBeLessThan(3);

  // A click between the messages must not lose the end of the chat.
  const box = (await transcript.boundingBox())!;
  await page.mouse.click(box.x + 6, box.y + box.height / 2);
  // Neither must an answer that arrives while the button is down.
  await composer.fill(`Slow kettle ${"and a long line about tea ".repeat(30)}`);
  await composer.press("Enter");
  await expect.poll(() => hiddenBelow(page)).toBeLessThan(3);
  await page.mouse.down();
  await expect(transcript).toContainText("handled: Slow kettle", { timeout: 60_000 });
  await page.mouse.up();
  await expect.poll(() => hiddenBelow(page)).toBeLessThan(3);
  await page.setViewportSize({ width: 1280, height: 480 });
  await expect.poll(() => hiddenBelow(page)).toBeLessThan(3);
  await page.setViewportSize({ width: 1280, height: 600 });
  await send("Third kettle");
  await expect.poll(() => hiddenBelow(page)).toBeLessThan(3);

  await openWorkspaceView(page, "Routines");
  await expect(page.getByTestId("side-panel")).toBeVisible();
  await expect.poll(() => hiddenBelow(page)).toBeLessThan(3);
  await captureScreenshot(page, testInfo, "chat-stays-at-end");
  for (const size of [
    { width: 1000, height: 600 },
    { width: 1280, height: 420 },
    { width: 1100, height: 480 },
  ]) {
    await page.setViewportSize(size);
    await expect.poll(() => hiddenBelow(page)).toBeLessThan(3);
  }

  // Somebody who reads older messages stays there, until they send one.
  await transcript.hover();
  await page.mouse.wheel(0, -500);
  await expect.poll(() => hiddenBelow(page)).toBeGreaterThan(100);
  await page.setViewportSize({ width: 1100, height: 520 });
  await expect.poll(() => hiddenBelow(page)).toBeGreaterThan(100);
  await send("Fourth kettle");
  await expect.poll(() => hiddenBelow(page)).toBeLessThan(3);
});
