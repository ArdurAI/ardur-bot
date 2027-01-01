import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";
import { bots, installPerformanceFixture } from "./performance-fixture";

test("a failed search offers Retry instead of saying No results", async ({ page }, testInfo) => {
  await installPerformanceFixture(page);
  let online = false;
  const answer = { contentType: "application/json", body: JSON.stringify({ json: { hits: [] } }) };
  await page.route("**/rpc/search/query*", (route) =>
    online ? route.fulfill(answer) : route.abort("connectionreset"),
  );
  await page.goto(`/app/${bots[0]!.id}`);
  const field = page.getByTestId("sidebar-search").getByPlaceholder("Search");
  await field.fill("tea");
  await expect(page.getByText("Could not search")).toBeVisible();
  await expect(page.getByText("No results", { exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "search-failed");

  online = true;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("No results", { exact: true })).toBeVisible();
  await expect(page.getByText("Could not search")).toHaveCount(0);
  await expect(field).toBeFocused();
});
