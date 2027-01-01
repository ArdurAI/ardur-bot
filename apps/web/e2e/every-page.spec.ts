import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  claimDeploymentOwner,
  completeOnboarding,
  rpc,
  signup,
} from "./helpers";
import type { Watch } from "./page-watch";
import { settingsSections, watch } from "./page-watch";

const WIDE = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 844 };
/** True on the machines that run this test. */
const NO_BEADS = "Beads is not installed on this computer";

type Walk = { page: Page; seen: Watch; testInfo: TestInfo; who: string; botId: string };

async function look({ page, seen }: Walk, root: Locator) {
  await seen.settle(root);
  await seen.inspect(root, WIDE.width);
  await page.setViewportSize(PHONE);
  await seen.settle(root);
  await seen.inspect(root, PHONE.width);
  await page.setViewportSize(WIDE);
}

async function openPages(walk: Walk) {
  const { page, seen, botId } = walk;
  const body = page.locator("body");
  const helper = await rpc<{ id: string }>(page, "bots/create", {
    name: "Walk helper",
    title: "",
    description: "",
    notifyOnFinish: true,
    computerMode: "team",
  });
  const input = { name: "Walk group", botIds: [botId, helper.id] };
  const group = await rpc<{ id: string }>(page, "groups/create", input);
  const addresses = {
    start: "/app",
    dashboard: "/app?view=dashboard",
    board: "/app/board",
    ide: "/app/ide",
    team: "/app/team",
    bots: "/app/bots",
    bot: `/app/${botId}`,
    group: `/app/g/${group.id}`,
  };
  for (const [name, address] of Object.entries(addresses)) {
    await seen.visit(name, async () => {
      await page.goto(address);
      await look(walk, body);
    });
  }
  await seen.visit("bot settings", async () => {
    await page.goto(`/app/${botId}`);
    await page.getByTestId("bot-settings-trigger").click();
    await expect(page.getByTestId("bot-settings")).toBeVisible();
    await look(walk, body);
  });
}

async function openViews(walk: Walk) {
  const { page, seen, botId } = walk;
  const trigger = page.locator("[data-workspace-trigger]").first();
  const entries = page.getByRole("menuitemcheckbox");
  const body = page.locator("body");
  await page.goto(`/app/${botId}`);
  // Some views are offered only once the state of the computer is known.
  await seen.settle(body);
  await trigger.click();
  await expect(entries.first()).toBeVisible();
  const names = (await entries.allInnerTexts()).map((name) => name.trim());
  for (const name of names) {
    const entry = page.getByRole("menuitemcheckbox", { name, exact: true });
    await seen.visit(`view ${name}`, async () => {
      await page.goto(`/app/${botId}`);
      await seen.settle(body);
      await trigger.click();
      // The entry of a view that is already open would close it.
      const shown = (await entry.getAttribute("aria-checked")) === "true";
      await (shown ? page.keyboard.press("Escape") : entry.click());
      await expect(entries.first()).toBeHidden();
      await look(walk, body);
      await trigger.click();
      await expect(entry).toHaveAttribute("aria-checked", "true");
    });
  }
}

async function openSettings(walk: Walk) {
  const { page, seen, botId, testInfo, who } = walk;
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("composer-bar")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByTestId("user-settings");
  await expect(settings).toBeVisible();
  const sections = await settingsSections(settings);
  expect(sections.length).toBeGreaterThan(10);
  for (const section of sections) {
    await seen.visit(`settings ${section}`, async () => {
      await settings.getByTestId(`settings-nav-${section}`).click();
      await expect(settings).toHaveAttribute("data-settings-section", section);
      await look(walk, settings);
      await captureScreenshot(page, testInfo, `every-page-${who}-${section}`);
    });
  }
}

async function start(page: Page, testInfo: TestInfo, who: string): Promise<Walk> {
  await signup(page, `walk-${who}-${Date.now()}@example.test`, "password12", `Walk ${who}`);
  await completeOnboarding(page);
  const seen = watch(page, (name) => testInfo.outputPath(`${name}.png`));
  return { page, seen, testInfo, who, botId: activeBotId(page) };
}

/** Always leaves the list with the test, also when the walk itself stopped. */
async function finish({ seen, testInfo }: Walk, run: () => Promise<void>) {
  try {
    await run();
  } finally {
    const body = JSON.stringify({ problems: seen.problems, doubts: seen.doubts }, null, 2);
    await testInfo.attach("findings", { body, contentType: "application/json" });
    console.log(`findings of "${testInfo.title}":\n${body}`);
  }
  const open = seen.problems.filter((line) => !line.includes(NO_BEADS));
  expect(open).toEqual([]);
}

async function isOwner(page: Page) {
  const { me } = await rpc<{ me: { isDeploymentOwner: boolean } }>(page, "bootstrap", {});
  return me.isDeploymentOwner;
}

// Two tests, so that another test which waits for the owner's seat gets it in between.
for (const [part, walkPart] of Object.entries({
  "main page and view": async (walk: Walk) => {
    await openPages(walk);
    await openViews(walk);
  },
  "settings page": openSettings,
})) {
  test(`every ${part} opens without an error for the server's owner`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(300_000);
    const walk = await start(page, testInfo, "owner");
    await finish(walk, async () => {
      const release = await claimDeploymentOwner(page);
      try {
        expect(await isOwner(page)).toBe(true);
        await walkPart(walk);
      } finally {
        await release().catch((error: unknown) => walk.seen.note(String(error)));
      }
    });
  });
}

test("every page opens without an error for another person", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const walk = await start(page, testInfo, "member");
  test.skip(await isOwner(page), "The first person of an empty server owns it.");
  await finish(walk, async () => {
    await openPages(walk);
    await openViews(walk);
    await openSettings(walk);
  });
});

test("every page has room for its texts in German", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const walk = await start(page, testInfo, "german");
  await page.evaluate(() => localStorage.setItem("ardurbot.uiLocale", "de"));
  await finish(walk, async () => {
    await openPages(walk);
    await openSettings(walk);
  });
});
