import { expect, test } from "@playwright/test";
import { captureScreenshot, openNewBot, openUserSettings, rpc } from "../e2e/helpers";

const SENTENCE = "cannot work on your computer";

// Runs after server-install.spec.ts, which makes the owner's account.
test("the server offers the owner's computer only where it can reach it", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  // The published images reach it through the connected app. The source Compose file cannot.
  const reachable = process.env.INSTALL === "images";
  await page.goto("/sign-in");
  await page.getByPlaceholder("Your email address").fill("owner@example.test");
  await page.getByPlaceholder("Password").fill("password12");
  await page.getByRole("button", { name: "Continue with email" }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/app"));
  // The start page is the Dashboard, which has no list of bots.
  await page.goto("/app/bots");
  await expect(page.getByTestId("create-menu-trigger")).toBeVisible();

  type Options = { hostSupported?: boolean };
  const options = await rpc<Options>(page, "computer/creationOptions", undefined);
  expect(options.hostSupported).toBe(reachable);
  for (const runtimeKind of ["hermes", "codex-app-server", "claude-code", "antigravity"]) {
    const answer = await rpc<unknown>(page, "runtimes/availability", { runtimeKind });
    expect(JSON.stringify(answer).includes(SENTENCE), runtimeKind).toBe(!reachable);
  }
  type Fleet = { targets: { id: string }[] };
  const { targets } = await rpc<Fleet>(page, "fleet/list", {});
  expect(targets.some(({ id }) => id === "host")).toBe(reachable);
  if (!reachable) {
    const choice = rpc(page, "deployment/update", { computerHost: "this-mac" });
    await expect(choice).rejects.toThrow("400");
  }

  await openNewBot(page);
  const form = page.getByTestId("create-bot-form");
  await expect(form.getByText("This computer", { exact: true })).toHaveCount(reachable ? 1 : 0);
  await captureScreenshot(page, testInfo, "server-new-bot");

  const settings = await openUserSettings(page, "computer");
  await expect(settings.getByTestId("computer-profiles-settings")).toBeVisible();
  await captureScreenshot(page, testInfo, "server-computers");
});
