import type { Page, TestInfo } from "@playwright/test";
import { expect } from "@playwright/test";
import { captureScreenshot, openUserSettings } from "../e2e/helpers";
import { settingsSections, watch } from "../e2e/page-watch";

/** What pages rightly say on a server without a desktop app and without a board program. */
const RIGHT: Record<string, string[]> = {
  images: [
    "Open the desktop app to use this board.",
    "Import could not finish. Check this computer is connected, then re-scan.",
  ],
  compose: ["Beads is not installed on this computer"],
  source: ["Beads is not installed on this computer"],
  production: ["Beads is not installed on this computer"],
};

/** Opens every settings page and returns what looks broken on this kind of installation. */
export async function walkSettings(page: Page, testInfo: TestInfo, install: string) {
  const right = RIGHT[install];
  if (!right) throw new Error(`Unknown installation: ${install}`);
  const seen = watch(page, (name) => testInfo.outputPath(`${name}.png`));
  const settings = await openUserSettings(page);
  for (const section of await settingsSections(settings)) {
    await seen.visit(`settings ${section}`, async () => {
      await settings.getByTestId(`settings-nav-${section}`).click();
      await expect(settings).toHaveAttribute("data-settings-section", section);
      await seen.settle(settings);
      await seen.inspect(settings, 1280);
      await captureScreenshot(page, testInfo, `server-settings-${section}`);
    });
  }
  console.log(JSON.stringify({ problems: seen.problems, doubts: seen.doubts }, null, 2));
  return seen.problems.filter((line) => !right.some((sentence) => line.includes(sentence)));
}
