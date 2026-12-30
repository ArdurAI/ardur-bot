import type { ThreadSnapshot } from "@ardurbot/contracts";
import { modelPinOptionKey } from "@ardurbot/core";
import { expect, type Page, test } from "@playwright/test";
import { listPiCatalog } from "../../../packages/adapters/src/pi-models";
import {
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openNewGroup,
  rpc,
  signup,
} from "./helpers";

async function createBot(page: Page, name: string) {
  return createNamedBot(page, name);
}

test("goal budget details separate measured usage and outstanding reservations", async ({
  page,
}, testInfo) => {
  await signup(page, `goal-budget-${Date.now()}@example.test`, "password12", "Goal fixture");
  await completeOnboarding(page);
  await page.waitForURL(/\/app\/(?!bots$)[^/]+$/);
  const first = await createBot(page, "Budget coordinator");
  const second = await createBot(page, "Budget worker");
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Budget room",
    botIds: [first, second],
  });
  await page.route("**/rpc/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: { json: { ...body.json, me: { ...body.json.me, isDeploymentOwner: true } } },
    });
  });
  await page.route("**/rpc/goals/get", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          id: "goal-budget",
          groupId: group.id,
          status: "stopped",
          tokenLimit: 100,
          usedTokens: 10,
          reservedTokens: 20,
          availableTokens: 70,
          usageComplete: false,
          untilAt: "2030-01-01T00:00:00Z",
        },
      }),
    }),
  );
  const goalResponse = page.waitForResponse("**/rpc/goals/get");
  await page.goto(`/app/g/${group.id}`);
  expect((await goalResponse).ok()).toBe(true);
  const details = page
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: "Goal:" }) });
  await expect(details.locator("summary")).toBeVisible();
  await expect(details.locator("dt", { hasText: "Reserved" })).not.toBeVisible();
  await details.locator("summary").click();
  await expect(details).toContainText("Used");
  await expect(details).toContainText("Reserved");
  await expect(details).toContainText("Available");
  await expect(details.locator("dd")).toHaveText(["10", "20", "70"]);
  await expect(details).toContainText("Usage incomplete");
  await captureScreenshot(page, testInfo, "group-goal-budget");
});

test("a group member choice appears in the room and on its captured run", async ({
  page,
}, testInfo) => {
  await signup(page, `group-choice-${Date.now()}@example.test`, "password12", "Group choice");
  await completeOnboarding(page);
  await page.waitForURL(/\/app\/(?!bots$)[^/]+$/);
  const catalogChoice = listPiCatalog().find(
    (entry) => entry.provider === "openai" && !entry.placeholder,
  );
  expect(catalogChoice).toBeDefined();
  const credential = await rpc<{ id: string }>(page, "models/connect", {
    provider: catalogChoice!.provider,
    apiKey: "fixture-key",
  });
  await page.reload();
  const first = await createBot(page, "Room first");
  await createBot(page, "Room second");
  await openNewGroup(page);
  const panel = page.getByTestId("side-panel");
  await panel.locator("label:has-text('Name') input").fill("Choice room");
  await panel.getByRole("button", { name: "Room first" }).click();
  await panel.getByRole("button", { name: "Room second" }).click();
  await panel.getByRole("button", { name: "Create group", exact: true }).click();
  await page.waitForURL(/\/app\/g\/[^/]+$/);
  const groupId = page.url().split("/").at(-1)!;
  await page.getByRole("button", { name: "Views", exact: true }).click();
  const groupSettingsButton = page.getByRole("menuitemcheckbox", {
    name: "Group settings",
    exact: true,
  });
  await groupSettingsButton.click();
  await expect(panel).toHaveAttribute("data-panel", "group-settings");
  await page.getByRole("button", { name: "Views", exact: true }).click();
  await expect(groupSettingsButton).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  const control = panel.getByTestId(`group-model-${first}`);
  const select = control.locator("select").first();
  await expect
    .poll(async () => select.locator("option[value]:not([value=''])").count())
    .toBeGreaterThan(0);
  await select.selectOption(
    modelPinOptionKey(catalogChoice!.provider, catalogChoice!.id, credential.id),
  );
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes("/rpc/groups/setMemberModelPin") &&
      response.request().method() === "POST",
  );
  await control.getByRole("button", { name: "Save model" }).click();
  expect((await saved).ok()).toBe(true);
  const group = await rpc<{
    members: Array<{ botId: string; runtimePin: { modelId: string } | null }>;
  }>(page, "groups/get", { groupId });
  const modelId = group.members.find((member) => member.botId === first)?.runtimePin?.modelId;
  expect(modelId).toBe(catalogChoice!.id);
  await expect(
    page.getByTestId(`group-participant-${first}`).getByLabel(`Using ${modelId}`),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "group-model-settings");
  await page.getByRole("combobox", { name: "Message Choice room" }).fill("@Room first say ready");
  await page.getByRole("button", { name: /Send/ }).last().click();
  await expect
    .poll(async () => {
      const snapshot = await rpc<{
        contextRun?: { botId: string; runtimePin?: { modelId: string } } | null;
      }>(page, "threads/get", { groupId });
      return snapshot.contextRun?.botId === first ? snapshot.contextRun.runtimePin?.modelId : null;
    })
    .toBe(modelId);
  await expect(
    page.getByTestId(`group-participant-${first}`).getByLabel(`Using ${modelId}`),
  ).toBeVisible();
});

test("create group from + and see two bots in one transcript", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `group-${stamp}@example.test`, "password12", "Group E2E");
  await completeOnboarding(page);
  await page.waitForURL(/\/app\/(?!bots$)[^/]+$/);

  const researcherId = await createBot(page, "Researcher");
  const writerId = await createBot(page, "Research Writer");

  await openNewGroup(page);
  await page.locator("label:has-text('Name') input").fill("Draft team");
  const panel = page.getByTestId("side-panel");
  await panel.getByRole("button", { name: "Researcher" }).click();
  await panel.getByRole("button", { name: "Research Writer" }).click();
  await captureScreenshot(page, testInfo, "group-creation");
  await page.route("**/rpc/groups/create", async (route) => route.abort("failed"));
  await page.getByRole("button", { name: "Create group", exact: true }).click();
  await expect(panel.getByRole("alert")).toHaveText("Could not create group");
  await expect(page.getByRole("button", { name: "Create group", exact: true })).toBeEnabled();
  await page.unroute("**/rpc/groups/create");
  await page.getByRole("button", { name: "Create group", exact: true }).click();
  await page.waitForURL(/\/app\/g\/[^/]+$/);
  const groupUrl = page.url();
  const draftGroupId = new URL(groupUrl).pathname.split("/").at(-1)!;
  const reviewGroup = await rpc<{ id: string }>(page, "groups/create", {
    name: "Review team",
    botIds: [researcherId, writerId],
  });
  await rpc(page, "voice/connect", {
    provider: "scripted",
    apiKey: "fake-group-voice-key",
  });
  await page.reload();
  await expect(page).toHaveURL(groupUrl);
  await expect(page.getByRole("combobox", { name: "Message Draft team" })).toBeVisible();

  const groups = await rpc<
    Array<{
      id: string;
      members: Array<{ botId: string; name: string; color: string; status?: string }>;
    }>
  >(page, "groups/list", {});
  const groupSnapshot = await rpc<{
    members?: Array<{ botId: string; name: string; color: string; status?: string }>;
  }>(page, "threads/get", { groupId: draftGroupId });
  await page.route("**/rpc/groups/list", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: groups.map((group) => ({
          ...group,
          members: group.members.map((member, index) => ({
            ...member,
            status: index === 0 ? "running" : "idle",
          })),
        })),
      }),
    });
  });
  await page.route("**/rpc/threads/get", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          ...groupSnapshot,
          members: groupSnapshot.members?.map((member, index) => ({
            ...member,
            status: index === 0 ? "running" : "idle",
          })),
        },
      }),
    });
  });
  await page.reload();
  // Anchor ^ so Now/Recent activity rows ("Bot · Draft team, …") do not match.
  const groupAvatar = page
    .locator("aside")
    .first()
    .getByRole("button", { name: /^Draft team/ })
    .locator(".ardur-group-avatar");
  await expect(groupAvatar).toBeVisible();
  await expect(groupAvatar.locator(".ardur-bot-avatar")).toHaveCount(2);
  const workingAvatar = groupAvatar.locator(
    ".ardur-bot-avatar[data-status='running'], .ardur-organic-avatar[data-status='running']",
  );
  await expect(workingAvatar).toHaveCount(1);
  await captureScreenshot(page, testInfo, "group-avatar-active");
  await page.unroute("**/rpc/groups/list");
  await page.unroute("**/rpc/threads/get");
  await page.reload();

  await page.getByTestId("bot-settings-trigger").click();
  const desktopSettings = page.getByTestId("side-panel");
  const groupName = desktopSettings.locator("label:has-text('Name') input");
  await groupName.fill("Unsaved Draft team name");
  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: /^Review team/ }).click();
  await expect(groupName).toHaveValue("Review team");
  await sidebar.getByRole("button", { name: /^Draft team/ }).click();
  await expect(groupName).toHaveValue("Draft team");
  await page.route("**/rpc/groups/update", async (route) => route.abort("failed"));
  await desktopSettings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(desktopSettings.getByRole("alert")).toHaveText("Could not save group");
  await expect(desktopSettings.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await page.unroute("**/rpc/groups/update");
  await desktopSettings.getByRole("button", { name: "Save", exact: true }).click();

  await page
    .getByRole("combobox", { name: "Message Draft team" })
    .fill("@Researcher unfinished draft");
  await sidebar.getByRole("button", { name: /^Review team/ }).click();
  await expect(page.getByRole("combobox", { name: "Message Review team" })).toHaveValue("");
  await sidebar.getByRole("button", { name: /^Draft team/ }).click();
  await expect(page.getByRole("combobox", { name: "Message Draft team" })).toHaveValue(
    "@Researcher unfinished draft",
  );

  const composer = page.getByRole("combobox", { name: "Message Draft team" });
  await composer.fill("@Res");
  await captureScreenshot(page, testInfo, "group-mention-picker");
  await page.getByRole("option", { name: "@Research Writer", exact: true }).click();
  await expect(
    page.getByTestId("mention-chip").filter({ hasText: "Research Writer" }),
  ).toBeVisible();
  await composer.fill("turn the sources into a draft. @Res");
  await page.getByRole("option", { name: "@Researcher", exact: true }).click();
  await expect(page.getByTestId("mention-chip").filter({ hasText: "Researcher" })).toBeVisible();
  await composer.fill(`${await composer.inputValue()}gather sources.`);
  await composer.press("Enter");

  await expect(page.getByTestId("transcript")).toContainText(/handled|on it|gather/i, {
    timeout: 60_000,
  });
  const transcript = page.getByTestId("transcript");
  await expect(transcript.getByText("Researcher", { exact: true }).first()).toBeVisible();
  await expect(transcript.getByText("Research Writer", { exact: true }).first()).toBeVisible();
  const researcherSpeak = transcript
    .locator("div")
    .filter({ has: page.getByText("Researcher", { exact: true }) })
    .filter({ has: page.getByRole("button", { name: "Speak this reply" }) })
    .first()
    .getByRole("button", { name: "Speak this reply" });
  const [speechRequest] = await Promise.all([
    page.waitForRequest(
      (request) => request.url().includes("/api/voice/speak") && request.method() === "POST",
    ),
    researcherSpeak.click(),
  ]);
  expect(speechRequest.postDataJSON()).toMatchObject({ botId: researcherId });
  await captureScreenshot(page, testInfo, "group-transcript");

  await composer.fill("@Res");
  await page.getByRole("option", { name: "@Research Writer", exact: true }).click();
  await expect(
    page.getByTestId("mention-chip").filter({ hasText: "Research Writer" }),
  ).toBeVisible();
  await composer.fill("ask me which city to use");
  await composer.press("Enter");
  // threads/get can observe waiting_input before the shell realtime feed paints the ask card.
  await expect
    .poll(
      async () => {
        const snapshot = await rpc<{ run?: { status: string } | null }>(page, "threads/get", {
          groupId: draftGroupId,
        });
        return snapshot.run?.status ?? null;
      },
      { timeout: 60_000 },
    )
    .toBe("waiting_input");
  const cityAsk = page.locator("p").filter({ hasText: /^Which city should I use\?$/ });
  if ((await cityAsk.count()) === 0) {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("combobox", { name: "Message Draft team" })).toBeVisible({
      timeout: 15_000,
    });
  }
  await expect(cityAsk).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Edit first" }).click();
  await page.getByRole("textbox", { name: "Answer" }).fill("Paris");
  await page.getByRole("button", { name: "Send answer" }).click();
  await expect(page.getByText("Answered: Paris", { exact: true })).toBeVisible({ timeout: 30_000 });

  const firstMessage = transcript.locator("[data-message-id]").first();
  await firstMessage.hover();
  const replyButton = firstMessage.getByRole("button", { name: "Reply" });
  await expect(replyButton).toBeVisible();
  await replyButton.click();
  const replyChip = page.getByTestId("reply-chip");
  await expect(replyChip).toContainText(/Replying to/);
  // The reply belongs to this chat and waits there.
  await sidebar.getByRole("button", { name: /^Review team/ }).click();
  await expect(page.getByRole("combobox", { name: "Message Review team" })).toBeVisible();
  await expect(replyChip).toHaveCount(0);
  await sidebar.getByRole("button", { name: /^Draft team/ }).click();
  await expect(replyChip).toContainText(/Replying to/);
  await page.getByRole("button", { name: "Cancel reply" }).click();
  await expect(replyChip).toHaveCount(0);

  let releaseReviewSnapshot!: () => void;
  let sawReviewSnapshot!: () => void;
  const reviewSnapshotReleased = new Promise<void>((resolve) => {
    releaseReviewSnapshot = resolve;
  });
  const reviewSnapshotIntercepted = new Promise<void>((resolve) => {
    sawReviewSnapshot = resolve;
  });
  await page.route("**/rpc/threads/get", async (route) => {
    if (route.request().postData()?.includes(reviewGroup.id) !== true) {
      await route.continue();
      return;
    }
    sawReviewSnapshot();
    await reviewSnapshotReleased;
    await route.continue();
  });
  await sidebar.getByRole("button", { name: /^Review team/ }).click();
  await reviewSnapshotIntercepted;
  await expect(page).toHaveURL(new RegExp(`/app/g/${reviewGroup.id}$`));
  await expect(page.getByTestId("transcript")).not.toContainText("Answered: Paris");
  releaseReviewSnapshot();
  await expect(page.getByRole("combobox", { name: "Message Review team" })).toBeVisible();
  await page.unroute("**/rpc/threads/get");
  await sidebar.getByRole("button", { name: /^Draft team/ }).click();
  await expect(page.getByText("Answered: Paris", { exact: true })).toBeVisible();

  await page.getByTestId("bot-settings-trigger").click();
  await expect(desktopSettings).toHaveAttribute("data-panel", "group-settings");
  await page.locator(`[data-roster-bot-id="${researcherId}"]`).click();
  await expect(desktopSettings).toHaveAttribute("data-panel", "settings");
  await expect(desktopSettings.locator("label:has-text('Name') input")).toHaveValue("Researcher");
  await sidebar.getByRole("button", { name: /^Draft team/ }).click();
  await expect(page.getByText("Answered: Paris", { exact: true })).toBeVisible();
  await expect(desktopSettings).toHaveAttribute("data-panel", "group-settings");
  await expect(groupName).toHaveValue("Draft team");
  await captureScreenshot(page, testInfo, "group-reopened-settings");
  await desktopSettings.getByRole("button", { name: "Close panel", exact: true }).click();

  await composer.fill(
    "@Researcher write path notes/group-preview.md and attach it to the thread says # Group artifact",
  );
  await composer.press("Enter");
  const groupMarkdown = page.getByRole("button", { name: "Preview group-preview.md" });
  await expect(groupMarkdown).toBeVisible({ timeout: 30_000 });
  await groupMarkdown.click();
  const markdownDialog = page.getByRole("dialog", { name: "group-preview.md" });
  await expect(markdownDialog.getByRole("heading", { name: "Group artifact" })).toBeVisible();
  await markdownDialog.getByRole("button", { name: "Close preview" }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
  expect((await transcript.boundingBox())?.width).toBeGreaterThan(350);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByRole("button", { name: "Close navigation" })).toBeVisible();
  await page.getByRole("button", { name: "Close navigation" }).click();
  await page.getByTestId("bot-settings-trigger").click();
  const settings = page.getByTestId("side-panel");
  await expect(settings).toHaveAttribute("data-panel", "group-settings");
  expect((await settings.boundingBox())?.width).toBeLessThanOrEqual(390);
  // The message box of the chat behind must not cover the settings.
  await expect
    .poll(() =>
      settings.evaluate((panel) =>
        panel.contains(document.elementFromPoint(200, innerHeight - 40)),
      ),
    )
    .toBe(true);
  await captureScreenshot(page, testInfo, "group-settings-mobile");

  await rpc(page, "groups/remove", { groupId: reviewGroup.id });
  await page.goto(`/app/g/${reviewGroup.id}`);
  await page.waitForURL(/\/app\/(?!g\/)[^/]+$/);
  await expect(page.getByRole("combobox", { name: /Message/ })).toBeVisible();
});

test("room drafts show actual recipients without transmitting unsent text", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `recipient-preview-${Date.now()}@example.test`,
    "password12",
    "Preview fixture",
  );
  await completeOnboarding(page);
  const first = await createBot(page, "Preview Alpha");
  const second = await createBot(page, "Preview Beta");
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Preview room",
    botIds: [first, second],
  });
  const snapshot = page.waitForResponse(
    (response) =>
      response.url().includes("/rpc/threads/get") &&
      response.request().postData()?.includes(group.id) === true,
  );
  await page.goto(`/app/g/${group.id}`);
  expect((await snapshot).ok()).toBe(true);
  const input = page.locator("textarea");
  const recipients = page.getByTestId("composer-recipients");
  await expect(recipients).toHaveCount(0);
  let sends = 0;
  page.on("request", (request) => {
    if (request.url().includes("/rpc/threads/send")) sends++;
  });
  await input.fill("Each member, reply with your model.");
  await expect(recipients).toHaveText("To Preview Alpha");
  expect(sends).toBe(0);
  await captureScreenshot(page, testInfo, "group-recipient-preview");
  for (const [text, expected] of [
    ["@Preview Beta reply", "To Preview Beta"],
    ["@Preview Alpha @Preview Beta reply", "To Preview Alpha, Preview Beta"],
    ["@everyone reply", "To Preview Alpha, Preview Beta"],
  ]) {
    await input.fill(text!);
    await expect(recipients).toHaveText(expected!);
  }
  expect(sends).toBe(0);
  await input.fill("Each member, reply with your model.");
  const sent = page.waitForResponse("**/rpc/threads/send");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const response = await sent;
  expect(response.ok()).toBe(true);
  const receipt = (await response.json()).json as { runIds: string[] };
  expect(receipt.runIds).toHaveLength(1);
  const thread = await rpc<ThreadSnapshot>(page, "threads/get", { groupId: group.id });
  expect(thread.contextRun).toMatchObject({ id: receipt.runIds[0], botId: first });
});
