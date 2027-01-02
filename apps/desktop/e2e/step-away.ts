import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { composer, runCommand } from "../../web/e2e/first-start";

type Walk = { folder: string; picture: (name: string) => string };

/** Adds a folder of this computer to a message. The bot reads a file in it. */
async function addFolder(running: ElectronApplication, page: Page, { folder, picture }: Walk) {
  const own = path.join(folder, "my tea notes");
  await mkdir(own);
  await writeFile(path.join(own, "list.txt"), "white tea\n");
  // The dialog is a window of the system, not a page.
  await running.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen] });
  }, own);
  await page.getByRole("button", { name: "Add files or photos", exact: true }).click();
  await page.getByRole("menuitem", { name: "Add folder", exact: true }).click();
  await expect(page.getByTestId("mention-chip")).toContainText("my tea notes");
  await runCommand(page, `cat '${own}/list.txt'`, "white tea");
  await page.screenshot({ path: picture("folder") });
}

const lastNotification = (running: ElectronApplication) =>
  running.evaluate(() => {
    const last = Reflect.get(globalThis, "lastNotification") as { title: string } | undefined;
    return last?.title ?? "";
  });

/** Leaves the app while the bot works, and comes back with a click on the notification. */
async function returnByNotification(running: ElectronApplication, page: Page, { picture }: Walk) {
  // CI has no service that shows notifications, so the app hears at once that it was shown.
  await running.evaluate(({ Notification }) => {
    Notification.isSupported = () => true;
    Notification.prototype.show = function show() {
      Object.assign(globalThis, { lastNotification: this });
      this.emit("show");
    };
  });
  const chat = new URL(page.url()).pathname;
  await composer(page).fill("run: sleep 15; printf 'brewed-%s' 7");
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveValue("");
  await page.goto(new URL("/app/board", page.url()).href);
  await expect(page.locator('[data-ardur-app-state="ready"]')).toBeVisible();
  const window = await running.browserWindow(page);
  await window.evaluate((own) => own.hide());
  // Under a test the page says that it has the focus, even when its window is hidden.
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });

  await expect.poll(() => lastNotification(running), { timeout: 60_000 }).toMatch(/ finished$/);
  await running.evaluate(() => Reflect.get(globalThis, "lastNotification").emit("click"));
  await expect.poll(() => window.evaluate((own) => own.isVisible())).toBe(true);
  await expect(page).toHaveURL(new RegExp(`${chat}$`));
  await expect(page.getByRole("main").getByText("brewed-7").last()).toBeVisible();
  await page.screenshot({ path: picture("notification") });
}

export async function stepAway(running: ElectronApplication, page: Page, walk: Walk) {
  await addFolder(running, page, walk);
  await returnByNotification(running, page, walk);
}
