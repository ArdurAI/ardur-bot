import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openUserSettings, signup } from "./helpers";

test("a person adds an API by its address in Settings", async ({ page }, testInfo) => {
  await signup(page, `own-apis-${Date.now()}@example.test`, "password12", "Own APIs");
  await completeOnboarding(page);
  // The server reads the address itself, so its answers stand in for a public API.
  const rows: object[] = [];
  await page.route("**/rpc/capabilities/list", (route) => route.fulfill({ json: { json: rows } }));
  await page.route("**/rpc/capabilities/install", (route) => {
    const { name, kind } = route.request().postDataJSON().json;
    const row = {
      id: "api-1",
      kind,
      name,
      source: "https://shop.example.test/api/v3",
      version: "1.0.0",
      digest: null,
      secretConfigured: false,
      config: { operations: [{}, {}, {}] },
      createdAt: new Date().toISOString(),
    };
    rows.push(row);
    return route.fulfill({ json: { json: row } });
  });
  const settings = await openUserSettings(page, "integrations");
  const apis = settings.getByTestId("own-apis");
  await apis.getByRole("button", { name: "Add OpenAPI" }).click();
  await expect(apis.getByLabel("Server URL")).toBeFocused();
  await apis.getByLabel("Server URL").fill("https://shop.example.test/openapi.json");
  await apis.getByLabel("Display name").fill("Pet shop");
  await captureScreenshot(page, testInfo, "integrations-add-api");
  await apis.getByRole("button", { name: "Verify and add" }).click();
  await expect(apis.getByText("https://shop.example.test/api/v3 · Tools: 3")).toBeVisible();
  await expect(apis.getByRole("button", { name: "Delete Pet shop" })).toBeEnabled();
  await captureScreenshot(page, testInfo, "integrations-own-apis");
});
