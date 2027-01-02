import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";
import { bots, installPerformanceFixture } from "./performance-fixture";

test("a part that fails does not leave an empty page", async ({ page }, testInfo) => {
  await installPerformanceFixture(page);
  // An answer that no server gives, so the list of results fails.
  let broken = true;
  await page.route("**/rpc/search/query", (route) =>
    route.fulfill({ json: { json: broken ? {} : { hits: [] } } }),
  );
  const chat = `/app/${bots[0]!.id}`;
  await page.goto(chat);
  const search = page.getByTestId("sidebar-search").getByPlaceholder("Search");
  const crashed = page.getByRole("alert").filter({ hasText: "Something went wrong" });
  const crash = async () => {
    await search.fill("tea");
    await expect(crashed).toBeVisible();
  };

  await crash();
  await captureScreenshot(page, testInfo, "crash-screen");
  await crashed.getByRole("button", { name: "Back to home", exact: true }).click();
  await expect(crashed).toBeHidden();
  await expect(page).not.toHaveURL(new RegExp(chat));

  await page.goto(chat);
  await crash();
  broken = false;
  await crashed.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(crashed).toBeHidden();
  await expect(page).toHaveURL(new RegExp(chat));
  await search.fill("tea");
  await expect(page.getByText("No results", { exact: true })).toBeVisible();
});
