import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  claimDeploymentOwner,
  completeOnboarding,
  createNamedBot,
  openUserSettings,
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

async function walk(page: Page, seen: Watch, testInfo: TestInfo, who: string) {
  const botId = activeBotId(page);
  const body = page.locator("body");
  const secondId = await createNamedBot(page, "Walk helper");
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Walk group",
    botIds: [botId, secondId],
  });
  const addresses = ["/app", "/app?view=dashboard", "/app/board", "/app/ide", "/app/team"];
  addresses.push("/app/bots", `/app/${botId}`, `/app/g/${group.id}`);
  for (const address of addresses) {
    seen.goTo(address.replace(botId, "bot").replace(group.id, "group"));
    await page.goto(address);
    await look(page, seen, body);
  }

  await page.goto(`/app/${botId}`);
  seen.goTo("bot settings");
  await page.getByTestId("bot-settings-trigger").click();
  await expect(page.getByTestId("bot-settings")).toBeVisible();
  await look(page, seen, body);
  await page.getByRole("button", { name: "Close panel" }).click();

  const views = page.getByRole("button", { name: "Views", exact: true });
  await views.click();
  const names = await page.getByRole("menu").getByRole("menuitem").allInnerTexts();
  expect(names.length).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  for (const [index, name] of names.entries()) {
    seen.goTo(`view ${name.split("\n")[0]}`);
    await page.goto(`/app/${botId}`);
    await views.click();
    await page.getByRole("menu").getByRole("menuitem").nth(index).click();
    await look(page, seen, body);
  }

  await page.goto(`/app/${botId}`);
  seen.goTo("settings");
  const settings = await openUserSettings(page);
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

test("every page opens without an error for the owner of the server", async ({
  page,
}, testInfo) => {
  test.setTimeout(480_000);
  await signup(page, `walk-owner-${Date.now()}@example.test`, "password12", "Walk Owner");
  await completeOnboarding(page);
  const release = await claimDeploymentOwner(page);
  const seen = watch(page);
  try {
    await page.reload();
    await walk(page, seen, testInfo, "owner");
  } finally {
    await release();
  }
  expect(seen.problems).toEqual([]);
});

test("every page opens without an error for another person", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await signup(page, `walk-member-${Date.now()}@example.test`, "password12", "Walk Member");
  await completeOnboarding(page);
  const seen = watch(page);
  await walk(page, seen, testInfo, "member");
  expect(seen.problems).toEqual([]);
});
