import { expect, test } from "@playwright/test";
import { composer, runCommand } from "../e2e/first-start";
import { captureScreenshot, rpc } from "../e2e/helpers";
import { startStandInModel } from "../e2e/stand-in-model";

/** Runs after server-install.spec.ts, on the server that its backup was restored into. */
test("a restored server still has the account, the chat and the bot's files", async ({
  page,
}, testInfo) => {
  // The saved model connection names this port, and its settings must be readable again.
  const model = await startStandInModel("0.0.0.0", Number(process.env.MODEL_PORT));
  try {
    const email = page.getByPlaceholder("Your email address");
    await expect(async () => {
      await page.goto("/sign-in");
      await expect(email).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
    await email.fill("owner@example.test");
    await page.getByPlaceholder("Password").fill("password12");
    await page.getByRole("button", { name: "Continue with email" }).click();
    await page.waitForURL((url) => url.pathname.startsWith("/app"));

    const bots = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    expect(bots).toHaveLength(1);
    await page.goto(`/app/${bots[0]!.id}`);
    await expect(composer(page)).toBeVisible();
    await expect(page.getByRole("main").getByText("teapot-kettle-42").last()).toBeVisible();

    // The bot gets a new computer, with the file it wrote before the backup.
    await runCommand(page, "sed s/^/restored-/ ~/tea.txt", "restored-kettle-42", 240_000);
    await captureScreenshot(page, testInfo, "server-restored");
  } finally {
    model.close();
  }
});
