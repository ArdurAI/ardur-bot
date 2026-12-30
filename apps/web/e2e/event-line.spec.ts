import { expect, test } from "@playwright/test";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("shows a webhook event as one line and its data on request", async ({ page }, testInfo) => {
  const apiUrl = process.env.API_URL;
  if (!apiUrl) throw new Error("The e2e API URL is missing");
  const stamp = Date.now();
  await signup(page, `event-line-${stamp}@example.test`, "password12", "Event Line");
  await completeOnboarding(page);

  const { secret, path } = await rpc<{ secret: string; path: string }>(
    page,
    "bots/rotateWebhookSecret",
    { botId: activeBotId(page) },
  );
  const delivered = await page.request.post(`${apiUrl}${path}`, {
    headers: { authorization: `Bearer ${secret}` },
    data: { event: "build.finished", note: "The kettle build is <green>." },
  });
  expect(delivered.ok()).toBe(true);

  await page.reload({ waitUntil: "domcontentloaded" });
  const line = page.getByTestId("event-line");
  const button = line.getByRole("button", { name: /^Event from another program: build\.finished/ });
  await expect(button).toBeVisible({ timeout: 15_000 });
  await expect(button).toHaveAttribute("aria-expanded", "false");
  // Neither the chat nor the bot list shows the text that is meant for the bot.
  await expect(page.getByText("untrusted_delivery_payload")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "event-line");

  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(line.getByText("The kettle build is <green>.")).toBeVisible();
  await captureScreenshot(page, testInfo, "event-line-open");
});
