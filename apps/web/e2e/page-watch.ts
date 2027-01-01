import type { Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";

const BROKEN_TEXT = /\b(undefined|NaN|Invalid Date)\b|\[object Object\]|\{\w+\}/;
const FAILED_TEXT = /^(Could not|Couldn['’]t|Something went wrong|Failed to)/;

/** Writes down everything that looks broken, so one run shows all of it. */
export function watch(page: Page) {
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

export type Watch = ReturnType<typeof watch>;

export async function inspect(seen: Watch, root: Locator, width: number) {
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
