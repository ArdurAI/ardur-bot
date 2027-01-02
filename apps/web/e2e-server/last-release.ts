import type { Page } from "@playwright/test";

/** 0.1.0-alpha.2 lists the providers first. A later release does not: leave this out then. */
export async function chooseInLastRelease(page: Page) {
  await page.getByRole("combobox", { name: "Provider" }).click();
  await page.getByRole("option", { name: "OpenAI-compatible" }).click();
}
