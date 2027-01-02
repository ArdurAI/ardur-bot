import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { connectModel, runCommand, signUp } from "../e2e/first-start";
import { captureScreenshot, openUserSettings } from "../e2e/helpers";
import { settingsSections, watch } from "../e2e/page-watch";
import { startStandInModel } from "../e2e/stand-in-model";

const { MODEL_HOST = "host.docker.internal", MODEL_PORT = "0", SERVER_COMPOSE = "" } = process.env;
const GUIDE = path.resolve(import.meta.dirname, "../../../docs/self-host.md");
const GUIDE_COMPOSE = "docker compose --env-file .env -f infra/compose/docker-compose.prod.yml";
const ONLY_FOR_THE_OWNER = ["computer", "devices", "import", "boards"];

/** Runs the command of the guide for this server and returns what it says. */
function makeOwner(email: string) {
  const section = readFileSync(GUIDE, "utf8").split("\n## Change the owner\n")[1] ?? "";
  const command = /^```bash\n([\s\S]+?)^```$/m.exec(section)?.[1] ?? "";
  expect(command).toContain(GUIDE_COMPOSE);
  const here = command
    .replace(GUIDE_COMPOSE, SERVER_COMPOSE)
    .replace("new-owner@example.com", email);
  return execFileSync("bash", ["-c", here], { encoding: "utf8" }).trim();
}

/** The pages in Settings that only the owner of the server has. */
async function ownerPages(page: Page) {
  // These pages are hidden until this answer says who the person is.
  const known = page.waitForResponse((answer) => answer.url().endsWith("/rpc/bootstrap"));
  await page.goto("/app");
  await (await known).finished();
  const settings = await openUserSettings(page);
  const sections = await settingsSections(settings);
  return ONLY_FOR_THE_OWNER.filter((section) => sections.includes(section));
}

/** Runs after server-install.spec.ts, on the same server. */
test("the command of the guide gives the server to another person", async ({
  page,
  browser,
}, testInfo) => {
  const model = await startStandInModel("0.0.0.0", Number(MODEL_PORT));
  const before = await (await browser.newContext()).newPage();
  try {
    await before.goto("/sign-in");
    await before.getByPlaceholder("Your email address").fill("owner@example.test");
    await before.getByPlaceholder("Password").fill("password12");
    await before.getByRole("button", { name: "Continue with email" }).click();
    await before.waitForURL((url) => url.pathname.startsWith("/app"));
    expect(await ownerPages(before)).toEqual(ONLY_FOR_THE_OWNER);

    await page.goto("/sign-up");
    await signUp(page, "next@example.test");
    await connectModel(page, `http://${MODEL_HOST}:${model.port}/v1`);
    const chat = page.url();
    expect(await ownerPages(page)).toEqual([]);

    expect(makeOwner("nobody@example.test")).toBe("UPDATE 0");
    expect(await ownerPages(before)).toEqual(ONLY_FOR_THE_OWNER);
    expect(makeOwner("Next@example.test")).toBe("UPDATE 1");
    expect(await ownerPages(before)).toEqual([]);
    expect(await ownerPages(page)).toEqual(ONLY_FOR_THE_OWNER);

    // The pages work for the new owner, and the bots of both people go on.
    const seen = watch(page, (name) => testInfo.outputPath(`${name}.png`));
    const settings = page.getByTestId("user-settings");
    for (const section of ["computer", "devices", "boards"]) {
      await seen.visit(`new owner ${section}`, async () => {
        await page.getByTestId(`settings-nav-${section}`).click();
        await seen.settle(settings);
        await captureScreenshot(page, testInfo, `server-new-owner-${section}`);
      });
    }
    expect(seen.problems).toEqual([]);
    await page.goto(chat);
    await runCommand(page, "printf 'plate-%s' 1", "plate-1", 240_000);
  } finally {
    // The next walks use the first owner.
    makeOwner("owner@example.test");
    await before.context().close();
    model.close();
  }
});
