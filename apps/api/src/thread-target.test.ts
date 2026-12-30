import type { SandboxProvider } from "@ardurbot/adapter-kit";
import { startScoreboardTrace } from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import { ThreadSnapshotSchema } from "@ardurbot/contracts";
import { answerableAskMessageIds } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { getLogger } from "@ardurbot/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelSupersededQueuedRuns,
  reactToThreadMessage,
  sendThreadMessage,
  stopThreadRuns,
  type ThreadTarget,
  threadHead,
  threadSnapshot,
} from "./thread-target.js";

describe("threadHead", () => {
  it("returns the durable cursor without loading a snapshot", async () => {
    const findFirst = vi.fn().mockResolvedValue({ seq: 12 });
    const prisma = { event: { findFirst } } as unknown as PrismaClient;
    const target = { threadId: "thread-1" } as ThreadTarget;

    await expect(threadHead(prisma, target)).resolves.toEqual({
      threadId: "thread-1",
      cursor: 12,
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { threadId: "thread-1" },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
  });
});

describe("queued run supersession", () => {
  it("only cancels queued runs started by user messages or reactions", async () => {
    const tx = {
      run: {
        findMany: vi.fn().mockResolvedValue([{ id: "run-old", taskId: "task-old" }]),
        updateMany: vi.fn(),
      },
      task: { updateMany: vi.fn() },
    };
    await cancelSupersededQueuedRuns(tx as never, {
      threadId: "thread-1",
      botIds: ["bot-1"],
      keepRunIds: ["run-new"],
    });
    expect(tx.run.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ trigger: "user", sourceMessage: { role: "user" } }, { trigger: "reaction" }],
        }),
      }),
    );
    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["run-old"] } } }),
    );
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["task-old"] } },
      data: { status: "cancelled" },
    });
  });
});

describe("reaction messages", () => {
  it("appends repeated reactions as quiet replies and deduplicates retries", async () => {
    const messages = new Map<string, { id: string }>();
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      message: {
        findFirst: vi.fn().mockResolvedValue({ id: "parent" }),
        findUnique: vi.fn(
          async ({ where }: { where: { threadId_clientNonce: { clientNonce: string } } }) =>
            messages.get(where.threadId_clientNonce.clientNonce) ?? null,
        ),
        create: vi.fn(async ({ data }: { data: { clientNonce: string } }) => {
          const message = { id: `reaction-${messages.size}`, ...data };
          messages.set(data.clientNonce, message);
          return message;
        }),
      },
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: `event-${eventSeq}`,
          createdAt: new Date(),
          ...data,
        })),
      },
      task: { create: vi.fn() },
      run: { create: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "space-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;
    for (const [clientNonce, reaction] of [
      ["first", "❤️"],
      ["second", "👍"],
      ["third", "❤️"],
      ["third", "❤️"],
    ] as const) {
      await reactToThreadMessage({ prisma }, actor, target, {
        messageId: "parent",
        reaction,
        clientNonce,
      });
    }
    expect(tx.message.create).toHaveBeenCalledTimes(3);
    expect(tx.event.create).toHaveBeenCalledTimes(3);
    expect(tx.message.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        role: "user",
        blocks: [{ kind: "text", text: "❤️" }],
        replyToMessageId: "parent",
        clientNonce: "third",
      }),
    });
    expect(tx.event.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        type: "thread.message.created",
        payload: {
          messageId: "reaction-2",
          role: "user",
          blocks: [{ kind: "text", text: "❤️" }],
          replyToMessageId: "parent",
        },
      }),
    });
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.message.findFirst).toHaveBeenCalledWith({
      where: { id: "parent", threadId: "thread-1" },
      select: { id: true, role: true },
    });
    tx.message.findFirst.mockResolvedValueOnce(null);
    await expect(
      reactToThreadMessage({ prisma }, actor, target, {
        messageId: "elsewhere",
        reaction: "❤️",
        clientNonce: "fourth",
      }),
    ).rejects.toThrow();
    expect(tx.message.create).toHaveBeenCalledTimes(3);
  });
});

describe("threadSnapshot", () => {
  it.each(["peer_paused", "peer_ready"])(
    "returns a valid desk snapshot while a peer request is %s",
    async (status) => {
      const run = {
        id: "parked-run",
        botId: "bot-1",
        threadId: "thread-1",
        taskId: "task-1",
        status,
        trigger: "bot_message",
        modelProvider: null,
        modelId: null,
        error: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date("2026-08-23T00:00:00.000Z"),
      };
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
        message: { findMany: vi.fn().mockResolvedValue([]) },
        event: {
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
        },
        run: botRuns([run]),
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const target = {
        kind: "bot",
        botId: "bot-1",
        threadId: "thread-1",
        bot: { name: "Worker", computer: null },
      } as ThreadTarget;
      const snapshot = await threadSnapshot({ prisma }, target);
      expect(ThreadSnapshotSchema.safeParse(snapshot).success).toBe(true);
      expect(snapshot.contextRun).toMatchObject({ id: run.id, status: "queued" });
    },
  );

  it("reloads tool-only live messages for an active run", async () => {
    const run = {
      id: "run-1",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-1",
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const findManyEvents = vi.fn().mockResolvedValue([
      {
        id: "event-1",
        threadId: "thread-1",
        botId: "bot-1",
        seq: 4,
        type: "agent.tool.called",
        runId: "run-1",
        payload: {
          name: "SLACK_FIND_CHANNELS",
          executionId: "call-1",
          argumentDigest: "d".repeat(64),
        },
        createdAt: new Date("2026-08-23T00:00:00.000Z"),
      },
    ]);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: { findMany: vi.fn().mockResolvedValue([]) },
      event: {
        findFirst: vi.fn().mockResolvedValue({ seq: 4 }),
        findMany: findManyEvents,
      },
      run: botRuns([run]),
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;

    const snapshot = await threadSnapshot({ prisma }, target);

    expect(tx.$queryRaw).toHaveBeenCalledOnce();
    expect(findManyEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: {
            in: [
              "thread.progress",
              "thread.subagent",
              "agent.tool.called",
              "agent.tool.completed",
              "run.waiting_input",
            ],
          },
        }),
      }),
    );
    // Only the server compares a tool call's argument digest.
    expect(JSON.stringify(snapshot)).not.toContain("d".repeat(64));
    expect(snapshot.messages).toEqual([
      expect.objectContaining({
        id: "progress:run-1",
        botId: "bot-1",
        blocks: [
          {
            kind: "steps",
            steps: [{ label: "Slack find channels", count: 1 }],
          },
        ],
      }),
    ]);
  });

  it("keeps a streaming reply above the follow-up sent after its text appeared", async () => {
    const run = {
      id: "run-1",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-1",
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: new Date("2026-09-28T14:28:27.000Z"),
      // Held when the reply's first text streamed; the owner's follow-up then took seq 2.
      replySeq: 1,
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            savedMessage("follow-up", 2, "user", "any pending PRs left?"),
            savedMessage("earlier", 0, "user", "what did rad get right?"),
          ]),
      },
      event: {
        findFirst: vi.fn().mockResolvedValue({ seq: 9 }),
        findMany: vi
          .fn()
          .mockResolvedValue([progressEvent("run-1", "bot-1", 5, "Rad shipped the release.")]),
      },
      run: botRuns([run]),
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;

    const snapshot = await threadSnapshot({ prisma }, target);

    expect(snapshot.messages.map((message) => message.id)).toEqual([
      "earlier",
      "progress:run-1",
      "follow-up",
    ]);
  });

  it("orders each group member's streaming reply by the place it holds", async () => {
    const activeRun = (id: string, botId: string, replySeq: number | null) => ({
      id,
      botId,
      threadId: "thread-1",
      taskId: `task-${id}`,
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: new Date("2026-09-28T14:28:27.000Z"),
      replySeq,
    });
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            savedMessage("second-question", 4, "user", "and the docs?"),
            savedMessage("first-question", 2, "user", "any pending PRs left?"),
            savedMessage("kickoff", 0, "user", "status please"),
          ]),
      },
      event: {
        findFirst: vi.fn().mockResolvedValue({ seq: 12 }),
        findMany: vi.fn().mockResolvedValue([
          progressEvent("run-chief", "bot-chief", 6, "Release is out."),
          progressEvent("run-rad", "bot-rad", 8, "Docs are merged."),
          {
            id: "event-10",
            threadId: "thread-1",
            botId: "bot-scout",
            seq: 10,
            type: "agent.tool.called",
            runId: "run-scout",
            payload: { name: "GITHUB_LIST_PULLS", executionId: "call-1" },
            createdAt: new Date("2026-09-28T14:29:10.000Z"),
          },
        ]),
      },
      run: {
        findMany: groupRunFindMany({
          active: [
            activeRun("run-rad", "bot-rad", 3),
            activeRun("run-chief", "bot-chief", 1),
            // Tool steps only, no reply text on screen yet: no held place.
            activeRun("run-scout", "bot-scout", null),
          ],
        }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    const snapshot = await threadSnapshot({ prisma }, groupTarget());

    expect(snapshot.messages.map((message) => message.id)).toEqual([
      "kickoff",
      "progress:run-chief",
      "first-question",
      "progress:run-rad",
      "second-question",
      "progress:run-scout",
    ]);
  });

  it("does not replay a saved narration as a second live draft", async () => {
    const run = {
      id: "run-1",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-1",
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: new Date("2026-09-28T14:28:27.000Z"),
      replySeq: null,
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findMany: vi
          .fn()
          .mockResolvedValue([savedMessage("narration-1", 0, "bot", "Let me chart it.")]),
      },
      event: {
        findFirst: vi.fn().mockResolvedValue({ seq: 3 }),
        findMany: vi.fn().mockResolvedValue([
          progressEvent("run-1", "bot-1", 1, "Let me chart it."),
          {
            id: "event-2",
            threadId: "thread-1",
            botId: "bot-1",
            seq: 2,
            type: "agent.tool.called",
            runId: "run-1",
            payload: { name: "render_plot" },
            createdAt: new Date("2026-09-28T14:29:02.000Z"),
          },
        ]),
      },
      run: botRuns([run]),
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const snapshot = await threadSnapshot({ prisma }, {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget);
    const narrationCopies = snapshot.messages.flatMap((message) =>
      message.blocks.filter((block) => "text" in block && block.text.includes("Let me chart it.")),
    );
    expect(narrationCopies).toHaveLength(1);
    expect(snapshot.messages.find((message) => message.id === "progress:run-1")?.blocks).toEqual([
      { kind: "steps", steps: [{ label: "Render plot", count: 1 }] },
    ]);
  });

  it("does not replay narration when an activity line arrives before the tool is saved", async () => {
    const run = {
      id: "run-1",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-1",
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: new Date("2026-09-28T14:28:27.000Z"),
      replySeq: null,
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findMany: vi
          .fn()
          .mockResolvedValue([savedMessage("narration-1", 0, "bot", "Let me chart it.")]),
      },
      event: {
        findFirst: vi.fn().mockResolvedValue({ seq: 4 }),
        findMany: vi.fn().mockResolvedValue([
          progressEvent("run-1", "bot-1", 1, "Let me chart it."),
          {
            id: "event-2",
            threadId: "thread-1",
            botId: "bot-1",
            seq: 2,
            type: "thread.progress",
            runId: "run-1",
            payload: { text: "Running gh pr list", activity: true },
            createdAt: new Date("2026-09-28T14:29:02.000Z"),
          },
          {
            id: "event-3",
            threadId: "thread-1",
            botId: "bot-1",
            seq: 3,
            type: "agent.tool.called",
            runId: "run-1",
            payload: { name: "shell" },
            createdAt: new Date("2026-09-28T14:29:03.000Z"),
          },
        ]),
      },
      run: botRuns([run]),
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const snapshot = await threadSnapshot({ prisma }, {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget);
    const narrationCopies = snapshot.messages.flatMap((message) =>
      message.blocks.filter((block) => "text" in block && block.text.includes("Let me chart it.")),
    );
    expect(narrationCopies).toHaveLength(1);
    expect(snapshot.messages.find((message) => message.id === "progress:run-1")?.blocks).toEqual([
      {
        kind: "progress",
        text: "Running gh pr list",
        activity: true,
        pendingToolNames: ["shell"],
      },
    ]);
  });

  it("names the active bot's computer host the way Fleet settings and Team do", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: { findMany: vi.fn().mockResolvedValue([]) },
      event: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      run: botRuns([]),
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      computerExecutionLease: { findUnique: vi.fn().mockResolvedValue(null) },
      hostRegistration: { findUnique: vi.fn().mockResolvedValue({ platform: "darwin" }) },
    } as unknown as PrismaClient;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: {
        name: "Builder",
        computer: {
          id: "computer-1",
          kind: "docker",
          state: "running",
          scope: "team",
          controlHolder: "none",
          homeRevision: "1",
        },
      },
    } as ThreadTarget;

    const snapshot = await threadSnapshot({ prisma }, target);

    expect(snapshot.computer?.hostLabel).toBe("This Mac");
  });

  it("returns the latest failed run so the client can show its error", async () => {
    const run = {
      id: "run-failed",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-1",
      status: "failed",
      trigger: "user",
      modelProvider: "openrouter",
      modelId: "openrouter/unknown",
      error: "Provider is not configured: openrouter",
      startedAt: null,
      completedAt: new Date("2026-08-23T00:00:01.000Z"),
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const findManyEvents = vi.fn();
    const runs = botRuns([run]);
    const findFirstRun = runs.findFirst;
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: { findMany: vi.fn().mockResolvedValue([]) },
      event: {
        findFirst: vi.fn().mockResolvedValue({ payload: { providerErrorKind: "auth" } }),
        findMany: findManyEvents,
      },
      run: runs,
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;

    const snapshot = await threadSnapshot({ prisma }, target);

    expect(findFirstRun).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          botId: "bot-1",
          threadId: "thread-1",
          trigger: { not: "bot_message" },
          status: {
            in: ["queued", "leased", "running", "waiting_input", "waiting_takeover", "failed"],
          },
        }),
      }),
    );
    expect(runs.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          botId: "bot-1",
          threadId: "thread-1",
          status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
          OR: [
            { trigger: { not: "bot_message" } },
            { status: { in: ["waiting_input", "waiting_takeover"] } },
          ],
        },
      }),
    );
    expect(snapshot.run).toEqual(
      expect.objectContaining({
        id: "run-failed",
        status: "failed",
        error: "Provider is not configured: openrouter",
        providerErrorKind: "auth",
      }),
    );
    expect(findManyEvents).not.toHaveBeenCalled();
  });

  it("prefers a waiting peer ask over a concurrent user run", async () => {
    const waitingPeer = {
      id: "run-peer-waiting",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-peer",
      status: "waiting_input",
      trigger: "bot_message",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:02.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:02.000Z"),
    };
    const olderUser = {
      id: "run-user",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-user",
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:01.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:01.000Z"),
    };
    const snapshot = await threadSnapshot(
      {
        prisma: {
          $transaction: vi.fn(async (callback: (client: unknown) => unknown) =>
            callback({
              $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
              message: { findMany: vi.fn().mockResolvedValue([]) },
              event: {
                findFirst: vi.fn().mockResolvedValue(null),
                findMany: vi.fn().mockResolvedValue([]),
              },
              run: botRuns([waitingPeer, olderUser]),
            }),
          ),
        } as unknown as PrismaClient,
      },
      {
        kind: "bot",
        botId: "bot-1",
        threadId: "thread-1",
        bot: { computer: null },
      } as ThreadTarget,
    );

    expect(snapshot.run).toEqual(
      expect.objectContaining({ id: "run-peer-waiting", status: "waiting_input" }),
    );
  });

  describe("with work from outside beside the owner's", () => {
    const at = (second: number) => new Date(Date.UTC(2026, 7, 23, 0, 0, second));
    const run = (id: string, status: string, trigger: string, second: number) => ({
      id,
      botId: "bot-1",
      threadId: "thread-1",
      taskId: `task-${id}`,
      status,
      trigger,
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: at(second),
      completedAt: null,
      createdAt: at(second),
    });
    const askBy = (runId: string, seq: number) => ({
      id: `ask-${runId}`,
      threadId: "thread-1",
      seq,
      role: "bot",
      blocks: [{ kind: "ask", id: `question-${runId}`, prompt: "May I?", status: "pending" }],
      botId: "bot-1",
      runId,
      createdAt: at(seq),
    });
    const load = (rows: ReturnType<typeof run>[], messages: unknown[] = []) =>
      threadSnapshot(
        {
          prisma: {
            $transaction: vi.fn(async (callback: (client: unknown) => unknown) =>
              callback({
                $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
                message: { findMany: vi.fn().mockResolvedValue(messages) },
                event: {
                  findFirst: vi.fn().mockResolvedValue(null),
                  findMany: vi.fn().mockResolvedValue([]),
                },
                run: botRuns(rows),
              }),
            ),
          } as unknown as PrismaClient,
        },
        {
          kind: "bot",
          botId: "bot-1",
          threadId: "thread-1",
          bot: { computer: null },
        } as ThreadTarget,
      );

    it("keeps both cards answerable when a webhook asks after the owner's own run", async () => {
      const snapshot = await load(
        [run("own", "waiting_input", "user", 1), run("hook", "waiting_input", "webhook", 2)],
        [askBy("hook", 2), askBy("own", 1)],
      );
      expect(snapshot.run?.id).toBe("own");
      expect([...answerableAskMessageIds(snapshot)].sort()).toEqual(["ask-hook", "ask-own"]);
    });

    it("shows the owner's work in progress first, and the webhook's card beside it", async () => {
      const snapshot = await load([
        run("own", "running", "user", 1),
        run("hook", "waiting_input", "webhook", 2),
      ]);
      expect(snapshot.run?.id).toBe("own");
      expect(snapshot.activeRuns?.map((active) => active.id)).toEqual(["hook", "own"]);
    });

    it("shows who holds the screen first, because the owner's run waits for it", async () => {
      const snapshot = await load([
        run("hook", "waiting_takeover", "webhook", 1),
        run("own", "queued", "user", 2),
      ]);
      expect(snapshot.run?.id).toBe("hook");
    });

    it("shows the webhook's card first once an old failure is out of date", async () => {
      const snapshot = await load([
        run("hook", "waiting_input", "webhook", 1),
        run("old", "failed", "user", 2),
        run("new", "completed", "user", 3),
      ]);
      expect(snapshot.run?.id).toBe("hook");
      expect(snapshot.activeRuns).toBeUndefined();
    });

    it("lists no other runs when there is only one", async () => {
      const snapshot = await load([run("hook", "waiting_input", "webhook", 1)]);
      expect(snapshot.run?.id).toBe("hook");
      expect(snapshot.activeRuns).toBeUndefined();
    });
  });

  it("drops a failed run once a newer run has finished", async () => {
    const failed = {
      id: "run-failed",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-1",
      status: "failed",
      trigger: "user",
      modelProvider: "openrouter",
      modelId: "openrouter/unknown",
      error: "This operation was aborted",
      startedAt: null,
      completedAt: new Date("2026-08-23T00:00:01.000Z"),
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const completed = {
      id: "run-completed",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-2",
      status: "completed",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: null,
      completedAt: new Date("2026-08-23T00:00:03.000Z"),
      createdAt: new Date("2026-08-23T00:00:02.000Z"),
    };
    const runs = botRuns([failed, completed]);
    const findFirstRun = runs.findFirst;
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: { findMany: vi.fn().mockResolvedValue([]) },
      event: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn(),
      },
      run: runs,
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;

    const snapshot = await threadSnapshot({ prisma }, target);

    expect(findFirstRun).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          trigger: { not: "bot_message" },
          status: { in: ["failed", "completed", "cancelled"] },
        }),
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      }),
    );
    expect(snapshot.run).toBeNull();
  });

  it("does not return a cancelled or completed run", async () => {
    const findManyEvents = vi.fn();
    const runs = botRuns([]);
    const findFirstRun = runs.findFirst;
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: { findMany: vi.fn().mockResolvedValue([]) },
      event: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: findManyEvents,
      },
      run: runs,
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;

    const snapshot = await threadSnapshot({ prisma }, target);

    expect(findFirstRun).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: {
            in: ["queued", "leased", "running", "waiting_input", "waiting_takeover", "failed"],
          },
        }),
      }),
    );
    expect(snapshot.run).toBeNull();
    expect(findManyEvents).not.toHaveBeenCalled();
  });
  it("returns a group's latest failed run so a refresh keeps its error", async () => {
    const run = {
      id: "run-failed",
      botId: "bot-2",
      threadId: "thread-1",
      taskId: "task-1",
      status: "failed",
      trigger: "user",
      modelProvider: "openrouter",
      modelId: "openrouter/unknown",
      error: "member exploded",
      startedAt: null,
      completedAt: new Date("2026-08-23T00:00:01.000Z"),
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const findManyRuns = groupRunFindMany({ terminals: [run] });
    const snapshot = await threadSnapshot({ prisma: groupPrisma(findManyRuns) }, groupTarget());

    expect(findManyRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          threadId: "thread-1",
          trigger: { not: "bot_message" },
          status: { in: ["failed", "completed", "cancelled"] },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: 50,
      }),
    );
    expect(findManyRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          threadId: "thread-1",
          status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
          OR: [
            { trigger: { not: "bot_message" } },
            { status: { in: ["waiting_input", "waiting_takeover"] } },
          ],
        },
      }),
    );
    expect(snapshot.run).toEqual(
      expect.objectContaining({ id: "run-failed", status: "failed", error: "member exploded" }),
    );
    expect(snapshot.activeRuns).toEqual([]);
  });

  it("omits peer bot_message runs from group activeRuns and displayed terminal run", async () => {
    const peerActive = {
      id: "run-peer-active",
      botId: "bot-a",
      threadId: "thread-1",
      taskId: "task-peer",
      status: "running",
      trigger: "bot_message",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:05.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:05.000Z"),
    };
    const peerFailed = {
      id: "run-peer-failed",
      botId: "bot-b",
      threadId: "thread-1",
      taskId: "task-peer-fail",
      status: "failed",
      trigger: "bot_message",
      modelProvider: null,
      modelId: null,
      error: "peer exploded",
      startedAt: new Date("2026-08-23T00:00:01.000Z"),
      completedAt: new Date("2026-08-23T00:00:02.000Z"),
      createdAt: new Date("2026-08-23T00:00:01.000Z"),
    };
    const findManyRuns = groupRunFindMany({
      active: [peerActive],
      terminals: [peerFailed],
    });
    const snapshot = await threadSnapshot({ prisma: groupPrisma(findManyRuns) }, groupTarget());

    expect(snapshot.activeRuns).toEqual([]);
    expect(snapshot.run).toBeNull();
    expect(findManyRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { trigger: { not: "bot_message" } },
            { status: { in: ["waiting_input", "waiting_takeover"] } },
          ],
          status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
        }),
      }),
    );
    expect(findManyRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          trigger: { not: "bot_message" },
          status: { in: ["failed", "completed", "cancelled"] },
        }),
      }),
    );
  });

  it("includes waiting peer bot_message runs in group activeRuns", async () => {
    const peerWaiting = {
      id: "run-peer-waiting",
      botId: "bot-a",
      threadId: "thread-1",
      taskId: "task-peer",
      status: "waiting_input",
      trigger: "bot_message",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:05.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:05.000Z"),
    };
    const findManyRuns = groupRunFindMany({ active: [peerWaiting] });
    const snapshot = await threadSnapshot({ prisma: groupPrisma(findManyRuns) }, groupTarget());

    expect(snapshot.activeRuns).toEqual([
      expect.objectContaining({ id: "run-peer-waiting", status: "waiting_input" }),
    ]);
  });

  it("keeps a waiting peer ask as the primary run even when a newer busy run exists", async () => {
    // Real DB order is createdAt desc, so the newer busy run for bot-b comes
    // first here, ahead of the older waiting peer run for bot-a.
    const newerBusy = {
      id: "run-newer-busy",
      botId: "bot-b",
      threadId: "thread-1",
      taskId: "task-busy",
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:10.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:10.000Z"),
    };
    const olderWaiting = {
      id: "run-older-waiting",
      botId: "bot-a",
      threadId: "thread-1",
      taskId: "task-peer",
      status: "waiting_input",
      trigger: "bot_message",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:05.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:05.000Z"),
    };
    const findManyRuns = groupRunFindMany({ active: [newerBusy, olderWaiting] });
    const snapshot = await threadSnapshot({ prisma: groupPrisma(findManyRuns) }, groupTarget());

    expect(snapshot.run).toEqual(expect.objectContaining({ id: "run-older-waiting" }));
    // activeRuns is unaffected by which one is chosen as primary.
    expect(snapshot.activeRuns.map((run) => run.id)).toEqual([
      "run-newer-busy",
      "run-older-waiting",
    ]);
  });

  it("does not revive an older group failure after a newer run completed", async () => {
    const failed = {
      id: "run-old-failed",
      botId: "bot-2",
      threadId: "thread-1",
      taskId: "task-1",
      status: "failed",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: "old failure",
      startedAt: null,
      completedAt: new Date("2026-08-23T00:00:01.000Z"),
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const completed = {
      id: "run-newer-completed",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-2",
      status: "completed",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:02.000Z"),
      completedAt: new Date("2026-08-23T00:00:04.000Z"),
      createdAt: new Date("2026-08-23T00:00:02.000Z"),
    };
    const snapshot = await threadSnapshot(
      { prisma: groupPrisma(groupRunFindMany({ terminals: [completed, failed] })) },
      groupTarget(),
    );

    expect(snapshot.run).toBeNull();
    expect(snapshot.activeRuns).toEqual([]);
  });

  it("does not revive a failure when a newer cancelled run has null completedAt", async () => {
    const failed = {
      id: "run-old-failed",
      botId: "bot-2",
      threadId: "thread-1",
      taskId: "task-1",
      status: "failed",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: "old failure",
      startedAt: null,
      completedAt: new Date("2026-08-23T00:00:01.000Z"),
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const cancelled = {
      id: "run-newer-cancelled",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-2",
      status: "cancelled",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:02.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:03.000Z"),
    };
    const snapshot = await threadSnapshot(
      { prisma: groupPrisma(groupRunFindMany({ terminals: [cancelled, failed] })) },
      groupTarget(),
    );

    expect(snapshot.run).toBeNull();
  });

  it("prefers a timestamped terminal over an older failure with null completedAt", async () => {
    const failed = {
      id: "run-old-failed",
      botId: "bot-2",
      threadId: "thread-1",
      taskId: "task-1",
      status: "failed",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: "old failure",
      startedAt: null,
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const completed = {
      id: "run-completed",
      botId: "bot-1",
      threadId: "thread-1",
      taskId: "task-2",
      status: "completed",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:02.000Z"),
      completedAt: new Date("2026-08-23T00:00:04.000Z"),
      createdAt: new Date("2026-08-23T00:00:02.000Z"),
    };
    const snapshot = await threadSnapshot(
      { prisma: groupPrisma(groupRunFindMany({ terminals: [failed, completed] })) },
      groupTarget(),
    );

    expect(snapshot.run).toBeNull();
  });

  it("clamps a long persisted group failure error on refresh", async () => {
    const longError = "x".repeat(400);
    const run = {
      id: "run-failed",
      botId: "bot-2",
      threadId: "thread-1",
      taskId: "task-1",
      status: "failed",
      trigger: "user",
      modelProvider: "openrouter",
      modelId: "openrouter/unknown",
      error: longError,
      startedAt: null,
      completedAt: new Date("2026-08-23T00:00:01.000Z"),
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const snapshot = await threadSnapshot(
      { prisma: groupPrisma(groupRunFindMany({ terminals: [run] })) },
      groupTarget(),
    );

    expect(snapshot.run).toEqual(
      expect.objectContaining({
        id: "run-failed",
        status: "failed",
        error: `${"x".repeat(300)}…`,
      }),
    );
  });

  it("keeps a concurrent member failure in run while another member is still active", async () => {
    const active = {
      id: "run-active",
      botId: "bot-a",
      threadId: "thread-1",
      taskId: "task-a",
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:00.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
    };
    const failed = {
      id: "run-failed",
      botId: "bot-b",
      threadId: "thread-1",
      taskId: "task-b",
      status: "failed",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: "member exploded",
      startedAt: new Date("2026-08-23T00:00:01.000Z"),
      completedAt: new Date("2026-08-23T00:00:02.000Z"),
      createdAt: new Date("2026-08-23T00:00:01.000Z"),
    };
    const snapshot = await threadSnapshot(
      { prisma: groupPrisma(groupRunFindMany({ active: [active], terminals: [failed] })) },
      groupTarget(),
    );

    expect(snapshot.run).toEqual(
      expect.objectContaining({ id: "run-failed", status: "failed", error: "member exploded" }),
    );
    expect(snapshot.activeRuns).toEqual([
      expect.objectContaining({ id: "run-active", status: "running" }),
    ]);
  });

  it("keeps a failure on refresh when another member starts after it", async () => {
    const lateActive = {
      id: "run-late",
      botId: "bot-a",
      threadId: "thread-1",
      taskId: "task-a",
      status: "running",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: null,
      startedAt: new Date("2026-08-23T00:00:03.000Z"),
      completedAt: null,
      createdAt: new Date("2026-08-23T00:00:03.000Z"),
    };
    const failed = {
      id: "run-failed",
      botId: "bot-b",
      threadId: "thread-1",
      taskId: "task-b",
      status: "failed",
      trigger: "user",
      modelProvider: null,
      modelId: null,
      error: "member exploded",
      startedAt: new Date("2026-08-23T00:00:01.000Z"),
      completedAt: new Date("2026-08-23T00:00:02.000Z"),
      createdAt: new Date("2026-08-23T00:00:01.000Z"),
    };
    const snapshot = await threadSnapshot(
      {
        prisma: groupPrisma(groupRunFindMany({ active: [lateActive], terminals: [failed] })),
      },
      groupTarget(),
    );

    expect(snapshot.run).toEqual(
      expect.objectContaining({ id: "run-failed", status: "failed", error: "member exploded" }),
    );
    expect(snapshot.activeRuns).toEqual([
      expect.objectContaining({ id: "run-late", status: "running" }),
    ]);
  });
});

function savedMessage(id: string, seq: number, role: "user" | "bot", text: string) {
  return {
    id,
    threadId: "thread-1",
    seq,
    role,
    blocks: [{ kind: "text", text }],
    botId: null,
    replyToMessageId: null,
    replyQuote: null,
    runId: null,
    createdAt: new Date(Date.UTC(2026, 8, 28, 14, 28, seq)),
    feedback: [],
  };
}

function progressEvent(runId: string, botId: string, seq: number, text: string) {
  return {
    id: `event-${seq}`,
    threadId: "thread-1",
    botId,
    seq,
    type: "thread.progress",
    runId,
    payload: { text, streaming: true },
    createdAt: new Date(Date.UTC(2026, 8, 28, 14, 29, seq)),
  };
}

function isTerminalRunQuery(where: { status?: { in?: string[] } } | undefined) {
  const statuses = where?.status?.in;
  return Array.isArray(statuses) && statuses.includes("failed") && statuses.includes("completed");
}

function matchesPeerActiveFilter(
  row: { trigger?: string; status?: string },
  where:
    | {
        trigger?: { not?: string };
        OR?: Array<{ trigger?: { not?: string }; status?: { in?: string[] } }>;
      }
    | undefined,
) {
  if (where?.trigger?.not === "bot_message") return row.trigger !== "bot_message";
  if (!where?.OR) return true;
  return where.OR.some((clause) => {
    if (clause.trigger?.not === "bot_message") return row.trigger !== "bot_message";
    if (clause.status?.in) return clause.status.in.includes(row.status ?? "");
    return false;
  });
}

/** The run table of a chat with one bot: its headline queries and its list of active runs. */
function botRuns(rows: Parameters<typeof botRunFindFirst>[0]) {
  return {
    findFirst: botRunFindFirst(rows),
    findMany: vi.fn().mockImplementation(async (args: { where: { status?: { in: string[] } } }) =>
      rows
        .filter((row) => args.where.status?.in.includes(row.status))
        .filter((row) => row.trigger !== "bot_message" || row.status.startsWith("waiting_"))
        .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0)),
    ),
  };
}

function botRunFindFirst(
  rows: Array<{
    id: string;
    status: string;
    trigger?: string;
    createdAt?: Date;
  }>,
) {
  return vi.fn().mockImplementation(
    async (args: {
      where?: {
        status?: { in?: string[] };
        trigger?: { not?: string };
      };
      select?: { id?: boolean };
    }) => {
      const statuses = args.where?.status?.in;
      const matched = rows
        .filter((row) => !statuses || statuses.includes(row.status))
        .filter((row) =>
          args.where?.trigger?.not === "bot_message" ? row.trigger !== "bot_message" : true,
        )
        .sort((a, b) => {
          const byCreated = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
          return byCreated !== 0 ? byCreated : b.id.localeCompare(a.id);
        });
      const row = matched[0] ?? null;
      if (!row) return null;
      return args.select?.id ? { id: row.id } : row;
    },
  );
}

function groupRunFindMany(input: { active?: unknown[]; terminals?: unknown[] }) {
  return vi.fn().mockImplementation(
    async (args: {
      where?: {
        status?: { in?: string[] };
        trigger?: { not?: string };
        OR?: Array<{ trigger?: { not?: string }; status?: { in?: string[] } }>;
      };
    }) => {
      const rows = isTerminalRunQuery(args.where) ? (input.terminals ?? []) : (input.active ?? []);
      return rows.filter((row) =>
        matchesPeerActiveFilter(row as { trigger?: string; status?: string }, args.where),
      );
    },
  );
}

function groupPrisma(findManyRuns: ReturnType<typeof groupRunFindMany>) {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
    message: { findMany: vi.fn().mockResolvedValue([]) },
    event: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    run: { findMany: findManyRuns },
  };
  return {
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  } as unknown as PrismaClient;
}

function groupTarget() {
  return {
    kind: "group",
    groupId: "group-1",
    groupName: "Group",
    members: [],
    threadId: "thread-1",
  } as unknown as ThreadTarget;
}

describe("sendThreadMessage", () => {
  let trace: ReturnType<typeof startScoreboardTrace> | undefined;
  afterEach(() => {
    trace?.stop();
    trace = undefined;
  });
  it("stores Board identity and close permission on a newly queued run before enqueue", async () => {
    trace = startScoreboardTrace();
    const tx = {
      thread: { update: vi.fn(async () => ({ nextMessageSeq: 1, nextEventSeq: 1 })) },
      message: {
        create: vi.fn(async () => ({
          id: "message",
          seq: 1,
          threadId: "thread",
          blocks: [{ kind: "text", text: "Board task" }],
          createdAt: new Date(),
        })),
        update: vi.fn(),
      },
      run: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => ({ status: "queued", startedAt: null })),
        create: vi.fn(async () => ({
          id: "run",
          taskId: "task",
          status: "queued",
          sourceMessageId: "message",
        })),
      },
      task: { create: vi.fn(async () => ({ id: "task" })) },
      event: { create: vi.fn(async () => ({ id: "event", seq: 1, createdAt: new Date() })) },
    };
    const prisma = {
      message: { findUnique: vi.fn(async () => null) },
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    } as unknown as PrismaClient;
    const enqueue = vi.fn(async () => {
      expect(trace!.snapshot().points.map((p) => p.boundary)).toEqual([
        "admission.started",
        "admission.committed",
      ]);
      expect(tx.run.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          boardWorkspaceId: "workspace",
          boardItemId: "board-a",
          boardCloseWhenDone: false,
        }),
      });
    });
    await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn(async () => undefined) } as never,
        jobs: { enqueue } as never,
      },
      { userId: "owner", spaceId: "space" } as Actor,
      { kind: "bot", botId: "builder", threadId: "thread" } as ThreadTarget,
      {
        text: "Board task",
        clientNonce: "board-click",
        board: { workspaceId: "workspace", itemId: "board-a", closeWhenDone: false },
      },
    );
    expect(enqueue).toHaveBeenCalled();
  });
  it("answers a waiting question with a free-text chat message", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: 2 } : { nextEventSeq: 3 },
        ),
      },
      message: {
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "Paris" }],
          botId: null,
          replyToMessageId: null,
          runId: null,
          createdAt: new Date(),
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "ask-1",
            blocks: [{ kind: "ask", text: "Which city should I use?", status: "pending" }],
          },
        ]),
        findFirst: vi.fn().mockResolvedValue({
          id: "ask-1",
          blocks: [{ kind: "ask", text: "Which city should I use?", status: "pending" }],
        }),
        update: vi.fn(),
      },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ id: "run-waiting", taskId: "task-1", status: "waiting_input" }]),
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "user-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
      },
      steeringMessage: { create: vi.fn() },
      event: { create: vi.fn().mockResolvedValue({ seq: 2, threadId: "thread-1" }) },
      task: { create: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;
    const enqueue = vi.fn().mockResolvedValue(undefined);

    await expect(
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
          jobs: { enqueue } as never,
        },
        actor,
        target,
        {
          text: "Paris",
          clientNonce: "nonce-ask",
        },
      ),
    ).resolves.toMatchObject({
      runId: "run-waiting",
      taskId: "task-1",
      seq: 1,
      runIds: ["run-waiting"],
    });
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { runs: { some: { id: "run-waiting" } } },
      data: { prompt: "Paris" },
    });
    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "waiting_input" }),
        data: { status: "queued", turnCheckpoint: null },
      }),
    );
    expect(tx.steeringMessage.create).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ name: "run.continue" }));
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "thread.message.created",
        payload: expect.objectContaining({ runIds: ["run-waiting"] }),
      }),
    });
  });

  it("continues every waiting run a free-text answer satisfies", async () => {
    const waitingAsk = {
      id: "ask-1",
      blocks: [{ kind: "ask", text: "Which city should I use?", status: "pending" }],
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: 2 } : { nextEventSeq: 3 },
        ),
      },
      message: {
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "Paris" }],
          botId: null,
          replyToMessageId: null,
          runId: null,
          createdAt: new Date(),
        }),
        findMany: vi.fn().mockResolvedValue([waitingAsk]),
        findFirst: vi.fn().mockResolvedValue(waitingAsk),
        update: vi.fn(),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([
          { id: "run-waiting-1", taskId: "task-1", status: "waiting_input" },
          { id: "run-waiting-2", taskId: "task-2", status: "waiting_input" },
        ]),
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "user-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
      },
      steeringMessage: { create: vi.fn() },
      event: { create: vi.fn().mockResolvedValue({ seq: 2, threadId: "thread-1" }) },
      task: { create: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;
    const enqueue = vi.fn().mockResolvedValue(undefined);

    await expect(
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
          jobs: { enqueue } as never,
        },
        actor,
        target,
        {
          text: "Paris",
          clientNonce: "nonce-ask-multi",
        },
      ),
    ).resolves.toMatchObject({
      runId: "run-waiting-1",
      taskId: "task-1",
      seq: 1,
      runIds: ["run-waiting-1", "run-waiting-2"],
    });
    expect(tx.run.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "thread.message.created",
        payload: expect.objectContaining({ runIds: ["run-waiting-1", "run-waiting-2"] }),
      }),
    });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-waiting-1" } }),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-waiting-2" } }),
    );
  });

  it("replays every answered waiting run from a free-text send receipt", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          id: "msg-1",
          seq: 4,
          runId: "run-waiting-1",
          sourceRuns: [],
        }),
      },
      event: {
        findFirst: vi.fn(async ({ select }: { select?: { seq?: boolean } }) =>
          select?.seq
            ? { seq: 9 }
            : {
                payload: {
                  messageId: "msg-1",
                  role: "user",
                  runIds: ["run-waiting-1", "run-waiting-2"],
                },
              },
        ),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([
          { id: "run-waiting-1", taskId: "task-1", status: "queued" },
          { id: "run-waiting-2", taskId: "task-2", status: "queued" },
        ]),
        findUnique: vi.fn().mockResolvedValue({
          id: "run-waiting-1",
          taskId: "task-1",
          status: "queued",
        }),
      },
      $transaction: vi.fn(),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;

    await expect(
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
          jobs: { enqueue } as never,
        },
        actor,
        target,
        {
          text: "Paris",
          clientNonce: "nonce-ask-replay",
        },
      ),
    ).resolves.toMatchObject({
      runId: "run-waiting-1",
      taskId: "task-1",
      seq: 4,
      runIds: ["run-waiting-1", "run-waiting-2"],
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.run.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["run-waiting-1", "run-waiting-2"] } },
    });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-waiting-1" } }),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-waiting-2" } }),
    );
  });

  it("continues every waiting run for a group bot after free-text answers", async () => {
    const waitingAsk = {
      id: "ask-1",
      blocks: [{ kind: "ask", text: "Which city should I use?", status: "pending" }],
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: 2 } : { nextEventSeq: 3 },
        ),
      },
      message: {
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "Paris" }],
          botId: null,
          replyToMessageId: null,
          runId: null,
          createdAt: new Date(),
        }),
        findMany: vi.fn().mockResolvedValue([waitingAsk]),
        findFirst: vi.fn().mockResolvedValue(waitingAsk),
        update: vi.fn(),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([
          { id: "run-waiting-1", taskId: "task-1", botId: "bot-a", status: "waiting_input" },
          { id: "run-waiting-2", taskId: "task-2", botId: "bot-a", status: "waiting_input" },
        ]),
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-a", userId: "user-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
        create: vi.fn(),
      },
      steeringMessage: { create: vi.fn() },
      event: { create: vi.fn().mockResolvedValue({ seq: 2, threadId: "thread-1" }) },
      task: { create: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      space: { findUnique: vi.fn().mockResolvedValue(null) },
      chatGroup: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue({
          id: "group-1",
          members: [
            { bot: { id: "bot-a", name: "Alpha", color: null } },
            { bot: { id: "bot-b", name: "Beta", color: null } },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "group-1" }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-a", "bot-b"],
    } satisfies ThreadTarget;
    const enqueue = vi.fn().mockResolvedValue(undefined);

    await expect(
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
          jobs: { enqueue } as never,
        },
        actor,
        target,
        {
          text: "Paris",
          clientNonce: "nonce-ask-group-multi",
        },
      ),
    ).resolves.toMatchObject({
      runId: "run-waiting-1",
      taskId: "task-1",
      seq: 1,
      runIds: ["run-waiting-1", "run-waiting-2"],
    });
    expect(tx.run.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "thread.message.created",
        payload: expect.objectContaining({ runIds: ["run-waiting-1", "run-waiting-2"] }),
      }),
    });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-waiting-1" } }),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-waiting-2" } }),
    );
  });

  it("still requires the card for a pending approval ask", async () => {
    const tx = {
      thread: {
        update: vi.fn().mockResolvedValue({ nextMessageSeq: 2 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "allow" }],
          botId: null,
          replyToMessageId: null,
          runId: null,
          createdAt: new Date(),
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "ask-1",
            blocks: [
              {
                kind: "ask",
                approvalEffectId: "effect-1",
                text: "Review before writing",
                status: "pending",
                actions: [
                  { id: "allow", label: "Allow once" },
                  { id: "deny", label: "Deny" },
                ],
              },
            ],
          },
        ]),
        update: vi.fn(),
      },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ id: "run-waiting", taskId: "task-1", status: "waiting_input" }]),
      },
      steeringMessage: { create: vi.fn() },
      event: { create: vi.fn() },
      task: { create: vi.fn() },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;

    await expect(
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn() } as never,
          jobs: { enqueue: vi.fn() } as never,
        },
        actor,
        target,
        {
          text: "allow",
          clientNonce: "nonce-1",
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Answer the bot's question first, then send your message.",
    });
    expect(tx.steeringMessage.create).not.toHaveBeenCalled();
  });

  function steeringSend(status: "queued" | "waiting_takeover") {
    const tx = {
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 2 })
          .mockResolvedValueOnce({ nextEventSeq: 3 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "skip that" }],
          botId: null,
          replyToMessageId: null,
          runId: null,
          createdAt: new Date(),
        }),
        update: vi.fn(),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([{ id: "run-waiting", taskId: "task-1", status }]),
        findUnique: vi.fn().mockResolvedValue({
          status,
          startedAt: status === "queued" ? null : new Date(),
        }),
      },
      steeringMessage: { create: vi.fn() },
      event: { create: vi.fn().mockResolvedValue({ seq: 2 }) },
      task: { create: vi.fn() },
    };
    const findPending = vi.fn().mockResolvedValue({ id: "steering-1" });
    const prisma = {
      steeringMessage: { findFirst: findPending },
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;
    const enqueue = vi.fn().mockResolvedValue(undefined);

    const send = () =>
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
          jobs: { enqueue } as never,
        },
        actor,
        target,
        {
          text: "skip that",
          clientNonce: "nonce-takeover",
        },
      );
    return { tx, enqueue, findPending, send };
  }

  const steeringResult = {
    kind: "work",
    runId: "run-waiting",
    taskId: "task-1",
    seq: 1,
    runIds: ["run-waiting"],
  };

  it("steers a waiting-takeover run instead of refusing the message", async () => {
    trace = startScoreboardTrace();
    const { tx, enqueue, send } = steeringSend("waiting_takeover");
    await expect(send()).resolves.toEqual(steeringResult);
    expect(tx.steeringMessage.create).toHaveBeenCalledWith({
      data: {
        messageId: "msg-1",
        botId: "bot-1",
        userId: "user-1",
        runId: "run-waiting",
      },
    });
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ name: "run.continue" }));
    expect(trace.snapshot().points).toEqual([]);
  });

  it("adds the message to the run at work while a webhook waits for its card", async () => {
    const { tx, send } = steeringSend("queued");
    tx.run.findMany.mockResolvedValue([
      { id: "run-webhook", taskId: "task-2", status: "waiting_input", trigger: "webhook" },
      { id: "run-working", taskId: "task-1", status: "running", trigger: "user" },
    ]);
    await expect(send()).resolves.toMatchObject({ runId: "run-working" });
    expect(tx.steeringMessage.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ runId: "run-working" }),
    });
  });

  describe("rejected steering wakes", () => {
    const job = {
      name: "run.continue",
      payload: { runId: "run-waiting" },
      replaceKey: "run:run-waiting",
    };
    const retry = { ...job, preserveRunAt: true };

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it("returns the saved reply before retrying the wake of a held run", async () => {
      const { tx, enqueue, send } = steeringSend("waiting_takeover");
      const log = vi.spyOn(getLogger(), "error");
      enqueue.mockRejectedValueOnce(new Error("queue unavailable"));

      await expect(send()).resolves.toEqual(steeringResult);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(job);
      await vi.advanceTimersByTimeAsync(249);
      expect(enqueue).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(enqueue).toHaveBeenNthCalledWith(2, retry);
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(tx.steeringMessage.create).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("leaves a queued run's missed wake to the sweep, which keeps a provider retry time", async () => {
      const { enqueue, send } = steeringSend("queued");
      const log = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
      const error = new Error("queue unavailable");
      enqueue.mockRejectedValueOnce(error);

      await expect(send()).resolves.toEqual(steeringResult);
      expect(log).toHaveBeenCalledExactlyOnceWith("thread send enqueue", error);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(job);
    });

    it("stops after two rejected retries and logs only the final failure", async () => {
      const { enqueue, send } = steeringSend("waiting_takeover");
      const log = vi.spyOn(getLogger(), "error");
      const lastError = new Error("still unavailable");
      enqueue
        .mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(new Error("retry failed"))
        .mockRejectedValue(lastError);

      await expect(send()).resolves.toEqual(steeringResult);
      await vi.advanceTimersByTimeAsync(250);
      expect(enqueue).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(log).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(enqueue.mock.calls).toEqual([[job], [retry], [retry]]);
      expect(log).toHaveBeenCalledExactlyOnceWith("thread send enqueue", lastError);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("skips a stale retry when the steering message no longer needs a wake", async () => {
      const { enqueue, findPending, send } = steeringSend("waiting_takeover");
      enqueue.mockRejectedValueOnce(new Error("queue unavailable"));
      findPending.mockResolvedValue(null);

      await expect(send()).resolves.toEqual(steeringResult);
      await vi.advanceTimersByTimeAsync(250);
      expect(findPending).toHaveBeenCalledWith({
        where: {
          messageId: "msg-1",
          runId: "run-waiting",
          claimedAt: null,
          run: { status: "waiting_takeover", cancelRequestedAt: null },
        },
        select: { id: true },
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("rejects a quote excerpt without a reply target", async () => {
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    await expect(
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn() } as never,
          jobs: { enqueue: vi.fn() } as never,
        },
        actor,
        target,
        { text: "hi", replyQuote: "just this span", clientNonce: "nonce-1" },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("persists the quote excerpt alongside the reply target", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          blocks: [{ kind: "text", text: "the parent says just this span inside it" }],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: "just this span",
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      steeringMessage: { create: vi.fn() },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    const result = await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        replyToMessageId: "parent",
        replyQuote: "just this span",
        clientNonce: "nonce-1",
      },
    );

    expect(result).toMatchObject({ runId: "run-1", taskId: "task-1" });
    expect(tx.message.findFirst).toHaveBeenCalledWith({
      where: { id: "parent", threadId: "thread-1" },
      select: { id: true, blocks: true, role: true },
    });
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        replyToMessageId: "parent",
        replyQuote: "just this span",
      }),
    });
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: expect.objectContaining({ replyQuote: "just this span" }),
      }),
    });
  });

  it("drops a quote excerpt when the parent's persisted blocks are malformed", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          blocks: [null],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: null,
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      steeringMessage: { create: vi.fn() },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    const result = await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        replyToMessageId: "parent",
        replyQuote: "words the parent never said",
        clientNonce: "nonce-1",
      },
    );

    // The send still lands as a plain reply — the fabricated excerpt is dropped.
    expect(result).toMatchObject({ runId: "run-1", taskId: "task-1" });
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        replyToMessageId: "parent",
        replyQuote: undefined,
      }),
    });
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: expect.not.objectContaining({ replyQuote: expect.anything() }),
      }),
    });
  });

  it("accepts a quote excerpt that matches formatted parent text", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          // Rendered as "42% growth", stored with markdown source.
          blocks: [{ kind: "text", text: "we saw **42%** growth last week" }],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: "42% growth",
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      steeringMessage: { create: vi.fn() },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    const result = await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        replyToMessageId: "parent",
        replyQuote: "42% growth",
        clientNonce: "nonce-1",
      },
    );

    expect(result).toMatchObject({ runId: "run-1", taskId: "task-1" });
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ replyQuote: "42% growth" }),
    });
  });

  it.each([
    ["table cells", "| Name | Value |\n|:-----|------:|\n| Alice | 5 |", "Alice 5", "Alice 5"],
    ["indented code", "    2. restart()", "2. restart()", "2. restart()"],
    ["fenced code", "```text\n2. restart()\n```", "2. restart()", "2. restart()"],
    [
      "lists after code fences",
      "```text\n1. code\n```\n1. First\n2. Second",
      "First\nSecond",
      "First\nSecond",
    ],
    ["tab-indented code", "\t2. restart()", "2. restart()", "2. restart()"],
    ["three-space lists", "   1. First\n   2. Second", "First\nSecond", "First\nSecond"],
    [
      "ordered list items",
      "1. Review the diff\n2. Run the tests",
      "Review the diff Run the tests",
      "Review the diff\nRun the tests",
    ],
    [
      "parenthesized list items",
      "1) Review the diff\n2) Run the tests",
      "Review the diff\nRun the tests",
      "Review the diff\nRun the tests",
    ],
    [
      "quoted list items",
      "> 1. Review the diff\n> 2. Run the tests",
      "Review the diff\nRun the tests",
      "Review the diff\nRun the tests",
    ],
  ])(
    "derives a quote excerpt spanning rendered %s",
    async (_name, parentText, requestedQuote, expectedQuote) => {
      let messageSeq = 0;
      let eventSeq = 0;
      const tx = {
        thread: {
          update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
            data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
          ),
        },
        message: {
          findFirst: vi.fn().mockResolvedValue({
            id: "parent",
            role: "bot",
            blocks: [
              {
                kind: "text",
                text: parentText,
              },
            ],
          }),
          update: vi.fn(),
          create: vi.fn().mockResolvedValue({
            id: "msg-1",
            threadId: "thread-1",
            seq: 1,
            role: "user",
            blocks: [{ kind: "text", text: "why this?" }],
            botId: null,
            replyToMessageId: "parent",
            replyQuote: expectedQuote,
            runId: null,
            createdAt: new Date(),
          }),
        },
        run: {
          findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
          create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
        },
        task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
        event: {
          create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
        },
        steeringMessage: { create: vi.fn() },
      };
      const prisma = {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
      const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

      const result = await sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
          jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
        },
        actor,
        target,
        {
          text: "why this?",
          replyToMessageId: "parent",
          replyQuote: requestedQuote,
          clientNonce: "nonce-1",
        },
      );

      expect(result).toMatchObject({ runId: "run-1", taskId: "task-1" });
      expect(tx.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ replyQuote: expectedQuote }),
      });
      expect(tx.event.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          payload: expect.objectContaining({ replyQuote: expectedQuote }),
        }),
      });
    },
  );

  it("drops a quote excerpt that only matches after stripping punctuation", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          blocks: [
            {
              kind: "text",
              text: "C++ is fast and key:value pairs; version 1.2 and 2. items\n    2. restart()\n```text\n1. alpha\n2. beta\n```\n~~~text\n1. gamma\n2. delta\n~~~\n```text\n> ```\n1. epsilon\n2. zeta\n```\n> ```text\n> > ```\n> 1. eta\n> 2. theta\n> ```\n```text\nalpha\n---\nomega\n```\nRead [docs](https://example.test/private)\nAlice\n# 1. heading\n# 2. another heading\n\n    > 1. literal\n    > 2. another literal",
            },
          ],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: null,
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      steeringMessage: { create: vi.fn() },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    for (const replyQuote of [
      "C is fast",
      "key value pairs",
      "version 12",
      "and items",
      "3. restart()",
      "    3. restart()",
      "99. C++ is fast",
      "alpha\nbeta",
      "gamma\ndelta",
      "epsilon\nzeta",
      "eta\ntheta",
      "alpha\nomega",
      "text",
      "https://example.test/private",
      "alice",
      "heading\nanother heading",
      "literal\nanother literal",
    ]) {
      await sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
          jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
        },
        actor,
        target,
        { text: "why this?", replyToMessageId: "parent", replyQuote },
      );
    }

    for (const call of tx.message.create.mock.calls) {
      expect(call[0].data.replyQuote).toBeUndefined();
    }
  });

  it("persists the quote excerpt on a group send", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          blocks: [{ kind: "text", text: "the parent says just this span inside it" }],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: "just this span",
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi
          .fn()
          .mockResolvedValue({ id: "run-1", taskId: "task-1", botId: "bot-a", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      steeringMessage: { create: vi.fn() },
      space: { findUnique: vi.fn().mockResolvedValue(null) },
      chatGroup: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue({
          id: "group-1",
          members: [
            { bot: { id: "bot-a", name: "Alpha", color: null } },
            { bot: { id: "bot-b", name: "Beta", color: null } },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "group-1" }),
      },
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-a", "bot-b"],
    } satisfies ThreadTarget;

    const result = await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        replyToMessageId: "parent",
        replyQuote: "just this span",
        clientNonce: "nonce-1",
      },
    );

    expect(result).toMatchObject({ runId: "run-1", taskId: "task-1" });
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        replyToMessageId: "parent",
        replyQuote: "just this span",
      }),
    });
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: expect.objectContaining({ replyQuote: "just this span" }),
      }),
    });
  });

  it("routes a group send that starts by addressing a member by name via the mention rule", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [],
          botId: null,
          replyToMessageId: null,
          replyQuote: null,
          runId: null,
          createdAt: new Date(),
        }),
        update: vi.fn(),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({
          id: "run-1",
          taskId: "task-1",
          botId: "bot-chief",
          status: "queued",
        }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      steeringMessage: { create: vi.fn() },
      space: { findUnique: vi.fn().mockResolvedValue(null) },
      chatGroup: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue({
          id: "group-1",
          members: [
            { bot: { id: "bot-chief", name: "Chief", color: null } },
            { bot: { id: "bot-scout", name: "Scout", color: null } },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "group-1" }),
      },
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-chief", "bot-scout"],
    } satisfies ThreadTarget;
    const deps = {
      prisma,
      events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
      jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
    };

    await sendThreadMessage(deps, actor, target, { text: "Chief, did rad do it?" });
    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ botId: "bot-chief", routingRule: "mention" }),
    });

    tx.run.create.mockClear();
    await sendThreadMessage(deps, actor, target, { text: "so chief, did rad do it?" });
    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ botId: "bot-chief", routingRule: "mention" }),
    });

    tx.run.create.mockClear();
    await sendThreadMessage(deps, actor, target, { text: "Chief and Scout, status?" });
    expect(tx.run.create).toHaveBeenCalledTimes(2);
    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ botId: "bot-chief", routingRule: "mention" }),
    });
    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ botId: "bot-scout", routingRule: "mention" }),
    });
  });

  it("keeps last-active routing for a name used mid-sentence as a subject", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [],
          botId: null,
          replyToMessageId: null,
          replyQuote: null,
          runId: null,
          createdAt: new Date(),
        }),
        update: vi.fn(),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-scout" }),
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({
          id: "run-1",
          taskId: "task-1",
          botId: "bot-scout",
          status: "queued",
        }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      steeringMessage: { create: vi.fn() },
      space: { findUnique: vi.fn().mockResolvedValue(null) },
      chatGroup: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue({
          id: "group-1",
          members: [
            { bot: { id: "bot-chief", name: "Chief", color: null } },
            { bot: { id: "bot-scout", name: "Scout", color: null } },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "group-1" }),
      },
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-chief", "bot-scout"],
    } satisfies ThreadTarget;
    const deps = {
      prisma,
      events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
      jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
    };

    await sendThreadMessage(deps, actor, target, { text: "ask chief why this happened" });
    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ botId: "bot-scout", routingRule: "last-active-thread" }),
    });

    tx.run.create.mockClear();
    await sendThreadMessage(deps, actor, target, { text: "Scout said Chief was wrong" });
    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ botId: "bot-scout", routingRule: "last-active-thread" }),
    });
  });
});

describe("group routing", () => {
  const members = [
    { bot: { id: "bot-a", name: "Chief", color: null } },
    { bot: { id: "bot-b", name: "Beta", color: null } },
    { bot: { id: "bot-c", name: "Gamma", color: null } },
  ];

  async function routedRuns(input: {
    text: string;
    replyToMessageId?: string;
    mentions?: string[];
  }) {
    let messageSeq = 0;
    let eventSeq = 0;
    const runCreate = vi.fn(async ({ data }: { data: { botId: string } }) => ({
      id: `run-${data.botId}`,
      taskId: `task-${data.botId}`,
      botId: data.botId,
      status: "queued",
    }));
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "gamma-note",
          role: "bot",
          botId: "bot-c",
          blocks: [{ kind: "text", text: "Gamma's note" }],
        }),
        update: vi.fn(),
        create: vi.fn(
          async ({ data }: { data: { threadId: string; blocks: unknown; botId?: string } }) => ({
            id: `msg-${messageSeq}`,
            seq: messageSeq,
            threadId: data.threadId,
            blocks: data.blocks,
            botId: data.botId,
            createdAt: new Date(),
          }),
        ),
      },
      run: {
        // Beta ran last in this room.
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-b" }),
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: runCreate,
      },
      task: {
        create: vi.fn(async ({ data }: { data: { botId: string } }) => ({
          id: `task-${data.botId}`,
        })),
      },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      steeringMessage: { create: vi.fn() },
      chiefPlan: { create: vi.fn().mockResolvedValue({ id: "plan", revision: 1 }) },
      chiefAssignment: { upsert: vi.fn() },
      bot: { findMany: vi.fn(async () => []) },
      mcpServer: { findMany: vi.fn(async () => []) },
      computerExecutionLease: { findMany: vi.fn(async () => []) },
      botBrief: { findMany: vi.fn(async () => []) },
      space: { findUnique: vi.fn().mockResolvedValue({ coordinatorBotId: "bot-c" }) },
      chatGroup: {
        findUnique: vi.fn().mockResolvedValue({ coordinatorBotId: "bot-a" }),
        findFirst: vi.fn().mockResolvedValue({ id: "group-1", members }),
        update: vi.fn().mockResolvedValue({ id: "group-1" }),
      },
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      { spaceId: "workspace-1", userId: "user-1" } as Actor,
      {
        kind: "group",
        groupId: "group-1",
        groupName: "Room",
        threadId: "thread-1",
        members: [],
        memberBotIds: members.map((member) => member.bot.id),
      },
      { ...input, clientNonce: "nonce-1" },
    );
    return runCreate.mock.calls.map(([call]) => [
      call.data.botId,
      (call.data as { routingRule?: string }).routingRule,
    ]);
  }

  it("keeps explicit mentions and replies ahead of the coordinator", async () => {
    await expect(routedRuns({ text: "@Beta tell everyone the plan" })).resolves.toEqual([
      ["bot-b", "mention"],
    ]);
    await expect(routedRuns({ text: "Who is on it?", mentions: ["bot-c"] })).resolves.toEqual([
      ["bot-c", "mention"],
    ]);
    await expect(routedRuns({ text: "@Beta @Gamma compare notes" })).resolves.toEqual([
      ["bot-b", "mention"],
      ["bot-c", "mention"],
    ]);
    await expect(routedRuns({ text: "@everyone introduce yourselves" })).resolves.toEqual([
      ["bot-a", "mention"],
      ["bot-b", "mention"],
      ["bot-c", "mention"],
    ]);
    await expect(
      routedRuns({ text: "Can you expand on this?", replyToMessageId: "gamma-note" }),
    ).resolves.toEqual([["bot-c", "reply"]]);
  });

  it("sends an un-addressed request to the coordinator alone, without reading prose as mentions", async () => {
    for (const text of [
      "tell the bots to introduce each other, do not mention individually",
      "what is the status",
      "everyone introduce yourselves",
      "Each member, reply with your model.",
    ])
      await expect(routedRuns({ text })).resolves.toEqual([["bot-a", "group-coordinator"]]);
  });
});

describe("stopThreadRuns", () => {
  it("snapshots every lease when group members share a team computer", async () => {
    const releaseScreen = vi.fn().mockResolvedValue(undefined);
    const execute = vi.fn(async function* () {
      yield { type: "exit", code: 0 };
    });
    const transaction = {
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: "cancel-event",
          ...data,
        })),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 1 }) },
      $queryRaw: vi.fn(),
      run: {
        updateManyAndReturn: vi.fn().mockResolvedValue([
          { id: "run-a", botId: "bot-a" },
          { id: "run-b", botId: "bot-b" },
        ]),
      },
      steeringMessage: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computer: {
        // Production team ownership is lease-only: Computer.executionRunId stays null.
        findMany: vi
          .fn()
          .mockImplementation(
            async ({
              where,
              select,
            }: {
              where: { OR?: unknown[] };
              select: Record<string, boolean>;
            }) => {
              expect(select).toMatchObject({
                connectionId: true,
                imageProfile: true,
                networkEgress: true,
              });
              expect(where.OR).toEqual(
                expect.arrayContaining([
                  { id: { in: ["computer-db-team"] } },
                  { executionRunId: { in: ["run-a", "run-b"] } },
                ]),
              );
              return [
                {
                  id: "computer-db-team",
                  homeKey: "home-team",
                  kind: "desktop",
                  connectionId: "saved-container",
                  providerRef: "computer-team",
                  executionBotId: null,
                  executionRunId: null,
                },
              ];
            },
          ),
      },
      computerExecutionLease: {
        findMany: vi.fn().mockResolvedValue([
          { computerId: "computer-db-team", botId: "bot-a", runId: "run-a", fence: 2 },
          { computerId: "computer-db-team", botId: "bot-b", runId: "run-b", fence: 4 },
        ]),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      // Simulate workers clearing leases / execution columns as soon as the
      // transaction commits. A post-commit lookup would now miss both sandboxes.
      computer: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      computerExecutionLease: {
        updateMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
      event: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
    } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Test group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-a", "bot-b"],
    } satisfies ThreadTarget;

    await stopThreadRuns(
      { prisma, sandbox: { releaseScreen, execute } as unknown as SandboxProvider },
      actor,
      target,
    );

    expect(transaction.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "run.cancelled",
        runId: "run-a",
        payload: expect.objectContaining({ source: "human", reason: "stop" }),
      }),
    });
    expect(transaction.computerExecutionLease.findMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-a", "run-b"] } },
      select: { computerId: true, botId: true, runId: true, fence: true },
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team", connectionId: "saved-container" }),
      expect.objectContaining({
        argv: expect.arrayContaining(["ardurbot-cancel-run-work", "computer-db-team", "run-a"]),
      }),
      expect.objectContaining({ cancelRunWork: true, runId: "run-a", botId: "bot-a" }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        argv: expect.arrayContaining(["ardurbot-cancel-run-work", "computer-db-team", "run-b"]),
      }),
      expect.objectContaining({ cancelRunWork: true, runId: "run-b", botId: "bot-b" }),
    );
    expect(releaseScreen).toHaveBeenCalledTimes(2);
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        spaceId: "workspace-1",
        userId: "user-1",
        botId: "bot-a",
        cancelRunWork: true,
        runId: "run-a",
        screenLeaseId: "run-a:2",
      }),
    );
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        spaceId: "workspace-1",
        userId: "user-1",
        botId: "bot-b",
        cancelRunWork: true,
        runId: "run-b",
        screenLeaseId: "run-b:4",
      }),
    );
    expect(prisma.computer.findMany).not.toHaveBeenCalled();
    expect(prisma.computerExecutionLease.updateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-a", "run-b"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(prisma.computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { executionRunId: { in: ["run-a", "run-b"] } } }),
    );
  });

  it("retries a stop that Postgres aborted as a deadlock with a finishing run", async () => {
    const cancelledRun = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), {
          code: "P2034",
        }),
      )
      .mockResolvedValue([{ id: "run-a", botId: "bot-a" }]);
    const transaction = {
      $queryRaw: vi.fn(),
      run: { updateManyAndReturn: cancelledRun },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: "cancel-event",
          ...data,
        })),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 1 }) },
      steeringMessage: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computerExecutionLease: { findMany: vi.fn().mockResolvedValue([]) },
      computer: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      event: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;

    await expect(
      stopThreadRuns(
        { prisma, sandbox: {} as SandboxProvider },
        { spaceId: "workspace-1", userId: "user-1" } as Actor,
        {
          kind: "bot",
          botId: "bot-a",
          threadId: "thread-1",
          bot: { computer: null },
        } as ThreadTarget,
      ),
    ).resolves.toEqual(["run-a"]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.event.create).toHaveBeenCalledOnce();
  });

  it("marks a still-running ask member stopped on its round when the room stops", async () => {
    const storedMessage = {
      id: "ask-message",
      botId: "chief",
      blocks: [
        {
          kind: "coordination",
          nonce: "group-ask:1:ask-run:call-1",
          round: 1,
          text: "Say hello.",
          updates: [],
          members: [
            { botId: "ada", name: "Ada", outcome: "answered" },
            { botId: "cy", name: "Cy", outcome: "pending" },
          ],
        },
      ],
    };
    const messageUpdate = vi.fn(async () => ({}));
    const transaction = {
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: "cancel-event",
          ...data,
        })),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 1 }) },
      $queryRaw: vi.fn(),
      run: {
        updateManyAndReturn: vi.fn().mockResolvedValue([
          { id: "run-chief", botId: "chief", delegationId: null },
          { id: "run-cy", botId: "cy", delegationId: "delegation-cy" },
        ]),
      },
      delegation: {
        findMany: vi.fn(async () => [
          {
            id: "delegation-cy",
            actingBotId: "cy",
            actingName: "Cy",
            admissionKey: "group-ask:1:ask-run:call-1:cy",
          },
        ]),
      },
      message: {
        findUnique: vi.fn(async () => storedMessage),
        update: messageUpdate,
      },
      steeringMessage: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computer: { findMany: vi.fn().mockResolvedValue([]) },
      computerExecutionLease: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      event: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;

    await stopThreadRuns(
      { prisma, sandbox: {} as SandboxProvider },
      { spaceId: "workspace-1", userId: "user-1" } as Actor,
      {
        kind: "group",
        groupId: "group-1",
        groupName: "Test group",
        threadId: "thread-1",
        members: [],
        memberBotIds: ["chief", "ada", "cy"],
      } satisfies ThreadTarget,
    );

    const blocks = messageUpdate.mock.calls[0]?.[0].data.blocks as Array<{
      members: Array<{ botId: string; outcome: string }>;
    }>;
    // The stopped member settles on the round, so the line stops pulsing;
    // the answered member keeps its first terminal outcome.
    expect(blocks[0]?.members.find((row) => row.botId === "cy")?.outcome).toBe("stopped");
    expect(blocks[0]?.members.find((row) => row.botId === "ada")?.outcome).toBe("answered");
    expect(transaction.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: "thread.message.updated" }),
      }),
    );
  });

  it("does not tear down a stale legacy execution run when the lease owns a cancelled run", async () => {
    const releaseScreen = vi.fn().mockResolvedValue(undefined);
    const execute = vi.fn(async function* () {
      yield { type: "exit", code: 0 };
    });
    const transaction = {
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: "cancel-event",
          ...data,
        })),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 1 }) },
      $queryRaw: vi.fn(),
      run: {
        updateManyAndReturn: vi.fn().mockResolvedValue([{ id: "run-a", botId: "bot-a" }]),
      },
      steeringMessage: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computer: {
        // Selected via lease for cancelled run A, but legacy columns still name
        // unrelated live run B. Legacy teardown must not cancel/release B.
        findMany: vi.fn().mockResolvedValue([
          {
            id: "computer-db-a",
            homeKey: "home-a",
            kind: "fake",
            providerRef: "computer-a",
            executionBotId: "bot-b",
            executionRunId: "run-b",
          },
        ]),
      },
      computerExecutionLease: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { computerId: "computer-db-a", botId: "bot-a", runId: "run-a", fence: 2 },
          ]),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      computerExecutionLease: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      event: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
    } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Test group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-a", "bot-b"],
    } satisfies ThreadTarget;

    await stopThreadRuns(
      { prisma, sandbox: { releaseScreen, execute } as unknown as SandboxProvider },
      actor,
      target,
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-a" }),
      expect.objectContaining({
        argv: expect.arrayContaining(["ardurbot-cancel-run-work", "computer-db-a", "run-a"]),
      }),
      expect.objectContaining({ cancelRunWork: true, runId: "run-a", botId: "bot-a" }),
    );
    expect(execute).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        argv: expect.arrayContaining(["ardurbot-cancel-run-work", "computer-db-a", "run-b"]),
      }),
      expect.anything(),
    );
    expect(releaseScreen).toHaveBeenCalledTimes(1);
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-a" }),
      expect.objectContaining({
        botId: "bot-a",
        runId: "run-a",
        screenLeaseId: "run-a:2",
      }),
    );
    expect(releaseScreen).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runId: "run-b" }),
    );
  });
});

describe("typed feedback", () => {
  it("edits and retracts a thumbs record without creating a message, task, or run", async () => {
    let stored: Record<string, unknown> | null = null;
    const tx = {
      $queryRaw: vi.fn(),
      thread: { update: vi.fn(async () => ({ nextEventSeq: 2 })) },
      message: {
        findFirst: vi.fn(async () => ({ id: "reply", role: "bot", runId: "run", botId: "bot" })),
        create: vi.fn(),
      },
      run: { findFirst: vi.fn(async () => ({ id: "run", botId: "bot" })), create: vi.fn() },
      task: { create: vi.fn() },
      event: { create: vi.fn(async ({ data }: { data: object }) => ({ ...data, seq: 1 })) },
      learningProposal: { updateMany: vi.fn() },
      feedback: {
        findUnique: vi.fn(async () => stored),
        upsert: vi.fn(async ({ create, update }: { create: object; update: object }) => {
          stored = {
            ...(stored ?? { id: "feedback", reason: null, ...create }),
            ...update,
            updatedAt: new Date(),
          };
          return stored;
        }),
      },
    };
    const prisma = {
      $transaction: (action: (db: typeof tx) => unknown) => action(tx),
    } as unknown as PrismaClient;
    const actor = { spaceId: "space", userId: "human" } as Actor;
    const target = { kind: "bot", threadId: "thread", botId: "bot" } as ThreadTarget;
    const input = { messageId: "reply", reaction: "👎" as const, clientNonce: "feedback-retry" };
    await reactToThreadMessage({ prisma }, actor, target, input);
    await reactToThreadMessage({ prisma }, actor, target, input);
    expect(tx.feedback.upsert).toHaveBeenCalledOnce();
    await reactToThreadMessage({ prisma }, actor, target, { ...input, reason: "Use a table." });
    expect(stored).toMatchObject({
      actorId: "human",
      runId: "run",
      reason: "Use a table.",
      rating: "negative",
    });
    await reactToThreadMessage({ prisma }, actor, target, { ...input, retract: true });
    expect(stored).toMatchObject({ retractedAt: expect.any(Date) });
    expect(tx.message.create).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.run.create).not.toHaveBeenCalled();
  });
});
