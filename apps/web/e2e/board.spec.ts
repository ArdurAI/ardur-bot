import { expect, test } from "@playwright/test";
import { asServerOwner, captureScreenshot, completeOnboarding, signup } from "./helpers";

test("Board route shows dependencies across five columns", async ({ page }, testInfo) => {
  await asServerOwner(page);
  await signup(page, `board-${Date.now()}@example.test`, "password12", "Board owner");
  await completeOnboarding(page);
  const items = ["open", "in_progress", "blocked", "deferred", "closed"].map((status, index) => ({
    id: `board-${index}`,
    title: ["Prepare schema", "Review contract", "Build view", "Explore export", "Write tests"][
      index
    ],
    type: "task",
    status,
    priority: 2,
    assignee: null,
    description: "",
    acceptanceCriteria: "",
    labels: [],
    parent: null,
    dependencies: [],
    dueAt: null,
    deferUntil: null,
    estimateMinutes: null,
    externalRef: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    closedAt: status === "closed" ? new Date().toISOString() : null,
    commentCount: 0,
    comments: [],
    history: [],
    closeWhenDone: false,
  }));
  await page.route("**/rpc/board/workspaces", (route) =>
    route.fulfill({
      json: {
        json: {
          workspaces: [
            {
              id: "board",
              kind: "space",
              name: "Board",
              path: "/fixture/board",
              prefix: "board",
              enabled: true,
              initialized: true,
            },
          ],
          problem: null,
        },
      },
    }),
  );
  await page.route("**/rpc/board/view", (route) => {
    const { itemId } = route.request().postDataJSON().json ?? {};
    return route.fulfill({
      json: {
        json: {
          workspaces: [{ id: "board", name: "Board", enabled: true, initialized: true }],
          workspaceId: "board",
          snapshot: {
            items,
            readyIds: items.filter((item) => item.status === "open").map((item) => item.id),
            blockedIds: ["board-2"],
          },
          selected: items.find((item) => item.id === itemId) ?? null,
          followingIds: [],
          bots: [],
          problem: null,
        },
      },
    });
  });
  const setFirst = (status: string, closedAt: string | null) => {
    items[0] = { ...items[0]!, status, closedAt };
  };
  await page.route("**/rpc/board/close", async (route) => {
    setFirst("closed", new Date().toISOString());
    await route.fulfill({ json: { json: {} } });
  });
  await page.route("**/rpc/board/update", async (route) => {
    setFirst(route.request().postDataJSON().json.patch.status, null);
    await route.fulfill({ json: { json: items[0] } });
  });
  await page.goto("/app/board");
  await expect(page).toHaveURL(/\/app\/board$/);
  await expect(page.locator("[data-board-column]")).toHaveCount(5);
  await expect(page.locator('[data-board-column="ready"]')).toContainText("Prepare schema");
  await expect(page.locator('[data-board-column="blocked"]')).toContainText("Build view");
  await captureScreenshot(page, testInfo, "beads-board");

  await page.getByText("Prepare schema").click();
  const item = page.getByRole("dialog");
  await expect(item.getByRole("button", { name: "Mark done", exact: true })).toBeEnabled();
  // Only the button that leaves the item is called "Close".
  await expect(item.getByRole("button", { name: "Close", exact: true })).toHaveCount(1);
  await item.getByRole("button", { name: "Mark done", exact: true }).click();
  await expect(page.locator('[data-board-column="done"]')).toContainText("Prepare schema");
  await expect(item.getByRole("button", { name: "Undo", exact: true })).toBeEnabled();
  await captureScreenshot(page, testInfo, "beads-board-item");
  // The click fails when the open item covers the button.
  await item.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.locator('[data-board-column="ready"]')).toContainText("Prepare schema");
  await expect(item.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
});

test("Board says which Beads it needs", async ({ page }, testInfo) => {
  await asServerOwner(page);
  await signup(page, `beads-${Date.now()}@example.test`, "password12", "Board owner");
  await completeOnboarding(page);
  let problem = { code: "not_installed", message: "Beads is not installed on this computer" };
  await page.route("**/rpc/board/view", (route) =>
    route.fulfill({
      json: {
        json: {
          workspaces: [],
          workspaceId: null,
          snapshot: { items: [], readyIds: [], blockedIds: [] },
          selected: null,
          followingIds: [],
          bots: [],
          problem,
        },
      },
    }),
  );
  await page.goto("/app/board");
  const command = page.getByText("npm install -g @beads/bd@1.2.2", { exact: true });
  await expect(command).toBeVisible();
  await captureScreenshot(page, testInfo, "board-without-beads");
  problem = {
    code: "unsupported_version",
    message: "Beads version 1.5.1 is not supported yet",
  };
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(
    page.getByText(/^The Board needs Beads 1\.2\.2\. Replace your version/),
  ).toBeVisible();
  await expect(command).toHaveCount(0);
  await captureScreenshot(page, testInfo, "board-with-newer-beads");
});

test("a person who does not own the server is offered no board", async ({ page }, testInfo) => {
  await signup(page, `no-board-${Date.now()}@example.test`, "password12", "Second person");
  await completeOnboarding(page);
  for (const address of ["/app/board", "/app?view=dashboard"]) {
    await page.goto(address);
    const dashboard = page.getByTestId("dashboard");
    await expect(dashboard.locator('[data-panel="computers"]')).toBeVisible();
    await expect(dashboard.locator('[data-panel="work"]')).toHaveCount(0);
    await expect(dashboard.getByRole("link", { name: "Board", exact: true })).toHaveCount(0);
    await expect(dashboard.getByText("Could not load")).toHaveCount(0);
    await expect(page).toHaveTitle("Dashboard — Ardur");
  }
  await captureScreenshot(page, testInfo, "dashboard-without-board");
});
