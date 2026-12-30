import * as db from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import { chooseFocus, dismissFocus, markAppConnected, promptFocus } from "./onboarding.js";

const posted = vi.hoisted(() => [] as Array<{ blocks: unknown[] }>);
vi.mock("@ardurbot/db", async (original) => ({
  ...(await original<typeof db>()),
  createThreadMessageInTransaction: vi.fn(async (_tx, input) => {
    posted.push(input);
    return { id: "posted" };
  }),
  appendEventInTransaction: vi.fn(async () => ({ seq: 1 })),
}));

function conflict() {
  return Object.assign(new Error("write conflict"), { code: "P2034" });
}

function fixture(catalog: unknown[]) {
  vi.clearAllMocks();
  posted.length = 0;
  const loadCatalog = vi.fn(async () => catalog);
  const tx = {
    $executeRaw: vi.fn(),
    message: {
      findMany: vi.fn(async () => [{ id: "choice", blocks: [{ kind: "choice", answerId: null }] }]),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
  };
  const deps = {
    prisma: {
      bot: { findFirst: vi.fn(async () => ({ id: "bot", thread: { id: "thread" } })) },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(tx)),
    },
    events: { notify: vi.fn() },
    connectors: { managedProviders: () => [{ catalog: loadCatalog }] },
  } as unknown as Parameters<typeof chooseFocus>[0];
  const actor = {
    userId: "user",
    spaceId: "space",
    email: "user@example.test",
    isDeploymentOwner: true,
  };
  return { deps, actor, tx, loadCatalog };
}

describe("onboarding write conflicts", () => {
  it("retries the prompt check and posts one choice", async () => {
    const { deps, actor, tx } = fixture([]);
    tx.message.findMany.mockRejectedValueOnce(conflict()).mockResolvedValueOnce([]);
    await promptFocus(deps, actor, "bot");
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(posted).toHaveLength(1);
    expect(deps.events.notify).toHaveBeenCalledOnce();
  });

  it("rechecks the pending choice and dismisses it once", async () => {
    const { deps, actor, tx } = fixture([]);
    tx.message.findMany.mockRejectedValueOnce(conflict());
    await dismissFocus(deps, actor, "bot");
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(tx.message.update).toHaveBeenCalledOnce();
    expect(deps.events.notify).toHaveBeenCalledOnce();
  });

  it.each(["claim", "post"])("retries the focus %s without repeating follow-ups", async (step) => {
    const { deps, actor, tx, loadCatalog } = fixture([]);
    if (step === "claim") tx.message.findMany.mockRejectedValueOnce(conflict());
    else vi.mocked(db.createThreadMessageInTransaction).mockRejectedValueOnce(conflict());
    await chooseFocus(deps, actor, "bot", "day");
    expect(tx.message.findMany).toHaveBeenCalledTimes(step === "claim" ? 2 : 1);
    expect(tx.message.update).toHaveBeenCalledOnce();
    expect(posted).toHaveLength(2);
    expect(loadCatalog).toHaveBeenCalledOnce();
    expect(deps.events.notify).toHaveBeenCalledTimes(3);
  });
});

describe("onboarding connection suggestions", () => {
  it("does not invent authorization cards when no connector has an app catalog", async () => {
    const { deps, actor } = fixture([]);
    await chooseFocus(deps, actor, "bot", "day");
    expect(posted.flatMap((message) => message.blocks)).not.toContainEqual(
      expect.objectContaining({ kind: "app_connect" }),
    );
    // It says where apps can be connected instead of announcing a check without a result.
    expect(posted.flatMap((message) => message.blocks)).toEqual([
      { kind: "text", text: "Got it. Slack, calendar, and email." },
      {
        kind: "text",
        text: "You can connect apps in Settings, under Integrations. What would you like to work on first?",
      },
    ]);
  });
  it("uses the available connector and omits unavailable apps", async () => {
    const { deps, actor } = fixture([
      { connectorId: "pipedream", slug: "slack", name: "Slack", connected: false, logo: null },
    ]);
    await chooseFocus(deps, actor, "bot", "day");
    expect(
      posted
        .flatMap((message) => message.blocks)
        .filter((block) => (block as { kind: string }).kind === "app_connect"),
    ).toEqual([
      expect.objectContaining({ connectorId: "pipedream", provider: "slack", name: "Slack" }),
    ]);
  });
});

function cardFixture(blocks: unknown[]) {
  const { deps, actor, tx } = fixture([]);
  deps.prisma.message = { findMany: vi.fn(async () => [{ id: "cards", blocks }]) } as never;
  tx.message.findFirst.mockResolvedValue({ blocks });
  return { deps, actor, tx };
}

it("marks only the authorized connector when provider slugs collide", async () => {
  const blocks = ["composio", "pipedream"].map((connectorId) => ({
    kind: "app_connect",
    connectorId,
    provider: "slack",
    name: "Slack",
    status: "pending",
  }));
  const { deps, actor, tx } = cardFixture(blocks);
  await markAppConnected(deps, actor, "bot", "slack", "pipedream");
  expect(tx.message.update).toHaveBeenCalledWith({
    where: { id: "cards" },
    data: { blocks: [blocks[0], { ...blocks[1], status: "connected" }] },
  });
});

const pending = ["slack", "gmail"].map((provider) => ({
  kind: "app_connect",
  provider,
  name: provider,
  status: "pending",
}));

it("keeps both providers connected when they share a message and race", async () => {
  const { deps, actor, tx } = cardFixture(pending);
  let stored = pending;
  tx.message.findFirst.mockImplementation(async () => ({ blocks: stored }));
  tx.message.update.mockImplementation(async ({ data }) => {
    stored = data.blocks;
  });
  // Both scans see the original cards. The second thread lock waits for the first commit.
  const slack = markAppConnected(deps, actor, "bot", "slack");
  tx.$executeRaw.mockResolvedValueOnce(1).mockReturnValueOnce(slack);
  await Promise.all([slack, markAppConnected(deps, actor, "bot", "gmail")]);
  expect(stored).toEqual(pending.map((block) => ({ ...block, status: "connected" })));
  expect(deps.events.notify).toHaveBeenCalledTimes(2);
});

it("merges the latest cards on retry and publishes one update", async () => {
  const { deps, actor, tx } = cardFixture(pending);
  const connected = pending.map((block) => ({ ...block, status: "connected" }));
  tx.message.findFirst
    .mockResolvedValueOnce({ blocks: pending })
    .mockResolvedValueOnce({ blocks: [pending[0], connected[1]] });
  tx.message.update.mockRejectedValueOnce(conflict());
  await markAppConnected(deps, actor, "bot", "slack");
  expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
  expect(tx.message.update).toHaveBeenCalledTimes(2);
  expect(tx.message.update).toHaveBeenLastCalledWith({
    where: { id: "cards" },
    data: { blocks: connected },
  });
  expect(db.appendEventInTransaction).toHaveBeenCalledOnce();
  expect(db.appendEventInTransaction).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({ payload: { messageId: "cards", role: "bot", blocks: connected } }),
  );
  expect(deps.events.notify).toHaveBeenCalledOnce();
});

it("skips the update when another writer connected the same provider", async () => {
  const { deps, actor, tx } = cardFixture(pending);
  tx.message.findFirst.mockResolvedValue({ blocks: [{ ...pending[0], status: "connected" }] });
  await markAppConnected(deps, actor, "bot", "slack");
  expect(tx.message.update).not.toHaveBeenCalled();
  expect(db.appendEventInTransaction).not.toHaveBeenCalled();
  expect(deps.events.notify).not.toHaveBeenCalled();
});
