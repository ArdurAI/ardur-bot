import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";
import { openWorkspaceView } from "./workspace-view";

/** Changes a part of an answer, as from a server that runs without computers. */
async function change(page: Page, path: string, part: (json: object) => object) {
  await page.route(`**/rpc/${path}`, async (route) => {
    try {
      const response = await route.fetch();
      const { json } = await response.json();
      await route.fulfill({ response, json: { json: part(json) } });
    } catch {
      // The page moved on before the answer came.
      await route.abort().catch(() => undefined);
    }
  });
}

test.beforeEach(async ({ page }) => {
  await change(page, "bootstrap", (json) => {
    const { me } = json as { me: object };
    return { ...json, me: { ...me, sandboxProvider: "none" } };
  });
  await signup(page, `computers-off-${Date.now()}@example.test`, "password12", "No Computers");
  await completeOnboarding(page);
});

test("a server without computers says so and links to the guide", async ({ page }, testInfo) => {
  // The page takes the computer of the open chat from these two answers.
  const none = { kind: "none", capabilities: { graphical: false, interactiveTerminal: false } };
  const without = (chat: object) => ({
    ...chat,
    computer: { ...(chat as { computer: object }).computer, ...none },
  });
  await change(page, "threads/get", without);
  await change(page, "bootstrap", (json) => {
    const { me, thread } = json as { me: object; thread: object | null };
    return {
      ...json,
      me: { ...me, sandboxProvider: "none" },
      thread: thread && without(thread),
    };
  });
  await page.reload();
  await openWorkspaceView(page, "Computer screen");
  const preview = page.getByTestId("computer-preview");
  await expect(preview).toContainText("Computers are switched off on this server.");
  // Nothing lies over the link, and there is no screen to open.
  await preview.getByRole("link", { name: "How to switch them on" }).click({ trial: true });
  await expect(page.getByTestId("computer-preview-open")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "computers-off");
});

test("a bot that kept its computer still shows its screen there", async ({ page }) => {
  const url = "https://screen.example/vnc.html";
  await page.route("https://screen.example/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Desktop connected</p>" }),
  );
  await page.route("**/rpc/computer/screenUrl", (route) =>
    route.fulfill({ json: { json: { url } } }),
  );
  await rpc(page, "computer/boot", { botId: activeBotId(page) });
  await openWorkspaceView(page, "Screen");
  const preview = page.getByTestId("computer-preview");
  await expect(preview.locator("iframe")).toHaveAttribute("src", url);
  await expect(page.getByTestId("computer-preview-open")).toHaveCount(1);
  await expect(page.getByTestId("computers-unavailable-hint")).toHaveCount(0);
});
