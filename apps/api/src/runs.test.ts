import type { Actor } from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import {
  activityNotificationsEnabled,
  activityPromptSnippet,
  activityRunFailure,
  listSpaceRuns,
} from "./runs.js";

it("keeps reliability's unclassified failure projection free of raw error content", () => {
  expect(
    activityRunFailure({
      status: "failed",
      runtimePin: null,
      error: "private fixture diagnostics",
    }),
  ).toEqual({});
  expect(
    activityRunFailure({
      status: "cancelled",
      error: "Ardur's usage limit is reached. Try again after it resets.",
    }),
  ).toEqual({});
});

it.each([null, "group"])(
  "routes delegated approvals to the scoped coordinator thread (%s)",
  async (groupId) => {
    const actor = { userId: "owner", spaceId: "space" } as Actor;
    const findRoots = vi.fn(async () => [
      {
        rootTaskId: "root",
        coordinatorBotId: "coordinator",
        coordinatorThreadId: "coordinator-thread",
      },
    ]);
    const findThreads = vi.fn(async () => [{ id: "coordinator-thread", groupId }]);
    const prisma = {
      userPreferences: { findUnique: vi.fn(async () => null) },
      run: {
        findMany: vi.fn(async () => [
          {
            id: "worker-run",
            botId: "worker",
            threadId: "worker-thread",
            taskId: "child",
            delegationId: "handoff",
            delegationRootTaskId: "root",
            status: "waiting_input",
            trigger: "bot_message",
            task: { prompt: "Review" },
            bot: { name: "Worker", notifyOnFinish: false },
            thread: { groupId: null },
            updatedAt: new Date("2026-09-24T00:00:00Z"),
          },
        ]),
      },
      delegation: { findMany: vi.fn(async () => []) },
      delegationRoot: { findMany: findRoots },
      thread: { findMany: findThreads },
    } as unknown as PrismaClient;
    const [run] = await listSpaceRuns(prisma, actor, "active");
    expect(run).toMatchObject({
      runId: "worker-run",
      threadId: "worker-thread",
      approvalTarget: {
        botId: "coordinator",
        threadId: "coordinator-thread",
        groupId,
      },
    });
    expect(findRoots).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ...actor, rootTaskId: { in: ["root"] } } }),
    );
    expect(findThreads).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ...actor, id: { in: ["coordinator-thread"] } } }),
    );
  },
);

describe("run activity copy", () => {
  it("presents structured agent messages instead of their internal wake prompt", () => {
    expect(
      activityPromptSnippet({
        trigger: "bot_message",
        prompt: "[bot] A message just arrived from another bot with internal routing data",
        sourceBlocks: [
          {
            kind: "bot_message_received",
            fromBotId: "maya",
            fromBotName: "Maya",
            text: "Please check the release workflow.",
            intent: "request",
          },
        ],
      }),
    ).toBe("Maya asked: Please check the release workflow.");
  });

  it("fails closed when an agent message has no valid structured source", () => {
    expect(
      activityPromptSnippet({
        trigger: "bot_message",
        prompt: "[bot] private internal routing envelope",
        sourceBlocks: [{ kind: "text", text: "not a peer message" }],
      }),
    ).toBe("Message from another agent");
  });
});

describe("run activity notification preference", () => {
  it("silences only direct messages", () => {
    expect(activityNotificationsEnabled(null, false)).toBe(false);
    expect(activityNotificationsEnabled("group-1", false)).toBe(true);
  });
});

describe("run activity failure cause", () => {
  const pin = {
    runtimeKind: "claude-code",
    provider: "anthropic",
    modelId: "claude-sonnet",
    effort: "high",
    credentialId: "native:claude",
    revision: 1,
  };
  // The run keeps only the error. Its kind stands in the event that ended the run.
  function prismaWith({
    runtimeProblem,
    providerErrorKind,
    ...run
  }: Record<string, unknown> & { runtimeProblem?: unknown }) {
    const payload = { error: run.error, runtimeProblem, providerErrorKind };
    return {
      event: { findMany: vi.fn(async () => [{ runId: "run", payload }]) },
      userPreferences: { findUnique: vi.fn(async () => null) },
      run: {
        findMany: vi.fn(async () => [
          {
            id: "run",
            botId: "worker",
            threadId: "thread",
            taskId: "task",
            delegationRootTaskId: null,
            delegationId: null,
            status: "failed",
            trigger: "user",
            task: { prompt: "Review" },
            bot: { name: "Worker", notifyOnFinish: false },
            thread: { groupId: null, externalConversationId: null, group: null },
            updatedAt: new Date(),
            completedAt: new Date(),
            ...run,
          },
        ]),
      },
      delegation: { findMany: vi.fn(async () => []) },
    } as unknown as PrismaClient;
  }
  const actor = { userId: "owner", spaceId: "space" } as Actor;

  it("carries the classified cause of a failed run on its activity row", async () => {
    const [row] = await listSpaceRuns(
      prismaWith({
        runtimePin: pin,
        runtimeProblem: {
          kind: "problem",
          code: "runtime-unavailable",
          pin,
          reason: "Claude Code's usage limit is reached. Try again after it resets.",
          reasonId: "usage-limit",
          actions: ["change-pin"],
        },
        error: "Claude Code's usage limit is reached. Try again after it resets.",
        providerErrorKind: "other",
      }),
      actor,
      "recent",
    );
    expect(row).toMatchObject({
      failureCategory: "usage-limit",
      failureRuntime: "Claude Code",
    });
  });

  it("maps a classified provider error kind to a failure category", async () => {
    const [row] = await listSpaceRuns(
      prismaWith({
        runtimePin: { ...pin, runtimeKind: "pi" },
        providerErrorKind: "model-unavailable",
        error: "404 model not found",
      }),
      actor,
      "recent",
    );
    expect(row).toMatchObject({ failureCategory: "model-unavailable", failureRuntime: "Ardur" });
  });

  it("names whose limit was reached", () => {
    const failure = { status: "failed", providerErrorKind: "rate-limit" };
    const built = (provider: string) => ({ ...pin, runtimeKind: "pi", provider });
    expect(activityRunFailure({ ...failure, runtimePin: built("anthropic") })).toEqual({
      failureCategory: "provider-rate-limit",
      failureRuntime: "Ardur",
      failureProvider: expect.stringContaining("Anthropic"),
    });
    // A provider without a name here is "This connection" in the apps.
    expect(activityRunFailure({ ...failure, runtimePin: built("fixture") })).toEqual({
      failureCategory: "provider-rate-limit",
      failureRuntime: "Ardur",
    });
    expect(activityRunFailure({ ...failure, runtimePin: pin })).toEqual({
      failureCategory: "usage-limit",
      failureRuntime: "Claude Code",
    });
  });

  it("says on the activity row that the provider refused the key", async () => {
    const prisma = prismaWith({
      runtimePin: { ...pin, runtimeKind: "pi" },
      providerErrorKind: "auth",
      error: '401: {"message":"Incorrect API key provided"}',
    });
    const [row] = await listSpaceRuns(prisma, actor, "recent");
    expect(row).toMatchObject({ failureCategory: "provider-auth-failed", failureRuntime: "Ardur" });
    expect(prisma.event.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: "run.failed", OR: [{ runId: "run", threadId: "thread" }] },
      }),
    );
  });

  it("maps an older record's stored English sentence back to its category", async () => {
    const [row] = await listSpaceRuns(
      prismaWith({
        runtimePin: pin,
        providerErrorKind: "other",
        error: "Sign in to Codex on this computer, then try again.",
      }),
      actor,
      "recent",
    );
    expect(row).toMatchObject({ failureCategory: "signed-out", failureRuntime: "Codex" });
  });

  it("leaves an unclassified failure without a category", async () => {
    const [row] = await listSpaceRuns(
      prismaWith({
        runtimePin: pin,
        providerErrorKind: "other",
        error: "something unusual happened",
      }),
      actor,
      "recent",
    );
    expect(row?.failureCategory).toBeUndefined();
  });
});

it.each([false, true])(
  "keeps one tree stop target when the coordinator is visible: %s",
  async (includeCoordinator) => {
    const base = {
      botId: "worker",
      bot: { name: "Worker", notifyOnFinish: true },
      task: { prompt: "Review" },
      sourceMessage: null,
      threadId: "thread",
      thread: { groupId: null, externalConversationId: null, group: null },
      status: "running",
      trigger: "bot_message",
      updatedAt: new Date(),
      completedAt: null,
    };
    const worker = {
      ...base,
      id: "worker-run",
      taskId: "worker-task",
      delegationRootTaskId: "root",
      delegationId: "handoff",
    };
    const coordinator = {
      ...base,
      id: "coordinator-run",
      taskId: "root",
      delegationRootTaskId: null,
      delegationId: null,
    };
    const lineage = {
      id: "handoff",
      rootTaskId: "root",
      kind: "message",
      status: "running",
      reservedTokens: 10000,
      deadlineAt: new Date(Date.now() + 10000),
      createdAt: new Date(),
      snapshot: {
        pin: {
          provider: "scripted",
          modelId: "scripted",
          effort: "off",
          credentialId: "scripted",
          revision: 1,
        },
        computer: { id: "computer", mode: "team", kind: "test" },
        destination: { host: "localhost", local: true },
      },
      authority: { scopes: [], connectors: [] },
    };
    const prisma = {
      userPreferences: { findUnique: vi.fn(async () => null) },
      run: { findMany: vi.fn(async () => (includeCoordinator ? [worker, coordinator] : [worker])) },
      delegation: { findMany: vi.fn(async () => [lineage]) },
    } as unknown as PrismaClient;
    const rows = await listSpaceRuns(
      prisma,
      { userId: "owner", spaceId: "space" } as Actor,
      "active",
    );
    const trees = rows.filter((row) => row.delegations?.length);
    expect(trees).toHaveLength(1);
    expect(trees[0]).toMatchObject({
      runId: includeCoordinator ? "coordinator-run" : "worker-run",
      rootTaskId: "root",
      delegations: [{ id: "handoff" }],
    });
  },
);

it.each([
  ["pi", "provider-auth-failed", "Ardur"],
  ["codex-app-server", "signed-out", "Codex"],
])("says what to repair after %s was refused by its provider", (runtimeKind, category, name) => {
  const runtimePin = {
    runtimeKind,
    provider: "fixture",
    modelId: "fixture",
    effort: "high",
    credentialId: null,
    revision: 1,
  };
  expect(activityRunFailure({ status: "failed", runtimePin, providerErrorKind: "auth" })).toEqual({
    failureCategory: category,
    failureRuntime: name,
  });
});

it("keeps the public provider name in activity and reliability projections", () => {
  const pin = {
    runtimeKind: "hermes",
    provider: "zai-coding-cn",
    modelId: "glm-5.3",
    effort: "high",
    credentialId: "fixture",
    revision: 1,
  };
  const reason =
    "Z.AI Coding CN is refusing requests right now (rate or usage limit). Try again later or check your plan.";
  expect(
    activityRunFailure({
      status: "failed",
      runtimeProblem: {
        kind: "problem",
        code: "runtime-unavailable",
        pin,
        reason,
        reasonId: "provider-rate-limit",
        actions: ["retry"],
      },
    }),
  ).toEqual({
    failureCategory: "provider-rate-limit",
    failureRuntime: "Hermes",
    failureProvider: "Z.AI Coding CN",
  });
  expect(activityRunFailure({ status: "failed", runtimePin: pin, error: reason })).toEqual({
    failureCategory: "provider-rate-limit",
    failureRuntime: "Hermes",
    failureProvider: "Z.AI Coding CN",
  });
});
