import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openUserSettings, rpc, signup } from "./helpers";

test("model-first search across providers", async ({ page }, testInfo) => {
  const stamp = Date.now();
  const userName = `Model picker ${stamp}`;
  await signup(page, `model-picker-${stamp}@example.test`, "password12", userName);
  await completeOnboarding(page);

  await openUserSettings(page, "models");
  await expect(page.getByRole("button", { name: "Close model settings" })).toBeVisible();

  const modelCombobox = page.getByRole("combobox", { name: "Model", exact: true });
  await modelCombobox.click();

  const modelSearch = page.getByRole("combobox", { name: "Search models" });
  const modelOptions = page.getByRole("listbox", { name: "Model options" });
  await expect(modelSearch).toBeVisible();
  await expect(modelSearch).toHaveAttribute("placeholder", "Search");
  await expect(modelOptions).toBeVisible();
  await captureScreenshot(page, testInfo, "model-picker-across-providers");

  await modelSearch.fill("claude");
  const optionTexts = await modelOptions.getByRole("option").allTextContents();
  expect(optionTexts.length).toBeGreaterThan(0);
  expect(optionTexts.every((text) => /claude/i.test(text))).toBe(true);
  await expect(page.getByText("No matching models")).toBeHidden();

  await captureScreenshot(page, testInfo, "model-picker-dropdown-filtered");

  const firstActive = await modelSearch.getAttribute("aria-activedescendant");
  expect(firstActive).toBeTruthy();
  await modelSearch.press("ArrowDown");
  await expect(modelSearch).toBeFocused();
  const afterDown = await modelSearch.getAttribute("aria-activedescendant");
  expect(afterDown).toBeTruthy();
  expect(afterDown).not.toBe(firstActive);

  await modelSearch.press("Home");
  await expect(modelSearch).toBeFocused();
  await expect(modelSearch).toHaveAttribute("aria-activedescendant", firstActive!);

  await modelSearch.press("End");
  await expect(modelSearch).toBeFocused();
  const afterEnd = await modelSearch.getAttribute("aria-activedescendant");
  expect(afterEnd).toBeTruthy();
  expect(afterEnd).not.toBe(firstActive);

  await modelSearch.press("ArrowUp");
  await expect(modelSearch).toBeFocused();
  const afterUp = await modelSearch.getAttribute("aria-activedescendant");
  expect(afterUp).toBeTruthy();
  expect(afterUp).not.toBe(afterEnd);

  const highlighted = page.locator(`[id="${afterUp}"]`);
  const selectedLabel = (
    (await highlighted.locator('[data-slot="model-label"]').textContent()) ?? ""
  ).trim();
  expect(selectedLabel.length).toBeGreaterThan(0);
  await modelSearch.press("Enter");
  await expect(modelSearch).toBeHidden();
  await expect(modelCombobox).toHaveText(selectedLabel);

  await modelCombobox.click();
  await expect(modelSearch).toBeVisible();
  await modelSearch.fill("no-model-matches-this");
  await expect(page.getByText("No matching models")).toBeVisible();
  await expect(modelOptions.getByRole("option")).toHaveCount(0);
});

test("connected models say which company they come from", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `same-name-${stamp}@example.test`, "password12", "Same name");
  await completeOnboarding(page);
  type Entry = { provider: string; id: string; label: string; catalogId?: string };
  const catalog = await rpc<Entry[]>(page, "models/list", {});
  const from = (provider: string) => catalog.filter((entry) => entry.provider === provider);
  // A gateway's model with a catalog id shares one row with the original.
  const gateway = from("vercel-ai-gateway").filter((entry) => !entry.catalogId);
  const direct = from("anthropic").find((entry) =>
    gateway.some((other) => other.label === entry.label),
  );
  if (!direct) throw new Error("No two companies offer a model of one name.");
  const routed = gateway.find((entry) => entry.label === direct.label)!;
  for (const [entry, label] of [
    [direct, "Straight"],
    [routed, "Gateway"],
  ] as const)
    await rpc(page, "models/connect", {
      provider: entry.provider,
      modelId: entry.id,
      apiKey: "fixture-key",
      label,
    });

  await openUserSettings(page, "models");
  await page.getByRole("combobox", { name: "Model", exact: true }).click();
  await page.getByRole("combobox", { name: "Search models" }).fill(direct.label);
  const rows = page.getByRole("listbox", { name: "Model options" }).getByRole("option");
  await expect(
    rows
      .filter({ has: page.getByText(direct.label, { exact: true }) })
      .filter({ hasText: "Straight · Ready" }),
  ).toHaveCount(1);
  // OpenRouter uses the gateway's ids, so their common row can carry OpenRouter's longer name.
  await expect(rows.filter({ hasText: "Gateway · Ready" }).first()).toBeVisible();
  await captureScreenshot(page, testInfo, "model-picker-same-name");
});
