import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";

test("composer menu and slash commands", async ({ page }, testInfo) => {
  await signup(page, `composer-menu-${Date.now()}@example.test`, "password12", "Composer Test");
  await completeOnboarding(page);
  await page.waitForURL(/\/app\/(?!bots$)[^/]+$/);
  await page.getByRole("button", { name: "Add files or photos", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Slash commands", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Add folder", exact: true })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Integrations", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "composer-menu");
  await page.getByRole("menuitem", { name: "Slash commands", exact: true }).click();
  await expect(page.getByTestId("slash-picker")).toBeVisible();
  await expect(page.getByTestId("slash-picker")).toContainText("/remember");
  await captureScreenshot(page, testInfo, "composer-slash-commands");
  await page.getByRole("combobox", { name: /Message/ }).press("Escape");
  await expect(page.getByTestId("slash-picker")).toHaveCount(0);
  await page.getByRole("button", { name: "Add files or photos", exact: true }).click();
  await page.getByRole("menuitem", { name: "Integrations", exact: true }).click();
  await page.getByRole("menuitem", { name: "Manage…", exact: true }).click();
  await expect(page.getByTestId("user-settings")).toHaveAttribute(
    "data-settings-section",
    "integrations",
  );
  await expect(page.getByTestId("integration-github")).toBeVisible();
});

test("a message that could not be sent stays in the box and is stored once", async ({
  page,
}, testInfo) => {
  await signup(page, `composer-unsent-${Date.now()}@example.test`, "password12", "Unsent Test");
  await completeOnboarding(page);
  await page.waitForURL(/\/app\/(?!bots$)[^/]+$/);
  const nonces: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/threads/send"))
      nonces.push(request.postDataJSON().json.clientNonce);
  });
  const unavailable = (route: Route) =>
    route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad Gateway</h1>" });
  await page.route("**/rpc/threads/send", unavailable);
  const input = page.getByRole("combobox", { name: /Message/ });
  await input.fill("Water the plants");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("composer-error")).toContainText(
    "Could not send your message; try again.",
  );
  await expect(input).toHaveValue("Water the plants");
  await captureScreenshot(page, testInfo, "composer-unsent-message");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => nonces.length).toBe(2);
  await expect(input).toHaveValue("Water the plants");
  expect(nonces[1]).toBe(nonces[0]);
  // The same words typed again are a new message.
  await input.fill("");
  await input.fill("Water the plants");
  await page.unroute("**/rpc/threads/send", unavailable);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(input).toHaveValue("");
  await expect(page.getByTestId("composer-error")).toHaveCount(0);
  expect(nonces).toHaveLength(3);
  expect(nonces[2]).not.toBe(nonces[0]);
});
