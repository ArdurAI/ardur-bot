import type { MessageBlock } from "@ardurbot/contracts";
import {
  ALL_DEVICE_SCOPES,
  DELEGATION_LIMITS,
  delegationStopLine,
  goalBudget,
  TaskCardSchema,
} from "@ardurbot/contracts";
import { userVisibleMessages } from "@ardurbot/core";
import { describe, expect, it } from "vitest";
import {
  acceptDelegation,
  admitDelegation,
  DelegationAdmissionError,
  delegationEffectiveStopReason,
  delegationStopReason,
  finishDelegation,
  recordDelegationFailure,
  requestCancel,
} from "./delegation.js";
import { rejectDelegation } from "./delegation-rework.js";
import { fixture, input, snapshot } from "./delegation-test-fixture.js";
import { deviceDigest } from "./device-grants.js";
import { startDelegation, updateWorkerTask } from "./task-cards.js";

describe("transactional delegation admission", () => {
  it.each(["running", "completed", "accepted"])(
    "checks %s goal before admitting a new worker",
    async (status) => {
      const f = fixture();
      // Create the root before the attempted admission so refusal must preserve its budget.
      await f.tx.delegationRoot.upsert({
        create: { rootTaskId: "root", deadlineAt: new Date(Date.now() + 3_600_000) },
      });
      f.tx.teamGoal.findUnique.mockResolvedValue({ status } as never);
      const before = structuredClone(f.state());
      if (status === "running") {
        await f.admit();
        expect(f.state().rows).toHaveLength(1);
      } else {
        await expect(f.admit()).rejects.toMatchObject({ problem: { code: "authority-exceeded" } });
        expect(f.state()).toEqual(before);
        expect(f.tx.delegation.create).not.toHaveBeenCalled();
        expect(f.tx.run.create).not.toHaveBeenCalled();
        expect(f.tx.delegationRoot.update).not.toHaveBeenCalled();
      }
      expect(f.tx.teamGoal.findUnique).toHaveBeenCalledWith({
        where: { rootTaskId: f.state().root.rootTaskId },
      });
    },
  );
  it("keeps a card deadline below an explicit goal deadline and refuses an expired card", async () => {
    const future = new Date(Date.now() + 30 * 60_000);
    const later = new Date(Date.now() + 45 * 60_000);
    const f = fixture();
    const row = await f.admit({
      card: { goal: "Review", deadlineAt: future.toISOString() },
      deadlineAt: later,
    });
    expect(row.deadlineAt.toISOString()).toBe(future.toISOString());
    const expired = fixture();
    await expect(
      expired.admit({
        card: { goal: "Review", deadlineAt: new Date(0).toISOString() },
        deadlineAt: later,
      }),
    ).rejects.toMatchObject({ problem: { code: "deadline-passed" } });
  });
  it("shares caps across two worker clients, persists counters, and deduplicates retries", async () => {
    const f = fixture(),
      a = f.worker(),
      b = f.worker();
    // This test exercises the concurrency cap, so its room explicitly fits that many default
    // reservations; a default root is smaller (covered by the default-root budget test below).
    await f.tx.delegationRoot.upsert({
      create: {
        tokenLimit: DELEGATION_LIMITS.concurrent * DELEGATION_LIMITS.reservationTokens,
        deadlineAt: new Date(Date.now() + 3_600_000),
      },
    });
    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => f.admit({ admissionKey: `key-${i}` }, i % 2 ? a : b)),
    );
    expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    expect(f.state().root).toMatchObject({
      activeDescendants: 4,
      totalDescendants: 4,
      reservedTokens: 4 * DELEGATION_LIMITS.reservationTokens,
    });
    expect(f.state().runs).toHaveLength(5);
    expect(f.tx.$queryRaw).toHaveBeenCalled();
    const row = await a.$transaction((tx) =>
      admitDelegation(tx, { ...input, admissionKey: "key-0" }),
    );
    expect(row.id).toBe("delegation-0");
    expect(f.state().root.totalDescendants).toBe(4);
  });
  it("fits three default reservations in a default root and refuses the fourth for budget", async () => {
    // Today's defaults: DELEGATION_LIMITS.tokens roots hold three reservationTokens
    // reservations, one short of the concurrent cap. Raising the default is the owner's call.
    const f = fixture();
    for (const key of ["one", "two", "three"]) await f.admit({ admissionKey: key });
    expect(f.state().root).toMatchObject({
      tokenLimit: DELEGATION_LIMITS.tokens,
      activeDescendants: 3,
      reservedTokens: 3 * DELEGATION_LIMITS.reservationTokens,
    });
    expect(3 * DELEGATION_LIMITS.reservationTokens).toBeLessThanOrEqual(DELEGATION_LIMITS.tokens);
    const before = structuredClone(f.state());
    await expect(f.admit({ admissionKey: "four" })).rejects.toMatchObject({
      problem: { code: "budget-exhausted" },
    });
    expect(f.state()).toEqual(before);
    expect(
      goalBudget(DELEGATION_LIMITS.tokens, f.state().root, true).availableTokens,
    ).toBeGreaterThanOrEqual(0);
  });
  it.each([
    ["depth-exceeded", { maxDepth: 0 }],
    ["hops-exceeded", { maxHops: 0 }],
    ["descendants-exceeded", { maxDescendants: 0 }],
    ["budget-exhausted", { tokenLimit: 0 }],
    ["deadline-passed", { deadlineAt: new Date(0) }],
  ])("refuses %s without a run or budget reservation", async (code, patch) => {
    const f = fixture();
    await f.admit();
    Object.assign(f.state().root, patch);
    const before = structuredClone(f.state());
    await expect(f.admit({ admissionKey: "second" })).rejects.toMatchObject({ problem: { code } });
    expect(f.state()).toEqual(before);
  });
  it("rejects A to B to A as a cycle before depth", async () => {
    const f = fixture();
    const first = await f.admit();
    f.state().runs[0].delegationId = first.id;
    f.state().runs[0].botId = "worker";
    await expect(
      f.admit({ admissionKey: "cycle", actingBotId: "coordinator" }),
    ).rejects.toMatchObject({ problem: { code: "cycle" } });
  });
  it("intersects connector grants and scopes without widening", async () => {
    const f = fixture();
    f.policies.push({ layer: "bot", subjectId: "coordinator", scopes: ["ordinary", "delegate"] });
    const row = await f.admit();
    expect(row.authority).toEqual({
      scopes: ["ordinary", "delegate"],
      connectors: ["mcp:shared", "mcp:shared:read"],
    });
    f.policies[0].scopes = ["ordinary"];
    await expect(f.admit({ admissionKey: "denied" })).rejects.toMatchObject({
      problem: { code: "authority-exceeded" },
    });
  });
  it.each(["absent", "explicit inherit"])(
    "records %s MCP inheritance in both delegation layers",
    async (mode) => {
      const f = fixture();
      f.tx.mcpServer.findMany.mockResolvedValue([
        {
          id: "shared",
          enabled: true,
          catalogId: "github",
          connectionState: "connected",
          manifest: {
            capturedAt: new Date().toISOString(),
            serverVersion: null,
            account: null,
            tools: [{ id: "read", description: "Read", inputSchemaDigest: "a".repeat(64) }],
          },
          spaceAllowedTools: ["read"],
          needsReview: false,
        },
      ] as never);
      f.tx.botMcpServer.findMany.mockImplementation(async () =>
        mode === "absent"
          ? []
          : ([
              {
                serverId: "shared",
                access: "inherit",
                allowedTools: [],
                allowAllTools: false,
                needsReview: false,
              },
            ] as never),
      );
      const row = await f.admit();
      expect(row.authority).toMatchObject({ connectors: ["mcp:shared", "mcp:shared:read"] });
    },
  );
  it.each([
    { host: "api.example.test", local: false },
    { host: null, local: false },
  ])("denies nonlocal and unknown destinations under local policy", async (destination) => {
    const f = fixture();
    f.bot.allowedModelDestinations = { mode: "local" } as never;
    await expect(f.admit({ snapshot: { ...snapshot, destination } })).rejects.toMatchObject({
      problem: { code: "locality-denied" },
    });
    expect(f.state().root).toBeNull();
    expect(f.state().rows).toHaveLength(0);
  });
  it("records pin differences and refuses changed helper binding", async () => {
    const f = fixture();
    const row = await f.admit({
      snapshot: { ...snapshot, pin: { ...snapshot.pin, modelId: "reviewer" } },
    });
    expect(row.differences.join()).toContain("reviewer");
    await expect(
      f.admit({
        admissionKey: "helper",
        kind: "helper",
        snapshot: { ...snapshot, pin: { ...snapshot.pin, credentialId: "other" } },
      }),
    ).rejects.toBeInstanceOf(DelegationAdmissionError);
  });
  it("marks cancellation separately, retains capacity until confirmation and writes one summary", async () => {
    const f = fixture();
    const row = await f.admit();
    const db = f.worker();
    await requestCancel(db, { spaceId: "space", userId: "owner" }, "root");
    expect(f.state().rows[0].status).toBe("cancel-requested");
    expect(f.state().root.activeDescendants).toBe(1);
    expect(goalBudget(DELEGATION_LIMITS.tokens, f.state().root, true).reservedTokens).toBe(
      DELEGATION_LIMITS.reservationTokens,
    );
    await db.$transaction((tx) => finishDelegation(tx, row.id, "cancelled", "Stopped"));
    await db.$transaction((tx) => finishDelegation(tx, row.id, "cancelled", "Stopped"));
    expect(f.state().rows[0].cancelConfirmedAt).toBeInstanceOf(Date);
    expect(f.state().root.activeDescendants).toBe(0);
    expect(goalBudget(DELEGATION_LIMITS.tokens, f.state().root, true)).toMatchObject({
      reservedTokens: 0,
      availableTokens: DELEGATION_LIMITS.tokens,
    });
    expect(f.tx.message.create).toHaveBeenCalledOnce();
  });
  it("defaults to bounded roots", () => {
    expect(DELEGATION_LIMITS).toMatchObject({ depth: 1, concurrent: 4, hops: 6, descendants: 12 });
    expect(ALL_DEVICE_SCOPES).toContain("delegate");
  });
});

it.each([
  ["deadline", { deadlineAt: new Date(Date.now() - 1_000), usedTokens: 0, reservedTokens: 36_864 }],
  [
    "budget",
    { deadlineAt: new Date(Date.now() + 60_000), usedTokens: 36_864, reservedTokens: 36_864 },
  ],
  [
    "stopped",
    { deadlineAt: new Date(Date.now() + 60_000), usedTokens: 100, reservedTokens: 36_864 },
  ],
] as const)("names the %s stop reason from the worker row", (reason, row) => {
  expect(delegationStopReason(row)).toBe(reason);
});
it("writes one completion summary and changes it on explicit acceptance", async () => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "Reviewed"));
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "Duplicate"));
  expect(f.state().rows[0].status).toBe("completed");
  expect(f.tx.message.create).toHaveBeenCalledOnce();
  expect(f.tx.message.create.mock.calls[0]![0].data.blocks[0].text).toContain(
    "awaiting acceptance",
  );
  await db.$transaction((tx) =>
    acceptDelegation(tx, { spaceId: "space", userId: "owner" }, row.id, "coordinator"),
  );
  expect(f.state().rows[0].status).toBe("accepted");
  expect(f.tx.message.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: { blocks: [{ kind: "text", text: "Coordinator → Worker: accepted.\nReviewed" }] },
    }),
  );
});

it("reports a comparison answer without asking for acceptance", async () => {
  const f = fixture();
  const row = await f.admit();
  f.state().rows[0].comparisonId = "comparison";
  await f
    .worker()
    .$transaction((tx) => finishDelegation(tx, row.id, "completed", "Green tea is best."));
  expect(f.tx.message.create.mock.calls[0]![0].data.blocks).toEqual([
    { kind: "text", text: "Comparison, Worker: completed.\nGreen tea is best." },
  ]);
});

it("tells a merged comparison answer from the bot's own answer", async () => {
  const f = fixture();
  const row = await f.admit({ admissionKey: "comparison:comparison:4" });
  f.state().rows[0].comparisonId = "comparison";
  await f
    .worker()
    .$transaction((tx) => finishDelegation(tx, row.id, "completed", "Both prefer green tea."));
  expect(f.tx.message.create.mock.calls[0]![0].data.blocks).toEqual([
    {
      kind: "text",
      text: "Comparison, merged by Worker: completed.\nBoth prefer green tea.",
    },
  ]);
});

it("shows a completed peer exchange once in the sender transcript", async () => {
  const f = fixture();
  const row = await f.admit({ admissionKey: "bot-message:parent:message_bot:0" });
  const peerText = "peer-exchange-alpha";
  const db = f.worker();
  await db.$transaction((tx) =>
    finishDelegation(tx, row.id, "completed", `done. i handled: ${peerText}`),
  );

  const summary = f.tx.message.create.mock.calls[0]![0].data.blocks as MessageBlock[];
  const visible = userVisibleMessages(
    [
      { runId: "parent", blocks: [{ kind: "text" as const, text: `Ask Worker ${peerText}` }] },
      {
        runId: "parent",
        blocks: [
          {
            kind: "bot_message_sent" as const,
            toBotId: "worker",
            toBotName: "Worker",
            text: peerText,
          },
        ],
      },
      { blocks: summary },
    ],
    { includePeerReceipts: true },
  );
  const visibleText = visible.flatMap((message) =>
    message.blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])),
  );
  expect(visibleText.filter((text) => text.includes(peerText))).toHaveLength(1);
  expect(summary).toEqual([
    expect.objectContaining({
      kind: "bot_message_received",
      fromBotId: "worker",
      fromBotName: "Worker",
      text: `done. i handled: ${peerText}`,
    }),
  ]);
});

it("keeps a peer answer verbatim after acceptance", async () => {
  const f = fixture();
  const row = await f.admit({ admissionKey: "bot-message:parent:message_bot:0" });
  const answer = "The external request is completed, awaiting acceptance by its owner.";
  const db = f.worker();
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", answer));
  expect(f.state().messages[0].blocks).toEqual([
    expect.objectContaining({ kind: "bot_message_received", text: answer }),
  ]);

  await db.$transaction((tx) =>
    acceptDelegation(tx, { spaceId: "space", userId: "owner" }, row.id, "coordinator"),
  );
  expect(f.state().rows[0].status).toBe("accepted");
  expect(f.state().messages[0].blocks).toEqual([
    expect.objectContaining({ kind: "bot_message_received", text: answer }),
  ]);
});

it("marks a bounded peer receipt when the completed answer is longer", async () => {
  const f = fixture();
  const row = await f.admit({ admissionKey: "bot-message:parent:message_bot:0" });
  const answer = "x".repeat(2100);
  await f.worker().$transaction((tx) => finishDelegation(tx, row.id, "completed", answer));
  expect(f.state().messages[0].blocks).toEqual([
    expect.objectContaining({
      kind: "bot_message_received",
      text: answer.slice(0, 2000),
      truncated: true,
      fullLength: answer.length,
    }),
  ]);
});

it("keeps a status summary when a peer finishes without a written answer", async () => {
  const f = fixture();
  const row = await f.admit({ admissionKey: "bot-message:parent:message_bot:0" });
  await f.worker().$transaction((tx) => finishDelegation(tx, row.id, "completed", ""));
  expect(f.tx.message.create.mock.calls[0]![0].data.blocks).toEqual([
    expect.objectContaining({ kind: "text", text: expect.stringContaining("completed") }),
  ]);
});
it("counts coordinator usage before the first handoff and rolls back an exhausted root", async () => {
  const f = fixture();
  f.tx.usageRecord.aggregate.mockResolvedValue({
    _sum: { inputTokens: 199000, outputTokens: 1000 },
  });
  await expect(f.admit()).rejects.toMatchObject({ problem: { code: "budget-exhausted" } });
  expect(f.tx.usageRecord.aggregate).toHaveBeenCalledWith({
    where: { rootTaskId: "root", purpose: { not: "detached-learning" } },
    _sum: { inputTokens: true, outputTokens: true },
  });
  expect(f.state().root).toBeNull();
  expect(f.state().rows).toHaveLength(0);
});
it("reserves one realistic request by default instead of the old 10000 floor", async () => {
  const f = fixture();
  const row = await f.admit();
  expect(row.reservedTokens).toBe(DELEGATION_LIMITS.reservationTokens);
  expect(row.reservedTokens).toBeGreaterThanOrEqual(36_864);
  expect(f.state().root).toMatchObject({ reservedTokens: row.reservedTokens });
});
it("refuses an explicit worker budget below one realistic request without starting", async () => {
  const f = fixture();
  const before = structuredClone(f.state());
  await expect(f.admit({ tokens: 10_000, minimumTokens: 36_864 })).rejects.toMatchObject({
    problem: { code: "budget-too-small" },
  });
  expect(f.state()).toEqual(before);
});
it("honours an explicit worker budget that covers one realistic request", async () => {
  const f = fixture();
  const row = await f.admit({ tokens: 12_288, minimumTokens: 12_288 });
  expect(row.reservedTokens).toBe(12_288);
});
it("refuses before starting when the remaining task budget cannot cover one request", async () => {
  const f = fixture();
  // The evidence root: tokenLimit 120000 with 102721 already spent before the handoff.
  await f.tx.delegationRoot.upsert({
    create: {
      tokenLimit: 120_000,
      usedTokens: 102_721,
      deadlineAt: new Date(Date.now() + 3_600_000),
    },
  });
  const before = structuredClone(f.state());
  await expect(f.admit()).rejects.toMatchObject({
    problem: { code: "budget-exhausted" },
  });
  expect(f.state()).toEqual(before);
});
it("does not let an inherited worker change the parent's computer", async () => {
  const f = fixture();
  await expect(
    f.admit({
      kind: "helper",
      snapshot: { ...snapshot, computer: { ...snapshot.computer, id: "other" } },
    }),
  ).rejects.toMatchObject({ problem: { code: "authority-exceeded" } });
  expect(f.state().rows).toHaveLength(0);
});

it("saves admission-owned fields, scoped references and optional human ownership", async () => {
  const f = fixture();
  f.tx.spaceMember.count.mockResolvedValue(2);
  const row = await f.admit({
    card: {
      goal: "Review",
      inputs: [{ type: "file", artifactId: "artifact" }],
      doneWhen: ["Checklist passes"],
      deadlineAt: null,
    },
  });
  expect(row.card).toMatchObject({
    responsibleUserId: "owner",
    requesterBotId: "coordinator",
    workerBotId: "worker",
    approvalBoundaries: row.authority,
    snapshot: row.snapshot,
  });
  expect(f.tx.artifact.findFirstOrThrow).toHaveBeenCalledWith({
    where: { id: "artifact", spaceId: "space", userId: "owner" },
  });
  await expect(
    f.admit({
      admissionKey: "other",
      card: { goal: "Review", inputs: [{ type: "file", artifactId: "foreign" }] },
    }),
  ).rejects.toThrow("not found");
});
it("updates a worker card quietly, redacts it, checks bounds and keeps acceptance separate", async () => {
  const f = fixture();
  const row = await f.admit({ card: { goal: "Review", doneWhen: ["Checklist passes"] } });
  const db = f.worker();
  await db.$transaction((tx) => startDelegation(tx, row.id));
  const update = (tool: string, args: unknown, executionId = tool) =>
    db.$transaction((tx) =>
      updateWorkerTask(tx, {
        runId: row.runId!,
        spaceId: "space",
        userId: "owner",
        botId: "worker",
        executionId,
        tool,
        args,
      }),
    );
  await update("report_progress", { text: "token=fake-sensitive-value" });
  await update("report_progress", { text: "token=fake-sensitive-value" });
  expect(
    TaskCardSchema.parse(row.card).timeline.filter((event) => event.kind === "progress"),
  ).toHaveLength(1);
  expect(JSON.stringify(row.card)).not.toContain("fake-sensitive-value");
  expect(f.tx.message.create).not.toHaveBeenCalled();
  await expect(update("report_progress", { text: "x".repeat(2001) }, "long")).rejects.toThrow();
  await expect(update("attach_artifact", { artifactId: "foreign" })).rejects.toThrow();
  await update("attach_artifact", { artifactId: "artifact" });
  await expect(update("complete_task", { summary: "Done", reports: [] })).rejects.toThrow(
    "every definition",
  );
  f.tx.externalEffect.findFirst.mockResolvedValue({ id: "approval" });
  await expect(
    update("complete_task", {
      summary: "Done",
      reports: [{ index: 0, met: true, report: "Passed" }],
    }),
  ).rejects.toThrow("waiting for approval");
  f.tx.externalEffect.findFirst.mockResolvedValue(null);
  await update("complete_task", {
    summary: "Done",
    reports: [{ index: 0, met: true, report: "Passed" }],
  });
  expect(f.state().rows[0].status).toBe("completed");
  expect(f.tx.message.create).toHaveBeenCalledOnce();
  expect(f.tx.message.create.mock.calls[0]![0].data.blocks[0].text).toContain(
    "Checklist passes: reported met — Passed",
  );
  await db.$transaction((tx) =>
    acceptDelegation(tx, { spaceId: "space", userId: "owner" }, row.id, "coordinator"),
  );
  expect(f.state().rows[0].status).toBe("accepted");
});
it("returns a completed card for rework with one more hop and a fresh bounded reservation", async () => {
  const f = fixture();
  const source = {
    kind: "group-member" as const,
    groupId: "room",
    memberId: "membership",
    botId: "worker",
  };
  const row = await f.admit({ snapshot: { ...snapshot, pinSource: source } });
  f.state().runs.find((run) => run.id === row.runId).usageGroupId = "room";
  const db = f.worker();
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "First pass"));
  f.state().runs.find((run) => run.id === row.runId).status = "completed";
  const result = await db.$transaction((tx) =>
    rejectDelegation(
      tx,
      { spaceId: "space", userId: "owner" },
      row.id,
      "coordinator",
      "Check the missing citation",
    ),
  );
  expect(result.runId).toBe("rework-run");
  expect(f.state().runs.find((run) => run.id === result.runId)).toMatchObject({
    runtimePin: snapshot.pin,
    runtimePinSource: source,
    usageGroupId: "room",
  });
  expect(f.state().rows[0]).toMatchObject({ status: "queued", hop: 2, runId: "rework-run" });
  expect(f.state().root).toMatchObject({
    activeDescendants: 1,
    totalDescendants: 2,
    reservedTokens: DELEGATION_LIMITS.reservationTokens,
  });
  expect(f.state().rows[0].card.timeline.at(-1).text).toBe("Check the missing citation");
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "Second pass"));
  expect(f.tx.message.create).toHaveBeenCalledOnce();
  expect(f.tx.message.update).toHaveBeenCalled();
});
it("asks before sending in a rework whose reason a run wrote that knows something private", async () => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "First pass"));
  f.state().runs.find((run) => run.id === row.runId).status = "completed";
  f.state().runs.push({ id: "later-coordinator-run", readPrivate: true, trigger: "chat" });
  const result = await db.$transaction((tx) =>
    rejectDelegation(
      tx,
      { spaceId: "space", userId: "owner" },
      row.id,
      "coordinator",
      "The code is 4711",
      "later-coordinator-run",
    ),
  );
  expect(f.state().runs.find((run) => run.id === result.runId)).toMatchObject({
    readPrivate: true,
  });
});
it.each([
  ["hops-exceeded", { maxHops: 1 }],
  ["descendants-exceeded", { maxDescendants: 1 }],
  ["descendants-exceeded", { maxConcurrent: 0 }],
  ["budget-exhausted", { tokenLimit: 0 }],
  ["deadline-passed", { cancelRequestedAt: new Date() }],
])("refuses rework at the %s cap without reserving or queueing", async (code, patch) => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "Done"));
  Object.assign(f.state().root, patch);
  const before = structuredClone(f.state());
  await expect(
    db.$transaction((tx) =>
      rejectDelegation(tx, { spaceId: "space", userId: "owner" }, row.id, "coordinator", "Rework"),
    ),
  ).rejects.toMatchObject({ problem: { code } });
  expect(f.state()).toEqual(before);
});

it("clears a saved blocker on a new executor attempt and deduplicates start retries", async () => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  await db.$transaction((tx) => startDelegation(tx, row.id, "attempt-1"));
  await db.$transaction((tx) =>
    updateWorkerTask(tx, {
      runId: row.runId!,
      spaceId: "space",
      userId: "owner",
      botId: "worker",
      executionId: "blocked",
      tool: "report_progress",
      args: { state: "blocked", text: "Need a source", action: "Choose a source" },
    }),
  );
  await db.$transaction((tx) => startDelegation(tx, row.id, "attempt-2"));
  await db.$transaction((tx) => startDelegation(tx, row.id, "attempt-2"));
  const timeline = TaskCardSchema.parse(row.card).timeline;
  expect(timeline.at(-1)?.kind).toBe("started");
  expect(timeline.filter((event) => event.kind === "started")).toHaveLength(2);
});

it("replays a P1 admission without inventing a historical card", async () => {
  const f = fixture();
  const row = await f.admit();
  f.state().rows[0].card = null;
  f.state().rows[0].fingerprint = deviceDigest(
    JSON.stringify([input.actingBotId, input.kind, input.prompt]),
  );
  const replay = await f.worker().$transaction((tx) => admitDelegation(tx, input));
  expect(replay.id).toBe(row.id);
  expect(replay.card).toBeNull();
  expect(f.state().root.totalDescendants).toBe(1);
});

it("ignores a late completion from an attempt superseded by rework", async () => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  const oldRunId = row.runId;
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "First pass", oldRunId));
  f.state().runs.find((run) => run.id === oldRunId).status = "completed";
  await db.$transaction((tx) =>
    rejectDelegation(tx, { spaceId: "space", userId: "owner" }, row.id, "coordinator", "Rework"),
  );
  await db.$transaction((tx) =>
    finishDelegation(tx, row.id, "completed", "Late old result", oldRunId),
  );
  expect(f.state().rows[0].status).toBe("queued");
  expect(f.state().rows[0].result).toBeNull();
});
it("records overspend on the card when a worker finishes over its reservation", async () => {
  const f = fixture();
  const row = await f.admit();
  f.state().rows[0].usedTokens = row.reservedTokens + 100;
  await f.worker().$transaction((tx) => finishDelegation(tx, row.id, "completed", "Done"));
  expect(f.state().rows[0].result).toContain("Overspent its token budget by 100 tokens.");
  expect(f.tx.message.create.mock.calls[0]![0].data.blocks).toEqual([
    expect.objectContaining({
      kind: "text",
      text: expect.stringContaining("Overspent its token budget by 100 tokens."),
    }),
  ]);
});
it("keeps the card clean when a worker finishes within its reservation", async () => {
  const f = fixture();
  const row = await f.admit();
  f.state().rows[0].usedTokens = row.reservedTokens - 1;
  await f.worker().$transaction((tx) => finishDelegation(tx, row.id, "completed", "Done"));
  expect(f.state().rows[0].result).toBe("Done");
});
it("grows the default reservation to the worker's one-request floor", async () => {
  const f = fixture();
  const row = await f.admit({ minimumTokens: 65_536 });
  expect(row.reservedTokens).toBe(65_536);
  expect(row.attemptReservedTokens).toBe(65_536);
  expect(f.state().root).toMatchObject({ reservedTokens: 65_536 });
});
it("refuses budgeted delegation to a runtime that cannot enforce it", async () => {
  const f = fixture();
  const before = structuredClone(f.state());
  await expect(
    f.admit({ snapshot: { ...snapshot, pin: { ...snapshot.pin, runtimeKind: "antigravity" } } }),
  ).rejects.toMatchObject({ problem: { code: "runtime-unbudgeted" } });
  expect(f.state()).toEqual(before);
});
it("settles a legacy rework attempt against its old 10000 reservation, never the new size", async () => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "First pass"));
  // A row written before per-attempt amounts were stored: hop advanced, no stored amount,
  // and the root still holds the 10,000 the old code reserved for this attempt.
  const stored = f.state().rows[0];
  stored.status = "running";
  stored.hop = 2;
  delete stored.attemptReservedTokens;
  stored.usedTokens = 0;
  f.state().root.reservedTokens = 10_000;
  f.state().root.activeDescendants = 1;
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "Legacy finish"));
  // 36,864 would have driven the reservation to -26,864; the stored fallback releases 10,000.
  expect(f.state().root.reservedTokens).toBe(0);
  expect(f.state().root.reservedTokens).toBeGreaterThanOrEqual(0);
});
it("settles each attempt against the amount it actually reserved", async () => {
  const f = fixture();
  const row = await f.admit({ tokens: 50_000, minimumTokens: 50_000 });
  expect(f.state().rows[0].attemptReservedTokens).toBe(50_000);
  const db = f.worker();
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "First pass"));
  expect(f.state().root.reservedTokens).toBe(0);
  f.state().runs.find((run) => run.id === row.runId).status = "completed";
  await db.$transaction((tx) =>
    rejectDelegation(tx, { spaceId: "space", userId: "owner" }, row.id, "coordinator", "Revise"),
  );
  // Rework reserves what the previous attempt reserved, not the bare default.
  expect(f.state().rows[0].attemptReservedTokens).toBe(50_000);
  expect(f.state().root.reservedTokens).toBe(50_000);
  // The second attempt measures 20,000; the incremental usage settlement converted that
  // much of the hold, so finishing releases exactly the remaining 30,000.
  f.tx.usageRecord.aggregate.mockResolvedValue({
    _sum: { inputTokens: 20_000, outputTokens: 0 },
  });
  f.state().root.reservedTokens = 30_000;
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "Second pass"));
  expect(f.state().root.reservedTokens).toBe(0);
});
it("writes the overspend annotation into the card's completion event", async () => {
  const f = fixture();
  const row = await f.admit();
  f.state().rows[0].usedTokens = row.reservedTokens + 100;
  await f.worker().$transaction((tx) => finishDelegation(tx, row.id, "completed", "Done"));
  const card = TaskCardSchema.parse(f.state().rows[0].card);
  const event = card.timeline.findLast((entry) => entry.kind === "completed");
  expect(event?.text).toContain("Overspent its token budget by 100 tokens.");
});
it("keeps overspend evidence on cancelled and failed attempts", async () => {
  const f = fixture();
  const row = await f.admit();
  f.state().rows[0].usedTokens = row.reservedTokens + 40;
  const db = f.worker();
  await requestCancel(db, { spaceId: "space", userId: "owner" }, "root");
  await db.$transaction((tx) =>
    finishDelegation(tx, row.id, "cancelled", delegationStopLine("budget", "Worker")),
  );
  const stored = f.state().rows[0];
  expect(stored.result).toContain("Overspent its token budget by 40 tokens.");
  let card = TaskCardSchema.parse(stored.card);
  expect(card.timeline.findLast((entry) => entry.kind === "cancelled")?.text).toContain(
    "Overspent its token budget by 40 tokens.",
  );
  const f2 = fixture();
  const second = await f2.admit();
  f2.state().rows[0].usedTokens = second.reservedTokens + 60;
  await f2.worker().$transaction((tx) => finishDelegation(tx, second.id, "failed", "Runtime died"));
  expect(f2.state().rows[0].result).toContain("Overspent its token budget by 60 tokens.");
  card = TaskCardSchema.parse(f2.state().rows[0].card);
  expect(card.timeline.findLast((entry) => entry.kind === "failed")?.text).toContain(
    "Overspent its token budget by 60 tokens.",
  );
});
it("annotates a reworked attempt that completes over its new allowance", async () => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "First pass"));
  f.state().runs.find((run) => run.id === row.runId).status = "completed";
  await db.$transaction((tx) =>
    rejectDelegation(tx, { spaceId: "space", userId: "owner" }, row.id, "coordinator", "Revise"),
  );
  // The reworked attempt measured 25 over its stored reservation; its hold was fully
  // converted by incremental usage settlement, so nothing remains to release.
  f.tx.usageRecord.aggregate.mockResolvedValue({
    _sum: { inputTokens: DELEGATION_LIMITS.reservationTokens + 25, outputTokens: 0 },
  });
  f.state().root.reservedTokens = 0;
  await db.$transaction((tx) => finishDelegation(tx, row.id, "completed", "Second pass"));
  expect(f.state().rows[0].attemptReservedTokens).toBe(DELEGATION_LIMITS.reservationTokens);
  expect(f.state().rows[0].result).toContain("Overspent its token budget by 25 tokens.");
  expect(f.state().root.reservedTokens).toBe(0);
  expect(f.state().root.reservedTokens).toBeGreaterThanOrEqual(0);
});
it("records why cancellation was requested and keeps the first cause", async () => {
  const f = fixture();
  await f.admit();
  const db = f.worker();
  await requestCancel(db, { spaceId: "space", userId: "owner" }, "root");
  expect(f.state().rows[0].cancelReason).toBe("stopped");
  // A later pass must not overwrite the recorded owner stop.
  await requestCancel(db, { spaceId: "space", userId: "owner" }, "root", new Date(), "budget");
  expect(f.state().rows[0].cancelReason).toBe("stopped");
});
it.each([
  [
    "stopped",
    {
      cancelReason: "stopped",
      deadlineAt: new Date(Date.now() + 60_000),
      usedTokens: 99_999,
      reservedTokens: 36_864,
    },
  ],
  [
    "budget",
    {
      cancelReason: "budget",
      deadlineAt: new Date(Date.now() - 1_000),
      usedTokens: 0,
      reservedTokens: 36_864,
    },
  ],
  [
    "budget",
    {
      cancelReason: null,
      deadlineAt: new Date(Date.now() + 60_000),
      usedTokens: 36_864,
      reservedTokens: 36_864,
    },
  ],
  [
    "deadline",
    {
      cancelReason: "unrecorded",
      deadlineAt: new Date(Date.now() - 1_000),
      usedTokens: 0,
      reservedTokens: 36_864,
    },
  ],
] as const)("reads the recorded stop reason first: %s", (reason, row) => {
  expect(delegationEffectiveStopReason(row)).toBe(reason);
});
it("reads a recorded failure as the stop reason", () => {
  expect(
    delegationEffectiveStopReason({
      cancelReason: "failed",
      deadlineAt: new Date(Date.now() + 60_000),
      usedTokens: 0,
      reservedTokens: 36_864,
    }),
  ).toBe("failed");
});
it("records a worker's genuine failure once without replacing a known cause", async () => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  await requestCancel(db, { spaceId: "space", userId: "owner" }, "root");
  await recordDelegationFailure(db, row.id, " Claude's usage limit is reached. ");
  expect(f.state().rows[0]).toMatchObject({
    cancelReason: "failed",
    result: "Claude's usage limit is reached.",
  });
  // A second report does not rewrite the first, and neither does one after a known cause.
  await recordDelegationFailure(db, row.id, "A different failure");
  expect(f.state().rows[0].result).toBe("Claude's usage limit is reached.");
  f.state().rows[0].cancelReason = "budget";
  await recordDelegationFailure(db, row.id, "Late failure");
  expect(f.state().rows[0].result).toBe("Claude's usage limit is reached.");
  expect(f.state().rows[0].cancelReason).toBe("budget");
});
it("shows a failed handoff as failed with its reason, even after a cancel request", async () => {
  const f = fixture();
  const row = await f.admit();
  const db = f.worker();
  await requestCancel(db, { spaceId: "space", userId: "owner" }, "root");
  await recordDelegationFailure(db, row.id, "Claude's usage limit is reached.");
  await db.$transaction((tx) =>
    finishDelegation(tx, row.id, "failed", f.state().rows[0].result ?? ""),
  );
  expect(f.state().rows[0].status).toBe("failed");
  const summary = f.tx.message.create.mock.calls.at(-1)![0].data.blocks[0].text as string;
  expect(summary).toBe("Coordinator → Worker: failed: Claude's usage limit is reached.");
});
