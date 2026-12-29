import { SpaceLearningConfigInput } from "@ardurbot/contracts";
import { expect, it, vi } from "vitest";
import { consolidateLearning } from "./learning-consolidation.js";
import {
  learnedSkillStale,
  possibleLearningRegression,
  routineUsesSkill,
  runLearningCurator,
  saveCuratorProposal,
} from "./learning-curator.js";
import { outcomeFixture } from "./learning-outcomes.fixtures.js";
import { projectLearningObservation } from "./learning-outcomes.js";
import { policyCandidates, policySuppressed } from "./learning-policy.js";

const now = new Date("2026-09-23T00:00:00Z");
it("marks only unexposed, unprotected, non-routine learned skills stale and exempts recovery tags", () => {
  const input = {
    origin: "learned",
    protected: false,
    routineLinked: false,
    lifecycleTag: "normal",
    revisionCreatedAt: new Date("2026-08-01Z"),
    lastExposureAt: null,
  };
  expect(learnedSkillStale(input, now)).toBe(true);
  for (const override of [
    { protected: true },
    { routineLinked: true },
    { lifecycleTag: "recovery" },
    { lifecycleTag: "troubleshooting" },
    { origin: "user" },
    { lastExposureAt: new Date("2026-09-20Z") },
  ])
    expect(learnedSkillStale({ ...input, ...override }, now)).toBe(false);
});
it("requires three corrections, five runs in both windows and a strictly worse ratio", () => {
  const o = projectLearningObservation(outcomeFixture());
  expect(possibleLearningRegression(o)).toBe(false);
  o.correctionsAfter = { feedback: 2, steering: 1 };
  expect(possibleLearningRegression(o)).toBe(true);
  expect(possibleLearningRegression({ ...o, exposedRuns: 4 })).toBe(false);
  expect(possibleLearningRegression({ ...o, before: { ...o.before, runs: 4 } })).toBe(false);
  expect(possibleLearningRegression({ ...o, exposedRuns: 9 })).toBe(false);
});
it("defaults consolidation off and never accesses runtime or database when off", async () => {
  expect(SpaceLearningConfigInput.parse({}).consolidationEnabled).toBe(false);
  const run = vi.fn();
  expect(
    await consolidateLearning(
      { runtime: { run } } as never,
      { spaceId: "s", userId: "u" },
      [],
      { enabled: true, consolidationEnabled: false } as never,
      now,
    ),
  ).toEqual({ tokens: 0, proposalIds: [] });
  expect(run).not.toHaveBeenCalled();
});
it("only suggests a read-classified tool after five distinct human approvals for one bot in fourteen days", () => {
  const approvals = Array.from({ length: 5 }, (_, i) => ({
    id: `a${i}`,
    botId: "bot",
    tool: "GMAIL_LIST_MESSAGES",
    at: new Date("2026-09-22Z"),
    userId: "user",
  }));
  expect(policyCandidates(approvals.slice(0, 4), "user", now)).toEqual([]);
  expect(policyCandidates([...approvals, approvals[0]!], "user", now)).toMatchObject([
    { botId: "bot", count: 5, tool: "GMAIL_LIST_MESSAGES" },
  ]);
  for (const change of [
    { tool: "GMAIL_SEND_EMAIL" },
    { tool: "GMAIL_LIST_AND_DELETE" },
    { tool: "shell" },
    { userId: "someone-else" },
    { at: new Date("2026-09-01Z") },
  ])
    expect(
      policyCandidates(
        approvals.map((a) => ({ ...a, ...change })),
        "user",
        now,
      ),
    ).toEqual([]);
  expect(
    policyCandidates(
      approvals.map((a, i) => ({ ...a, botId: i < 3 ? "one" : "two" })),
      "user",
      now,
    ),
  ).toEqual([]);
  expect(policySuppressed(new Date("2026-09-01Z"), now)).toBe(true);
  expect(policySuppressed(new Date("2026-08-24Z"), now)).toBe(false);
});
function curatorProposalFixture() {
  const tx = {
    $queryRaw: vi.fn(),
    spaceMember: { findUnique: async () => ({ role: "owner" }) },
    bot: { findFirst: async () => ({ id: "b" }) },
    thread: { updateMany: vi.fn(async () => ({ count: 1 })) },
    learningSuppression: { findUnique: async () => null },
    learningProposal: { findMany: vi.fn(async () => []), create: vi.fn() },
    proposalEvidence: { create: vi.fn() },
    reviewExecution: { create: vi.fn() },
    learningAudit: { create: vi.fn() },
  };
  const transaction = vi.fn(async (action: (client: typeof tx) => unknown) => action(tx));
  const input = {
    proposal: {
      id: "p",
      type: "memory",
      operation: "revert-suggestion",
      scope: { spaceId: "s", userId: "u", botId: "b" },
      target: { documentId: "d" },
      proposedContent: "",
      evidenceIds: ["e"],
      expiresAt: "2026-10-01T00:00:00Z",
      provenance: { reviewerPin: {} },
    } as never,
    runId: "r",
    threadId: "t",
    historyGeneration: 0,
  };
  const save = () => saveCuratorProposal({ $transaction: transaction } as never, input, now);
  return { tx, transaction, save };
}

it("proposal persistence has no knowledge writer or approval-rule dependency", async () => {
  const { tx, save } = curatorProposalFixture();
  await save();
  expect(tx.learningProposal.create).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: "pending" }) }),
  );
});

it("retries a conflicted curator save and records the proposal and audit once", async () => {
  const { tx, transaction, save } = curatorProposalFixture();
  tx.learningProposal.findMany.mockRejectedValueOnce(
    Object.assign(new Error("write conflict"), { code: "P2034" }),
  );
  expect(await save()).toBe(true);
  expect(transaction).toHaveBeenCalledTimes(2);
  expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  expect(tx.learningProposal.create).toHaveBeenCalledOnce();
  expect(tx.proposalEvidence.create).toHaveBeenCalledOnce();
  expect(tx.reviewExecution.create).toHaveBeenCalledOnce();
  expect(tx.learningAudit.create).toHaveBeenCalledOnce();
});

it("does not persist a curator proposal after its source generation was cleared", async () => {
  const { tx, save } = curatorProposalFixture();
  tx.thread.updateMany.mockResolvedValue({ count: 0 });
  expect(await save()).toBe(false);
  expect(tx.learningProposal.create).not.toHaveBeenCalled();
});

it("a deterministic pass records a content-free report and never touches the model", async () => {
  const run = vi.fn();
  const report = vi.fn();
  const deps = {
    prisma: {
      spaceMember: { findUnique: async () => ({ role: "owner" }) },
      spaceLearningConfig: {
        findUnique: async () => ({
          enabled: true,
          consolidationEnabled: false,
          configuredBy: "user",
          reviewerPin: {
            provider: null,
            modelId: null,
            credentialId: null,
            effort: "medium",
            revision: 0,
          },
        }),
      },
      learningCuratorRun: { createMany: async () => ({ count: 1 }), update: report },
      agentSkill: { findMany: async () => [] },
      routine: { findMany: async () => [] },
      learningProposal: { findMany: async () => [] },
      externalEffect: { findMany: async () => [] },
    },
    runtime: { run },
  };
  await runLearningCurator(deps as never, { spaceId: "space", userId: "user" }, "check", now);
  expect(run).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith({
    where: { id: "check" },
    data: {
      checked: 0,
      staleIds: [],
      flaggedIds: [],
      proposalIds: [],
      tokens: 0,
      durationMs: expect.any(Number),
      status: "completed",
      completedAt: expect.any(Date),
    },
  });
});

it("links a routine to the skill it calls, not to a shorter name inside it", () => {
  const catalog = ["Fold", "Fold napkins"];
  expect(routineUsesSkill("/Fold napkins for six", "Fold napkins", catalog)).toBe(true);
  expect(routineUsesSkill("/Fold napkins for six", "Fold", catalog)).toBe(false);
  expect(routineUsesSkill("/Fold the towels", "Fold", catalog)).toBe(true);
  expect(routineUsesSkill("Then @Fold the towels", "Fold", catalog)).toBe(true);
  expect(routineUsesSkill("Then @Fold napkins", "Fold", catalog)).toBe(false);
});

it("does not let a skill the bot cannot use hide the one its routine calls", async () => {
  const old = new Date("2026-01-01T00:00:00Z");
  const learned = (id: string, name: string, botId: string) => ({
    id,
    name,
    botId,
    documentId: `doc-${id}`,
    origin: "learned",
    enabled: true,
    protected: false,
    lifecycleTag: null,
    staleAt: null,
    createdAt: old,
    updatedAt: old,
  });
  const skills = [
    learned("fold", "Fold", "bot-a"),
    learned("napkins", "Fold napkins", "bot-b"),
    learned("deleted", "Fold napkins for", "bot-a"),
  ];
  const report = vi.fn();
  const deps = {
    memoryDocuments: {
      read: async (id: string) => ({
        id,
        content: "",
        revision: 1,
        createdAt: old.toISOString(),
        deletedAt: id === "doc-deleted" ? old.toISOString() : null,
      }),
    },
    prisma: {
      spaceMember: { findUnique: async () => ({ role: "owner" }) },
      spaceLearningConfig: {
        findUnique: async () => ({
          enabled: true,
          consolidationEnabled: false,
          configuredBy: "user",
          reviewerPin: {
            provider: null,
            modelId: null,
            credentialId: null,
            effort: "medium",
            revision: 0,
          },
        }),
      },
      learningCuratorRun: { createMany: async () => ({ count: 1 }), update: report },
      learningAudit: { create: vi.fn() },
      runKnowledgeExposure: { findFirst: async () => null },
      agentSkill: { findMany: async () => skills, updateMany: vi.fn() },
      routine: { findMany: async () => [{ botId: "bot-a", prompt: "/Fold napkins for six" }] },
      learningProposal: { findMany: async () => [] },
      externalEffect: { findMany: async () => [] },
    },
  };
  await runLearningCurator(deps as never, { spaceId: "space", userId: "user" }, "check", now);
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ status: "completed", checked: 2, staleIds: ["napkins"] }),
    }),
  );
});
