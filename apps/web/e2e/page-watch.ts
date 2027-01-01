import type { Locator, Page, Request } from "@playwright/test";

/** The last two are sentences with a missing value, such as "Review model: ." */
const BROKEN = /\b(undefined|NaN|Invalid Date)\b|\[object Object\]|: \.(?:\s|$)|· +·/;
const FAILED = /^(Could not|Couldn['’]t|Can['’]t|Something went wrong|Failed to)/;
/** Right on some servers, for example without a computer engine. Listed, but no failure. */
const DOUBTFUL = /(is unavailable|not reachable|failed)\.?$/i;
const BUSY = /^(Loading|Checking|Reading|Finding)\b.*…$/;
const QUIET_MS = 500;
const PATIENCE_MS = 10_000;

/** Writes down everything that looks broken while pages are opened, so one run shows all of it. */
export function watch(page: Page, picture: (name: string) => string) {
  const problems: string[] = [];
  const doubts: string[] = [];
  const open = new Set<Request>();
  const askedFrom = new WeakMap<Request, string>();
  let place = "start";
  const add = (list: string[], text: string, where = place) => {
    const line = `${where}: ${text}`;
    if (!list.includes(line)) list.push(line);
  };
  const note = (text: string, where?: string) => add(problems, text, where);

  // A click on something that is not there must not use up the time of the whole test.
  page.setDefaultTimeout(PATIENCE_MS);
  page.on("request", (request) => {
    // A late answer belongs to the page that asked.
    askedFrom.set(request, place);
    // The live connection of a chat never ends.
    if (!request.url().includes("threads/subscribe")) open.add(request);
  });
  page.on("requestfinished", (request) => open.delete(request));
  page.on("requestfailed", (request) => {
    const reason = request.failure()?.errorText ?? "";
    const path = new URL(request.url()).pathname;
    if (!reason.includes("ERR_ABORTED")) note(`${reason} for ${path}`, askedFrom.get(request));
    open.delete(request);
  });
  page.on("response", (response) => {
    if (response.status() < 400) return;
    const path = new URL(response.url()).pathname;
    note(`${response.status()} from ${path}`, askedFrom.get(response.request()));
  });
  page.on("pageerror", (error) => note(`page error ${error.message}`));
  page.on("console", (message) => {
    const text = message.text();
    if (message.type() !== "error" || text.startsWith("Failed to load resource")) return;
    note(`console error ${text.slice(0, 300)}`);
  });

  /** Waits for a moment in which nothing is loading. Not getting there is a finding too. */
  async function settle(root: Locator) {
    const end = Date.now() + PATIENCE_MS;
    let quietSince = Date.now();
    for (;;) {
      const lines = (await root.innerText()).split("\n").map((line) => line.trim());
      const busy = lines.find((line) => BUSY.test(line));
      if (open.size || busy) quietSince = Date.now();
      if (Date.now() - quietSince >= QUIET_MS) return;
      if (Date.now() > end) {
        const waiting = [...open].map((request) => new URL(request.url()).pathname);
        note(`still loading after 10 seconds: ${[busy, ...waiting].filter(Boolean).join(", ")}`);
        return;
      }
      await page.waitForTimeout(100);
    }
  }

  async function inspect(root: Locator, width: number) {
    const found = await root.evaluate(async (node) => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      await frame();
      await frame();
      const sideways: string[] = [];
      const labels: string[] = [];
      for (const element of [node, ...node.querySelectorAll("*")] as HTMLElement[]) {
        for (const name of ["aria-label", "placeholder", "title", "alt"])
          labels.push(element.getAttribute(name) ?? "");
        if (element instanceof HTMLInputElement) labels.push(element.value);
        const style = getComputedStyle(element);
        // An area without a scroll bar is made for swiping.
        const scrolls = /auto|scroll/.test(style.overflowX) && style.scrollbarWidth !== "none";
        const meant = element.closest('pre, table, code, textarea, [role="tablist"]');
        if (!scrolls || meant || element.querySelector(":scope > table")) continue;
        const by = element.scrollWidth - element.clientWidth;
        if (by > 1) sideways.push(`${element.tagName}.${element.className} by ${by} px`);
      }
      const whole = document.documentElement;
      if (whole.scrollWidth > whole.clientWidth) sideways.push("the whole page");
      return { sideways, labels, lines: (node as HTMLElement).innerText.split("\n") };
    });
    for (const part of found.sideways) note(`scrolls sideways at ${width} px: ${part}`);
    for (const text of [...found.lines, ...found.labels].map((line) => line.trim())) {
      if (BROKEN.test(text) || FAILED.test(text)) note(`says "${text}"`);
      else if (DOUBTFUL.test(text)) add(doubts, `says "${text}"`);
    }
    for (const alert of await root.getByRole("alert").filter({ visible: true }).allInnerTexts())
      if (alert.trim()) note(`alert "${alert.trim()}"`);
  }

  return {
    problems,
    doubts,
    note,
    settle,
    inspect,
    /** Opens one page. When that breaks, the walk goes on with the next one. */
    async visit(name: string, run: () => Promise<void>) {
      place = name;
      open.clear();
      const before = problems.length;
      await run().catch((error: unknown) => {
        const text = error instanceof Error ? error.message : String(error);
        note(`could not be opened: ${text.split("\n").slice(0, 3).join(" ")}`);
      });
      if (problems.length === before) return;
      const path = picture(`finding-${name.replace(/[^a-z0-9]+/gi, "-")}`);
      await page.screenshot({ path }).catch(() => undefined);
    },
  };
}

export type Watch = ReturnType<typeof watch>;

/** The settings pages the app offers here, by their ids. */
export async function settingsSections(settings: Locator) {
  const entries = settings.locator('[data-testid^="settings-nav-"]');
  await entries.first().waitFor();
  return entries.evaluateAll((all) =>
    all.map((entry) => entry.getAttribute("data-testid")!.replace("settings-nav-", "")),
  );
}
