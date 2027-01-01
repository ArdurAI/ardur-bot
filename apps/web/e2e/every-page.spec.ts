import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  claimDeploymentOwner,
  completeOnboarding,
  createNamedBot,
  rpc,
  signup,
} from "./helpers";

const WIDE = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 844 };
const BROKEN_TEXT = /\b(undefined|NaN|Invalid Date)\b|\[object Object\]|\{\w+\}/;
const FAILED_TEXT = /^(Could not|Couldn['’]t|Something went wrong|Failed to)/;

/** Writes down everything that looks broken, so one run shows all of it. */
function watch(page: Page) {
  const problems: string[] = [];
  const open = new Set<unknown>();
  let place = "start";
  const note = (text: string) => {
    const line = `${place}: ${text}`;
    if (!problems.includes(line)) problems.push(line);
  };
  const counts = (url: string) => /\/(rpc|api)\//.test(url) && !url.includes("threads/subscribe");
  page.on("request", (request) => {
    if (counts(request.url())) open.add(request);
  });
  page.on("requestfinished", (request) => open.delete(request));
  page.on("requestfailed", (request) => open.delete(request));
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (response.status() >= 400) note(`${response.status()} from ${path}`);
  });
  page.on("pageerror", (error) => note(`page error ${error.message}`));
  return {
    problems,
    note,
    goTo(name: string) {
      place = name;
    },
    /** Waits until nothing is being loaded. A page that never gets there is a finding too. */
    async settle(root: Locator) {
      await expect
        .poll(() => open.size, { timeout: 10_000, intervals: [150] })
        .toBe(0)
        .catch(() => note("still waits for an answer after 10 seconds"));
      await expect(root.getByText("Loading…", { exact: true }).filter({ visible: true }))
        .toHaveCount(0, { timeout: 5_000 })
        .catch(() => note('still says "Loading…"'));
    },
  };
}

type Watch = ReturnType<typeof watch>;

async function inspect(seen: Watch, root: Locator, width: number) {
  const found = await root.evaluate((node) => {
    const sideways: string[] = [];
    for (const item of [node, ...node.querySelectorAll<HTMLElement>("*")]) {
      const element = item as HTMLElement;
      const scrolls = /auto|scroll/.test(getComputedStyle(element).overflowX);
      const expected = element.closest('pre, table, [role="tablist"], textarea, code');
      if (!scrolls || expected || element.querySelector(":scope > table")) continue;
      if (element.scrollWidth > element.clientWidth + 1) {
        const by = element.scrollWidth - element.clientWidth;
        sideways.push(`${element.tagName.toLowerCase()}.${element.className} by ${by} px`);
      }
    }
    const page = document.documentElement;
    if (page.scrollWidth > page.clientWidth) sideways.push("the whole page");
    return { sideways, lines: (node as HTMLElement).innerText.split("\n") };
  });
  for (const part of found.sideways) seen.note(`scrolls sideways at ${width} px: ${part}`);
  for (const line of found.lines) {
    const text = line.trim();
    if (BROKEN_TEXT.test(text) || FAILED_TEXT.test(text)) seen.note(`shows "${text}"`);
  }
  for (const alert of await root.getByRole("alert").filter({ visible: true }).allInnerTexts()) {
    if (alert.trim()) seen.note(`alert "${alert.trim()}"`);
  }
}

async function look(page: Page, seen: Watch, root: Locator) {
  await seen.settle(root);
  await inspect(seen, root, WIDE.width);
  await page.setViewportSize(PHONE);
  await seen.settle(root);
  await inspect(seen, root, PHONE.width);
  await page.setViewportSize(WIDE);
}

type Part = (run: () => Promise<void>) => Promise<void>;

async function openPages(page: Page, seen: Watch, botId: string, groupId: string) {
  const body = page.locator("body");
  const addresses = ["/app", "/app?view=dashboard", "/app/board", "/app/ide", "/app/team"];
  addresses.push("/app/bots", `/app/${botId}`, `/app/g/${groupId}`);
  for (const address of addresses) {
    seen.goTo(address.replace(botId, "bot").replace(groupId, "group"));
    await page.goto(address);
    await look(page, seen, body);
  }
  await page.goto(`/app/${botId}`);
  seen.goTo("bot settings");
  await page.getByTestId("bot-settings-trigger").click();
  await expect(page.getByTestId("bot-settings")).toBeVisible();
  await look(page, seen, body);
}

async function openViews(page: Page, seen: Watch, botId: string) {
  const views = page.getByRole("button", { name: "Views", exact: true });
  const entries = page.getByRole("menu").getByRole("menuitem");
  await page.goto(`/app/${botId}`);
  await views.click();
  await expect(entries.first()).toBeVisible();
  const names = await entries.allInnerTexts();
  for (const [index, name] of names.entries()) {
    seen.goTo(`view ${name.split("\n")[0]}`);
    await page.goto(`/app/${botId}`);
    await views.click();
    await entries.nth(index).click();
    await look(page, seen, page.locator("body"));
  }
}

async function openSettings(
  page: Page,
  seen: Watch,
  botId: string,
  testInfo: TestInfo,
  who: string,
) {
  seen.goTo("settings");
  await page.goto(`/app/${botId}`);
  await expect(page.getByTestId("composer-bar")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByTestId("user-settings");
  await expect(settings).toBeVisible();
  const entries = settings.locator('[data-testid^="settings-nav-"]');
  const sections = await entries.evaluateAll((all) =>
    all.map((entry) => entry.getAttribute("data-testid")!.replace("settings-nav-", "")),
  );
  expect(sections.length).toBeGreaterThan(10);
  for (const section of sections) {
    seen.goTo(`settings ${section}`);
    await settings.getByTestId(`settings-nav-${section}`).click();
    await expect(settings).toHaveAttribute("data-settings-section", section);
    await look(page, seen, settings);
    await captureScreenshot(page, testInfo, `every-page-${who}-${section}`);
  }
}

async function start(page: Page, who: string) {
  await signup(page, `walk-${who}-${Date.now()}@example.test`, "password12", `Walk ${who}`);
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const secondId = await createNamedBot(page, "Walk helper");
  const input = { name: "Walk group", botIds: [botId, secondId] };
  const group = await rpc<{ id: string }>(page, "groups/create", input);
  return { botId, groupId: group.id };
}

async function walk(page: Page, testInfo: TestInfo, who: string, part: Part) {
  const { botId, groupId } = await start(page, who);
  const seen = watch(page);
  await part(() => openPages(page, seen, botId, groupId));
  await part(() => openViews(page, seen, botId));
  await part(() => openSettings(page, seen, botId, testInfo, who));
  expect(seen.problems).toEqual([]);
}

test("every page opens without an error for the owner of the server", async ({
  page,
}, testInfo) => {
  test.setTimeout(480_000);
  // Other tests wait for the owner's seat, so it is given back after each part.
  await walk(page, testInfo, "owner", async (run) => {
    const release = await claimDeploymentOwner(page);
    try {
      await run();
      // The page must not ask for anything more once it is not the owner's.
      await page.goto("about:blank");
    } finally {
      await release();
    }
  });
});

test("every page opens without an error for another person", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await walk(page, testInfo, "member", (run) => run());
});

for (const locale of ["de", "ru"]) {
  test(`every page has room for its texts in ${locale}`, async ({ page }, testInfo) => {
    test.setTimeout(360_000);
    const { botId, groupId } = await start(page, locale);
    await page.evaluate((value) => localStorage.setItem("ardurbot.uiLocale", value), locale);
    const seen = watch(page);
    await openPages(page, seen, botId, groupId);
    await openSettings(page, seen, botId, testInfo, locale);
    expect(seen.problems).toEqual([]);
  });
}
