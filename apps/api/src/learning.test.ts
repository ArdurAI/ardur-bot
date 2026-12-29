import type { Actor, RuntimePin } from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import { expect, it, vi } from "vitest";
import { resolveRunModelPin } from "../../../packages/adapters/src/run-model-pin.js";
import { createLearningService } from "./learning.js";

function learningDb(
  prisma: Record<string, unknown>,
  queryRaw: (...args: unknown[]) => unknown = vi.fn(async () => []),
) {
  const client: Record<string, unknown> = { ...prisma, $queryRaw: queryRaw };
  client.$transaction = async (fn: (tx: Record<string, unknown>) => Promise<unknown>) => fn(client);
  return client;
}

it("defaults to disabled, captures medium effort, and only lets a space owner configure review", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  let row: Record<string, unknown> | null = null;
  const member = vi.fn(async () => ({ role: "owner" }));
  const prisma = {
    spaceMember: { findUnique: member },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => row),
      upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => {
        row = create;
        return row;
      }),
    },
    spaceModelPreference: {
      findFirst: vi.fn(async () => ({
        credential: { id: "connection", provider: "openai-compatible" },
        modelId: "local-model",
        isDefault: true,
      })),
    },
  };
  const service = createLearningService({
    prisma: learningDb(prisma) as unknown as PrismaClient,
    jobs: {} as never,
  });
  const initial = await service.settings(actor);
  expect(initial).toMatchObject({
    enabled: false,
    destination: { modelId: "local-model", effort: "medium", credentialId: "connection" },
  });
  const configured = await service.configure(actor, { enabled: true });
  expect(configured.reviewerPin).toEqual(initial.destination);
  expect(row).toMatchObject({
    configuredBy: actor.userId,
    botDailyTokens: 30000,
    spaceDailyTokens: 150000,
  });
  prisma.spaceModelPreference.findFirst.mockResolvedValueOnce({
    credential: { id: "different", provider: "openai-compatible" },
    modelId: "other-model",
    isDefault: true,
  });
  expect((await service.settings(actor)).destination).toEqual(initial.destination);
  member.mockResolvedValueOnce({ role: "member" });
  await expect(
    service.configure(actor, { enabled: true, reviewerPin: initial.destination as RuntimePin }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(prisma.spaceLearningConfig.upsert).toHaveBeenCalledOnce();
});

it("lists scoped proposals with separate counts and opens only linked, surviving evidence", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const proposal = {
    id: "proposal",
    type: "memory",
    scope: { spaceId: "space", userId: "user", botId: "bot" },
    target: {},
    proposedContent: "Use numbered steps.",
    rationale: "Requested format",
    evidenceIds: ["evidence"],
    confidence: { label: "model estimate", value: 0.8 },
    diff: "+Use numbered steps.",
    expiresAt: "2099-01-01T00:00:00.000Z",
    status: "pending",
    evidenceWatermark: "server-only",
  };
  const row = { body: proposal, status: "pending", threadId: "thread", historyGeneration: 2 };
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "member" })) },
    bot: {
      findFirst: vi.fn(async () => ({ id: "bot" })),
      findMany: vi.fn(async () => [{ id: "bot", name: "Helper" }]),
    },
    learningProposal: {
      findMany: vi.fn(async () => [row]),
      count: vi.fn().mockResolvedValueOnce(3).mockResolvedValueOnce(2),
      findFirst: vi.fn(async () => row),
    },
    reviewExecution: { findMany: vi.fn(async () => []) },
    spaceLearningConfig: { findUnique: vi.fn(async () => null) },
    learningInsight: { findMany: vi.fn(async () => []) },
    thread: { findFirst: vi.fn(async () => ({ id: "thread" }) as { id: string } | null) },
    proposalEvidence: {
      findFirst: vi.fn(async () => ({
        body: {
          id: "evidence",
          kind: "instruction-span",
          sourceClass: "human-message",
          actorId: "user",
          runId: "run",
          threadId: "thread",
          eventIds: [],
          redactionVersion: 1,
          excerpt: "Use numbered steps.",
        },
      })),
    },
  };
  const service = createLearningService({
    prisma: learningDb(prisma) as unknown as PrismaClient,
    jobs: {} as never,
  });
  const list = await service.list(actor, "bot");
  expect(list).toMatchObject({ pendingCount: 3, appliedThisWeek: 2 });
  expect(list.proposals[0]).not.toHaveProperty("evidenceWatermark");
  expect(prisma.learningProposal.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { spaceId: "space", userId: "user", botId: "bot" } }),
  );
  expect((await service.evidence(actor, "proposal", "evidence")).excerpt).toBe(
    "Use numbered steps.",
  );
  await expect(service.evidence(actor, "proposal", "unrelated")).rejects.toThrow();
  prisma.thread.findFirst.mockResolvedValueOnce(null);
  await expect(service.evidence(actor, "proposal", "evidence")).rejects.toThrow();
  expect(prisma.proposalEvidence.findFirst).toHaveBeenCalledTimes(1);
  expect(await service.proposal(actor, "proposal")).toMatchObject({ id: "proposal" });
  expect(prisma.learningProposal.findFirst).toHaveBeenLastCalledWith({
    where: { id: "proposal", spaceId: "space", userId: "user" },
  });
});

it("includes a pending proposal that is older than the newest page", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const body = (id: string, status: "pending" | "rejected", content: string) => ({
    id,
    type: "memory",
    scope: { spaceId: "space", userId: "user" },
    target: {},
    proposedContent: content,
    rationale: "Requested format",
    evidenceIds: ["evidence"],
    confidence: { label: "model estimate" as const, value: 0.8 },
    diff: `+${content}`,
    expiresAt: "2099-01-01T00:00:00.000Z",
    status,
  });
  const row = (id: string, status: "pending" | "rejected", content: string) => ({
    id,
    status,
    body: body(id, status, content),
  });
  const findMany = vi.fn(async (query: { where?: { status?: string }; take?: number }) => {
    if (query.where?.status === "pending") {
      return [row("older-pending", "pending", "Still waiting.")];
    }
    const take = query.take ?? 100;
    return Array.from({ length: take }, (_, index) =>
      row(`decided-${index}`, "rejected", `Decided ${index}`),
    );
  });
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "member" })) },
    bot: { findMany: vi.fn(async () => []) },
    learningProposal: {
      findMany,
      count: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0),
    },
    reviewExecution: { findMany: vi.fn(async () => []) },
    spaceLearningConfig: { findUnique: vi.fn(async () => null) },
    learningInsight: { findMany: vi.fn(async () => []) },
  };
  const service = createLearningService({
    prisma: prisma as unknown as PrismaClient,
    jobs: {} as never,
  });
  const list = await service.list(actor);
  expect({
    pendingCount: list.pendingCount,
    ids: list.proposals.map((item) => item.id),
  }).toMatchObject({ pendingCount: 1, ids: expect.arrayContaining(["older-pending"]) });
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        spaceId: "space",
        userId: "user",
        status: "pending",
        expiresAt: { gt: expect.any(Date) },
      }),
    }),
  );
});

it("caps the waiting proposals page while the count covers every waiting item", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const row = (index: number) => ({
    id: `pending-${index}`,
    status: "pending",
    body: {
      id: `pending-${index}`,
      type: "memory",
      scope: { spaceId: "space", userId: "user" },
      target: {},
      proposedContent: `Still waiting ${index}.`,
      rationale: "Requested format",
      evidenceIds: ["evidence"],
      confidence: { label: "model estimate" as const, value: 0.8 },
      diff: `+Still waiting ${index}.`,
      expiresAt: "2099-01-01T00:00:00.000Z",
      status: "pending",
    },
  });
  const waiting = Array.from({ length: 150 }, (_, index) => row(index));
  const findMany = vi.fn(async (query: { where?: { status?: string }; take?: number }) => {
    if (query.where?.status === "pending") {
      // The database honors `take`: an unbounded query returns every waiting row.
      return typeof query.take === "number" ? waiting.slice(0, query.take) : waiting;
    }
    return [];
  });
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "member" })) },
    bot: { findMany: vi.fn(async () => []) },
    learningProposal: {
      findMany,
      count: vi.fn().mockResolvedValueOnce(150).mockResolvedValueOnce(0),
    },
    reviewExecution: { findMany: vi.fn(async () => []) },
    spaceLearningConfig: { findUnique: vi.fn(async () => null) },
    learningInsight: { findMany: vi.fn(async () => []) },
  };
  const service = createLearningService({
    prisma: prisma as unknown as PrismaClient,
    jobs: {} as never,
  });
  const list = await service.list(actor);
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ status: "pending" }),
      take: expect.any(Number),
    }),
  );
  // The page is bounded; the count still covers every waiting item.
  expect(list.pendingCount).toBe(150);
  expect(list.proposals).toHaveLength(100);
});

function boardProposalRow(
  actor: Actor,
  id: string,
  status: "applied" | "reverted",
  duplicate = false,
) {
  return {
    status,
    body: {
      id,
      type: "board-item",
      scope: { ...actor, botId: "bot" },
      target: {},
      boardItem: {
        title: `Finish ${id}`,
        description: "The run stopped before the import finished.",
        acceptanceCriteria: "The import completes.",
      },
      rationale: "Unfinished follow-up",
      evidenceIds: ["evidence-a"],
      confidence: { label: "model estimate", value: 0.8 },
      diff: `+Finish ${id}`,
      expiresAt: "2099-01-01T00:00:00.000Z",
      status,
      appliedBoardItem: {
        workspaceId: "workspace",
        itemId: `item-${id}`,
        updatedAt: "2026-09-25T12:00:00.000Z",
        duplicate,
      },
    },
  };
}

it("marks a rejected proposal as closing while the filing close is still pending", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const row = boardProposalRow(actor, "proposal", "applied");
  row.status = "rejected";
  row.body.status = "rejected";
  const service = createLearningService({
    prisma: {
      spaceMember: { findUnique: async () => ({ role: "member" }) },
      bot: { findFirst: async () => ({ id: "bot" }) },
      learningProposal: { findFirst: async () => row },
      botBoardFiling: {
        findMany: async () => [
          {
            learningProposalId: "proposal",
            closedAt: null,
            outcome: null,
            closePending: "Rejected from Learning",
          },
        ],
      },
    } as unknown as PrismaClient,
    jobs: {} as never,
  });
  await expect(service.proposal(actor, "proposal")).resolves.toMatchObject({
    status: "rejected",
    boardClosing: true,
  });
});

it("says a pending close could not be finished once its notice was sent", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const row = boardProposalRow(actor, "proposal", "applied");
  row.status = "rejected";
  row.body.status = "rejected";
  const filing = {
    learningProposalId: "proposal",
    closedAt: null,
    outcome: null,
    closePending: "Rejected from Learning",
    closeNoticeAt: null as Date | null,
  };
  const service = createLearningService({
    prisma: {
      spaceMember: { findUnique: async () => ({ role: "member" }) },
      bot: { findFirst: async () => ({ id: "bot" }) },
      learningProposal: { findFirst: async () => row },
      botBoardFiling: { findMany: async () => [filing] },
    } as unknown as PrismaClient,
    jobs: {} as never,
  });
  const closing = await service.proposal(actor, "proposal");
  expect(closing).toMatchObject({ boardClosing: true });
  expect(closing).not.toHaveProperty("boardCloseFailed");
  filing.closeNoticeAt = new Date("2026-09-25T13:00:00.000Z");
  await expect(service.proposal(actor, "proposal")).resolves.toMatchObject({
    boardClosing: true,
    boardCloseFailed: true,
  });
});

it("reports the recorded outcome for an applied board-item proposal", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const findMany = vi.fn(async () => [
    {
      learningProposalId: "proposal",
      closedAt: new Date("2026-09-25T13:00:00.000Z"),
      outcome: "completed",
    },
  ]);
  const service = createLearningService({
    prisma: {
      spaceMember: { findUnique: async () => ({ role: "member" }) },
      bot: { findFirst: async () => ({ id: "bot" }) },
      learningProposal: { findFirst: async () => boardProposalRow(actor, "proposal", "applied") },
      botBoardFiling: { findMany },
    } as unknown as PrismaClient,
    jobs: {} as never,
  });
  await expect(service.proposal(actor, "proposal")).resolves.toMatchObject({
    boardOutcome: { closedAt: "2026-09-25T13:00:00.000Z", outcome: "completed" },
  });
  expect(findMany).toHaveBeenCalledWith({
    where: { spaceId: "space", learningProposalId: { in: ["proposal"] } },
    select: {
      learningProposalId: true,
      closedAt: true,
      outcome: true,
      closePending: true,
      closeNoticeAt: true,
    },
  });
});

it("reports an unclassified closed outcome with its reason, without calling it done or not done", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const row = boardProposalRow(actor, "proposal", "applied");
  row.body.appliedBoardItem.closeReason = "Готово";
  const service = createLearningService({
    prisma: {
      spaceMember: { findUnique: async () => ({ role: "member" }) },
      bot: { findFirst: async () => ({ id: "bot" }) },
      learningProposal: { findFirst: async () => row },
      botBoardFiling: {
        findMany: async () => [
          {
            learningProposalId: "proposal",
            closedAt: new Date("2026-09-25T13:00:00.000Z"),
            outcome: "closed",
          },
        ],
      },
    } as unknown as PrismaClient,
    jobs: {} as never,
  });
  await expect(service.proposal(actor, "proposal")).resolves.toMatchObject({
    boardOutcome: {
      closedAt: "2026-09-25T13:00:00.000Z",
      outcome: "closed",
      closeReason: "Готово",
    },
  });
});

it("loads board outcomes for every listed proposal in one query", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const rows = [
    boardProposalRow(actor, "created", "applied"),
    boardProposalRow(actor, "reused", "applied", true),
    boardProposalRow(actor, "undone", "reverted"),
  ];
  const findFirst = vi.fn();
  const findMany = vi.fn(async () => [
    { learningProposalId: "created", closedAt: null, outcome: null },
    {
      learningProposalId: "reused",
      closedAt: new Date("2026-09-25T13:00:00.000Z"),
      outcome: "closed-other",
    },
  ]);
  const service = createLearningService({
    prisma: {
      spaceMember: { findUnique: vi.fn(async () => ({ role: "member" })) },
      bot: {
        findFirst: vi.fn(async () => ({ id: "bot" })),
        findMany: vi.fn(async () => [{ id: "bot", name: "Helper" }]),
      },
      learningProposal: { findMany: vi.fn(async () => rows), count: vi.fn(async () => 0) },
      reviewExecution: { findMany: vi.fn(async () => []) },
      spaceLearningConfig: { findUnique: vi.fn(async () => null) },
      learningInsight: { findMany: vi.fn(async () => []) },
      botBoardFiling: { findFirst, findMany },
    } as unknown as PrismaClient,
    jobs: {} as never,
  });
  const list = await service.list(actor, "bot");
  expect(findFirst).not.toHaveBeenCalled();
  expect(findMany).toHaveBeenCalledOnce();
  expect(findMany).toHaveBeenCalledWith({
    where: { spaceId: "space", learningProposalId: { in: ["created", "reused", "undone"] } },
    select: {
      learningProposalId: true,
      closedAt: true,
      outcome: true,
      closePending: true,
      closeNoticeAt: true,
    },
  });
  expect(list.proposals.map((proposal) => [proposal.id, proposal.boardOutcome])).toEqual([
    ["created", { closedAt: null, outcome: null, closeReason: null }],
    [
      "reused",
      { closedAt: "2026-09-25T13:00:00.000Z", outcome: "closed-other", closeReason: null },
    ],
    ["undone", undefined],
  ]);
});

it("keeps content-free audit entries in exports when their document no longer exists", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const service = createLearningService({
    prisma: {
      spaceMember: { findUnique: async () => ({ role: "member" }) },
      bot: { findFirst: async () => ({ id: "bot" }) },
      learningAudit: {
        findMany: async () => [
          {
            id: "audit",
            action: "approve",
            createdAt: new Date("2026-09-20Z"),
            scopeKey: "bot:bot",
            proposalId: "proposal",
            afterRevisionId: "removed:2",
            beforeRevisionId: null,
            grantId: null,
          },
        ],
      },
    } as never,
    memoryDocuments: { exportBundle: async () => ({ documents: [] }) } as never,
    jobs: {} as never,
  });
  const exported = await service.exportLearning(actor, "bot");
  expect(exported.journey).toMatchObject([{ revisionId: "removed:2", proposalId: "proposal" }]);
  expect(exported.observations).toEqual([]);
});

it("only lets the owner enqueue the curator and preserves explicit consolidation opt-in", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const member = vi.fn(async () => ({ role: "owner" }));
  const jobs = { enqueue: vi.fn() };
  const prisma = {
    spaceMember: { findUnique: member },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => ({ enabled: true, consolidationEnabled: false })),
    },
  };
  const service = createLearningService({ prisma: prisma as never, jobs: jobs as never });
  expect(await service.curate(actor)).toEqual({ ok: true });
  expect(jobs.enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "learning.curate",
      payload: expect.objectContaining({
        spaceId: "space",
        requestedBy: "owner",
        requestId: expect.any(String),
      }),
    }),
  );
  member.mockResolvedValue({ role: "member" });
  await expect(service.curate(actor)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(jobs.enqueue).toHaveBeenCalledOnce();
});
it("leaves deleted skills out of the curator list", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const skill = (id: string, name: string) => ({
    id,
    name,
    botId: "bot",
    origin: "learned",
    documentId: `${id}-document`,
    activeRevision: 1,
    content: "",
    staleAt: null,
    lifecycleTag: "normal",
  });
  const service = createLearningService({
    prisma: {
      spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
      learningCuratorRun: { findMany: vi.fn(async () => []) },
      agentSkill: {
        findMany: vi.fn(async () => [skill("kept", "Pour tea"), skill("gone", "Wash cups")]),
      },
    } as never,
    jobs: {} as never,
    memoryDocuments: {
      read: vi.fn(async (id: string) => ({
        id,
        revision: 1,
        content: "text",
        deletedAt: id === "gone-document" ? "2026-12-29T10:00:00.000Z" : null,
      })),
    } as never,
  });
  expect((await service.curator(actor)).skills).toEqual([
    { id: "kept", name: "Pour tea", staleAt: null, lifecycleTag: "normal" },
  ]);
});
it("checks membership before exposing observations and passes the actor to the document lifecycle", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const member = vi.fn(async () => null);
  const memoryDocuments = { history: vi.fn(async () => ({ items: [] })) };
  const service = createLearningService({
    prisma: { spaceMember: { findUnique: member } } as never,
    jobs: {} as never,
    memoryDocuments: memoryDocuments as never,
  });
  await expect(service.observation(actor, "doc", 2)).rejects.toThrow();
  expect(memoryDocuments.history).not.toHaveBeenCalled();
});

function insightsPrisma(role: string, rows: Array<Record<string, unknown>> = []) {
  const findMany = vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
    rows.filter(
      (row) =>
        row.spaceId === where.spaceId &&
        row.userId === where.userId &&
        (!where.botId || row.botId === where.botId) &&
        !(where.kind as { notIn?: string[] } | undefined)?.notIn?.includes(String(row.kind)),
    ),
  );
  const updateMany = vi.fn(async ({ where }: { where: Record<string, unknown> }) => ({
    count: rows.filter(
      (row) =>
        row.id === where.id &&
        row.spaceId === where.spaceId &&
        row.userId === where.userId &&
        !(where.kind as { notIn?: string[] } | undefined)?.notIn?.includes(String(row.kind)),
    ).length,
  }));
  return {
    spaceMember: {
      findUnique: vi.fn(async ({ where }: { where: { spaceId_userId: { userId: string } } }) =>
        where.spaceId_userId.userId === "stranger" ? null : { role },
      ),
    },
    spaceLearningConfig: { findUnique: vi.fn(async () => null) },
    learningProposal: { count: vi.fn(async () => 0) },
    learningInsight: { findMany, updateMany },
    bot: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        where.id === "mine" && where.userId === "user" ? { id: "mine" } : null,
      ),
      findMany: vi.fn(async () => [{ id: "mine" }]),
    },
  };
}
const insightRow = (id: string, kind: string, userId = "user", botId: string | null = null) => ({
  id,
  spaceId: "space",
  userId,
  botId,
  kind,
  status: "active",
  evidence:
    kind === "memory-search"
      ? { kind, documents: 450, bytes: 90_000 }
      : { kind: "approval", botName: "Mine", tool: "notion_search_pages", approvals: 6, days: 7 },
  action:
    kind === "memory-search"
      ? { kind: "memory-settings" }
      : { kind: "approval-rule", botId: "mine", tool: "notion_search_pages" },
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + 86_400_000),
});

it("lists only the caller's insights, and space setup insights only for the owner", async () => {
  const rows = [
    insightRow("approval", "approval", "user", "mine"),
    insightRow("setup", "memory-search"),
    insightRow("theirs", "approval", "someone-else", "mine"),
  ];
  const actor = { spaceId: "space", userId: "user" } as Actor;
  const asMember = createLearningService({
    prisma: insightsPrisma("member", rows) as unknown as PrismaClient,
    jobs: {} as never,
  });
  expect((await asMember.insights(actor)).insights.map((i) => i.id)).toEqual(["approval"]);
  await expect(asMember.dismissInsight(actor, "setup")).rejects.toThrow();
  await expect(asMember.dismissInsight(actor, "theirs")).rejects.toThrow();
  await expect(asMember.insights(actor, "not-mine")).rejects.toThrow();
  await expect(
    asMember.insights({ spaceId: "space", userId: "stranger" } as Actor),
  ).rejects.toThrow();
  expect(await asMember.summary(actor)).toMatchObject({ insightCount: 1 });

  const asOwner = createLearningService({
    prisma: insightsPrisma("owner", rows) as unknown as PrismaClient,
    jobs: {} as never,
  });
  expect((await asOwner.insights(actor)).insights.map((i) => i.id)).toEqual(["approval", "setup"]);
  expect((await asOwner.insights(actor, "mine")).insights.map((i) => i.id)).toEqual(["approval"]);
  await expect(asOwner.actOnInsight(actor, "setup")).resolves.toEqual({ ok: true });
});

it("keeps the insight switch unless it is sent, and lets only the owner change it", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  let row: Record<string, unknown> | null = { insightsEnabled: false, enabled: false };
  const member = vi.fn(async () => ({ role: "owner" }));
  const enqueue = vi.fn(async () => undefined);
  const prisma = {
    spaceMember: { findUnique: member },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => row),
      upsert: vi.fn(async ({ update }: { update: Record<string, unknown> }) => {
        row = { ...row, ...update };
        return row;
      }),
    },
    spaceModelPreference: {
      findFirst: vi.fn(async () => ({
        credential: { id: "connection", provider: "openai-compatible" },
        modelId: "local-model",
        isDefault: true,
      })),
    },
  };
  const service = createLearningService({
    prisma: learningDb(prisma) as unknown as PrismaClient,
    jobs: { enqueue } as never,
  });
  expect(await service.configure(actor, { enabled: true })).toMatchObject({
    insightsEnabled: false,
  });
  expect(enqueue).not.toHaveBeenCalled();
  expect(await service.configure(actor, { enabled: true, insightsEnabled: true })).toMatchObject({
    insightsEnabled: true,
  });
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({ name: "learning.insights", payload: { spaceId: "space" } }),
  );
  member.mockResolvedValue({ role: "member" });
  await expect(service.configure(actor, { insightsEnabled: false })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(row).toMatchObject({ insightsEnabled: true });
});

it.each(["commit", "rollback", "publish failure"])(
  "refreshes insights only after the setting is visible on %s",
  async (outcome) => {
    const actor = { spaceId: "space", userId: "owner" } as Actor;
    let visible = { insightsEnabled: false };
    const findUnique = async () => visible;
    const prisma = {
      spaceMember: { findUnique: async () => ({ role: "owner" }) },
      spaceModelPreference: { findFirst: async () => null },
      spaceLearningConfig: { findUnique },
      async $transaction<T>(fn: (tx: unknown) => Promise<T>) {
        let pending = visible;
        const result = await fn({
          $queryRaw: vi.fn(),
          spaceLearningConfig: {
            findUnique,
            upsert: async ({ update }: { update: typeof visible }) => {
              pending = { insightsEnabled: update.insightsEnabled };
            },
          },
        });
        if (outcome === "rollback") throw new Error("commit failed");
        visible = pending;
        return result;
      },
    };
    const observed: boolean[] = [];
    const enqueue = vi.fn(async () => {
      observed.push((await findUnique()).insightsEnabled);
      if (outcome === "publish failure") throw new Error("queue unavailable");
    });
    const service = createLearningService({ prisma: prisma as never, jobs: { enqueue } as never });
    const saved = service.configure(actor, { insightsEnabled: true });
    if (outcome === "rollback") {
      await expect(saved).rejects.toThrow("commit failed");
      expect(enqueue).not.toHaveBeenCalled();
      expect(visible.insightsEnabled).toBe(false);
      return;
    }
    const settings = await saved;
    expect({ observed, returned: settings.insightsEnabled }).toEqual({
      observed: [true],
      returned: true,
    });
    expect(enqueue).toHaveBeenCalledWith({
      name: "learning.insights",
      payload: { spaceId: "space" },
      replaceKey: "learning.insights:space",
    });
  },
);

it("saves Always allow only for a read tool, re-checked on the server", async () => {
  const actor = { spaceId: "space", userId: "user" } as Actor;
  let action: Record<string, unknown> = {
    kind: "approval-rule",
    botId: "mine",
    tool: "github_delete_repo",
  };
  const upsert = vi.fn(async () => ({}));
  const update = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "member" })) },
    learningInsight: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string } }) =>
        where.userId === "user" ? { action } : null,
      ),
      update,
    },
    bot: { findFirst: vi.fn(async () => ({ id: "mine" })) },
    $executeRaw: vi.fn(),
    actionApprovalRule: { deleteMany: vi.fn(async () => ({ count: 0 })), upsert },
  };
  const client = {
    ...prisma,
    $transaction: async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
  };
  const service = createLearningService({
    prisma: client as unknown as PrismaClient,
    jobs: {} as never,
  });
  await expect(service.allowInsightTool(actor, "insight")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(upsert).not.toHaveBeenCalled();
  action = { kind: "approval-rule", botId: "mine", tool: "notion_search_pages" };
  await expect(service.allowInsightTool(actor, "insight")).resolves.toEqual({ ok: true });
  expect(upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      create: expect.objectContaining({
        effect: "always_allow",
        matchKind: "tool",
        matchValue: "notion_search_pages",
        botId: "mine",
        scopeKey: "bot:mine",
      }),
    }),
  );
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: "acted" }) }),
  );
});

it("setReviewer saves revision + 1 and sets configuredBy", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    reviewerPin: {
      runtimeKind: "pi",
      provider: "p1",
      modelId: "m1",
      credentialId: "c1",
      effort: null,
      revision: 1,
    },
  };
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
  };
  const service = createLearningService({ prisma: learningDb(prisma) as never, jobs: {} as never });
  await service.setReviewer(actor, {
    expectedRevision: 1,
    pin: { runtimeKind: "pi", provider: "p2", modelId: "m2", credentialId: "c2", effort: "high" },
  });
  expect(upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      update: expect.objectContaining({
        configuredBy: "owner",
        reviewerPin: expect.objectContaining({ provider: "p2", modelId: "m2", revision: 2 }),
      }),
    }),
  );
});

it("setReviewer an unchanged choice causes no upsert", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    reviewerPin: {
      runtimeKind: "pi",
      provider: "p1",
      modelId: "m1",
      credentialId: "c1",
      effort: null,
      revision: 1,
    },
  };
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
  };
  const service = createLearningService({ prisma: learningDb(prisma) as never, jobs: {} as never });
  await service.setReviewer(actor, {
    expectedRevision: 1,
    pin: { runtimeKind: "pi", provider: "p1", modelId: "m1", credentialId: "c1", effort: null },
  });
  expect(upsert).not.toHaveBeenCalled();
});

it("setReviewer a stale revision returns CONFLICT", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    reviewerPin: {
      runtimeKind: "pi",
      provider: "p1",
      modelId: "m1",
      credentialId: "c1",
      effort: null,
      revision: 2,
    },
  };
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
    },
  };
  const service = createLearningService({ prisma: learningDb(prisma) as never, jobs: {} as never });
  await expect(
    service.setReviewer(actor, {
      expectedRevision: 1,
      pin: { runtimeKind: "pi", provider: "p2", modelId: "m2", credentialId: "c2", effort: null },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("configure keeps the stored pin when given a lower or equal revision", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    enabled: false,
    reviewerPin: {
      runtimeKind: "pi",
      provider: "p1",
      modelId: "m1",
      credentialId: "c1",
      effort: null,
      revision: 3,
    },
  };
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
  };
  const service = createLearningService({
    prisma: learningDb(prisma) as never,
    jobs: {} as never,
  });
  await service.configure(actor, {
    enabled: true,
    reviewerPin: {
      runtimeKind: "pi",
      provider: "p2",
      modelId: "m2",
      credentialId: "c2",
      effort: null,
      revision: 2,
    },
  });
  expect(upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      update: expect.objectContaining({
        reviewerPin: expect.objectContaining({ provider: "p1", revision: 3 }),
      }),
    }),
  );
});

it("configure a higher revision is validated and saved", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    enabled: false,
    reviewerPin: {
      runtimeKind: "pi",
      provider: "p1",
      modelId: "m1",
      credentialId: "c1",
      effort: null,
      revision: 1,
    },
  };
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
  };
  const validateModelPin = vi.fn(async (pin: any) => {
    const { revision, ...rest } = pin;
    return rest;
  });
  const service = createLearningService({ prisma: learningDb(prisma) as never, jobs: {} as never });
  await service.configure(
    actor,
    {
      enabled: true,
      reviewerPin: {
        runtimeKind: "pi",
        provider: "p2",
        modelId: "m2",
        credentialId: "c2",
        effort: null,
        revision: 2,
      },
    },
    validateModelPin,
  );
  expect(validateModelPin).toHaveBeenCalled();
  expect(upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      update: expect.objectContaining({
        reviewerPin: expect.objectContaining({ provider: "p2", revision: 2 }),
      }),
    }),
  );
});

it("configure enabling with an incomplete pin is refused", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = { spaceId: "space", enabled: false };
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
    },
    modelCredential: { findFirst: vi.fn(async () => null) },
    spaceModelPreference: { findFirst: vi.fn(async () => null) },
  };
  const service = createLearningService({ prisma: learningDb(prisma) as never, jobs: {} as never });
  await expect(
    service.configure(actor, {
      enabled: true,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("configure an unchanged configure writes nothing", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    enabled: false,
    consolidationEnabled: false,
    insightsEnabled: true,
    reviewerPin: {
      effort: null,
      credentialId: "c1",
      provider: "p1",
      runtimeKind: "pi",
      modelId: "m1",
      revision: 1,
    },
    botDailyTokens: 30000,
    spaceDailyTokens: 150000,
    maxProposals: 3,
    timeoutMs: 30000,
    maxOutputTokens: 2000,
    maxOutputChars: 12000,
  };
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
  };
  const service = createLearningService({ prisma: learningDb(prisma) as never, jobs: {} as never });
  await service.configure(actor, {
    enabled: false,
    reviewerPin: {
      runtimeKind: "pi",
      provider: "p1",
      modelId: "m1",
      credentialId: "c1",
      effort: null,
      revision: 1,
    },
  });
  expect(upsert).not.toHaveBeenCalled();
});

it("configure preserves the stored pin when given null reviewerPin", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    enabled: false,
    reviewerPin: {
      runtimeKind: "pi",
      provider: "p1",
      modelId: "m1",
      credentialId: "c1",
      effort: null,
      revision: 3,
    },
  };
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
  };
  const service = createLearningService({
    prisma: learningDb(prisma) as never,
    jobs: {} as never,
  });
  await service.configure(actor, {
    enabled: false,
    reviewerPin: null,
  });
  expect(upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      update: expect.objectContaining({
        reviewerPin: expect.objectContaining({ provider: "p1", revision: 3 }),
      }),
    }),
  );
});

it("setReviewer saves hermes config and hash", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    reviewerPin: null,
  };
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
    spaceModelPreference: { findFirst: vi.fn(async () => null) },
  };
  const service = createLearningService({
    prisma: learningDb(prisma) as never,
    jobs: {} as never,
  });
  await service.setReviewer(actor, {
    expectedRevision: 0,
    pin: { runtimeKind: "hermes", provider: "p1", modelId: "m1", credentialId: "c1", effort: null },
  });
  expect(upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      update: expect.objectContaining({
        reviewerPin: expect.objectContaining({
          runtimeConfig: expect.anything(),
          runtimeConfigHash: expect.any(String),
        }),
      }),
    }),
  );
});

it("setReviewer checks expectedRevision atomically", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    reviewerPin: null,
  };
  const upsert = vi.fn(async () => ({}));
  const queryRaw = vi.fn(async () => []);
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
    spaceModelPreference: { findFirst: vi.fn(async () => null) },
  };
  const service = createLearningService({
    prisma: learningDb(prisma, queryRaw) as never,
    jobs: {} as never,
  });
  await service.setReviewer(actor, {
    expectedRevision: 0,
    pin: { runtimeKind: "pi", provider: "p1", modelId: "m1", credentialId: "c1", effort: null },
  });
  expect(queryRaw).toHaveBeenCalled();
});

it("configure enabling for the first time runs validateModelPin", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const configRow = {
    spaceId: "space",
    enabled: false,
    reviewerPin: null,
  };
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => configRow),
      upsert,
    },
    modelCredential: {
      findFirst: vi.fn(async () => ({ provider: "p1", defaultModel: "m1", id: "c1" })),
    },
    spaceModelPreference: { findFirst: vi.fn(async () => null) },
  };
  const validateModelPin = vi.fn(async (pin: any) => ({ ...pin, effort: "high" }));
  const service = createLearningService({
    prisma: learningDb(prisma) as never,
    jobs: {} as never,
  });
  await service.configure(
    actor,
    {
      enabled: true,
      reviewerPin: {
        runtimeKind: "pi",
        provider: "p2",
        modelId: "m2",
        credentialId: "c2",
        effort: null,
        revision: 1,
      },
    },
    validateModelPin,
  );
  expect(validateModelPin).toHaveBeenCalled();
});

it("admits a Hermes reviewer saved through setReviewer", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    spaceLearningConfig: {
      findUnique: vi.fn(async () => ({ spaceId: "space", reviewerPin: null })),
      upsert,
    },
    spaceModelPreference: { findFirst: vi.fn(async () => null) },
  };
  const service = createLearningService({
    prisma: learningDb(prisma) as never,
    jobs: {} as never,
  });
  await service.setReviewer(actor, {
    expectedRevision: 0,
    pin: {
      runtimeKind: "hermes",
      provider: "openai-compatible",
      modelId: "same-model",
      credentialId: "connection",
      effort: "off",
    },
  });
  const saved = upsert.mock.calls[0]?.[0]?.update?.reviewerPin;
  const admitted = await resolveRunModelPin({
    prisma: {
      space: { findUnique: vi.fn(async () => ({ allowedModelDestinations: null })) },
      userModelCredential: {
        findFirst: vi.fn(async () => ({
          id: "connection",
          userId: "owner",
          provider: "openai-compatible",
        })),
      },
      spaceModelPreference: { findFirst: vi.fn(async () => null) },
    } as unknown as PrismaClient,
    scope: { userId: "owner", spaceId: "space" },
    bot: {},
    snapshot: saved,
    scripted: false,
    newAdmission: true,
    loadKey: async () => ({
      provider: "openai-compatible",
      id: "same-model",
      baseUrl: "http://127.0.0.1:8080/v1",
      thinkingLevel: "off",
      contextWindow: 65_536,
      maxTokens: 4_096,
    }),
  });
  expect(admitted).not.toMatchObject({ code: "runtime-configuration-invalid" });
  expect(admitted).toMatchObject({
    kind: "resolved",
    pin: {
      runtimeKind: "hermes",
      runtimeConfig: { version: 2 },
    },
  });
  if (admitted.kind !== "resolved") return;
  expect(admitted.pin.runtimeConfigHash).toMatch(/^[a-f0-9]{64}$/);
  expect(admitted.pin.effectiveRuntimeConfigHash).toMatch(/^[a-f0-9]{64}$/);
  expect(admitted.pin.effectiveRuntimeConfig?.profile.profile).toBe("hermes-ardur-v2");
});

it.each([
  { revision: 0, placeholderEffort: true },
  { revision: 1, placeholderEffort: false },
])(
  "tells the validator whether the effort was chosen (revision $revision)",
  async ({ revision, placeholderEffort }) => {
    const actor = { spaceId: "space", userId: "owner" } as Actor;
    const prisma = {
      spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
      spaceLearningConfig: {
        findUnique: vi.fn(async () => ({ spaceId: "space", enabled: false, reviewerPin: null })),
        upsert: vi.fn(async () => ({})),
      },
      spaceModelPreference: { findFirst: vi.fn(async () => null) },
    };
    const validateModelPin = vi.fn(async (pin: RuntimePin) => ({ ...pin, effort: "off" }));
    const service = createLearningService({
      prisma: learningDb(prisma) as never,
      jobs: {} as never,
    });
    await service.configure(
      actor,
      {
        enabled: true,
        reviewerPin: {
          runtimeKind: "pi",
          provider: "openai-compatible",
          modelId: "local-model",
          credentialId: "connection",
          effort: "medium",
          revision,
        },
      },
      validateModelPin,
    );
    expect(validateModelPin).toHaveBeenCalledWith(expect.anything(), { placeholderEffort });
  },
);
