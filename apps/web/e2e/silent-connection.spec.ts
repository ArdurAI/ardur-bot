import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, createNamedBot, signup } from "./helpers";

type Lines = Window & { lines: Array<{ silent: boolean }> };

/** Lets a live connection go silent without an end, as after sleep or a change of network. */
async function watchLiveConnections(page: Page) {
  await page.addInitScript(() => {
    const lines: Lines["lines"] = [];
    (window as unknown as Lines).lines = lines;
    const send = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await send(input, init);
      const address = input instanceof Request ? input.url : String(input);
      if (!address.endsWith("/threads/subscribe") || !response.body) return response;
      const line = { silent: false };
      lines.push(line);
      const body = response.body.pipeThrough(
        new TransformStream({
          transform: (chunk, controller) => {
            if (!line.silent) controller.enqueue(chunk);
          },
        }),
      );
      return new Response(body, response);
    };
  });
}

test("a chat catches up by itself after its connection went silent", async ({
  page,
  context,
}, testInfo) => {
  await watchLiveConnections(page);
  await signup(page, `silent-${Date.now()}@example.test`, "password12", "Tea Person");
  await completeOnboarding(page);
  const botId = await createNamedBot(page, "Kettle");
  const send = async (from: Page, text: string) => {
    const field = from.locator('textarea[name="chat-message"]');
    await field.fill(text);
    await field.press("Enter");
  };
  const message = (from: Page, text: string) => from.getByRole("main").getByText(text).first();

  const other = await context.newPage();
  await other.goto(`/app/${botId}`);
  await send(other, "Green tea from the other window");
  await expect(message(page, "Green tea from the other window")).toBeVisible();
  // At the end of an answer the page reads the chat once more, which must not bring the next one.
  await expect(page.getByRole("main").getByText(/done\. i handled:.*Green tea/)).toBeVisible();

  const silenced = await page.evaluate(() => {
    const { lines } = window as unknown as Lines;
    for (const line of lines) line.silent = true;
    return lines.length;
  });
  expect(silenced).toBeGreaterThan(0);
  await send(other, "Black tea during the silence");
  await expect(message(other, "Black tea during the silence")).toBeVisible();
  // Nothing else brings the message, so the next step shows that the page connected again.
  await page.waitForTimeout(8_000);
  await expect(message(page, "Black tea during the silence")).toBeHidden();

  await expect(message(page, "Black tea during the silence")).toBeVisible({ timeout: 40_000 });
  await send(other, "White tea after the silence");
  // Shorter than the silence after which the page would read the chat again.
  await expect(message(page, "White tea after the silence")).toBeVisible({ timeout: 10_000 });
  await captureScreenshot(page, testInfo, "silent-connection");
});
