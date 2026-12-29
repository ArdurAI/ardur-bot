import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { provisionMessagingIdentity } from "./messaging.js";
import { newestDelegationIds, newestRunIds } from "./newest-per-bot.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

type Identity = Awaited<ReturnType<typeof provisionMessagingIdentity>>;

describePostgres("newest work per bot (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let mine: Identity;
  let other: Identity;
  let secondBotId: string;

  const addRun = async (
    owner: Identity,
    botId: string,
    createdAt: string,
    data: { status?: string; turnCheckpoint?: string } = {},
  ) => {
    const place = { spaceId: owner.spaceId, userId: owner.userId, threadId: owner.threadId };
    const task = await db.prisma.task.create({
      data: { ...place, botId, prompt: "Pour tea", status: "completed" },
    });
    return db.prisma.run.create({
      data: {
        ...place,
        botId,
        taskId: task.id,
        status: "completed",
        trigger: "user",
        createdAt: new Date(createdAt),
        ...data,
      },
    });
  };

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    const identity = () =>
      provisionMessagingIdentity(
        db.prisma,
        { provider: "sendblue", address: `newest-${randomUUID()}` },
        { signupsEnabled: undefined, signupAllowlist: undefined },
        { sandboxProvider: "fake" },
      );
    mine = await identity();
    other = await identity();
    const { color } = await db.prisma.bot.findUniqueOrThrow({ where: { id: mine.botId } });
    const second = await db.prisma.bot.create({
      data: { spaceId: mine.spaceId, userId: mine.userId, name: "Second bot", color },
    });
    secondBotId = second.id;
  });

  afterAll(async () => {
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("returns one run per bot, inside the space and for the asked bots only", async () => {
    // The newest run is inserted first, so the order of the rows alone would pick the wrong one.
    const newest = await addRun(mine, mine.botId, "2026-09-03T10:00:00Z");
    await addRun(mine, mine.botId, "2026-09-01T10:00:00Z");
    await addRun(mine, mine.botId, "2026-09-02T10:00:00Z");
    const second = await addRun(mine, secondBotId, "2026-09-01T10:00:00Z");
    await addRun(other, other.botId, "2026-09-04T10:00:00Z");

    const scope = { spaceId: mine.spaceId, userId: mine.userId };
    expect((await newestRunIds(db.prisma, scope)).sort()).toEqual([newest.id, second.id].sort());
    expect(await newestRunIds(db.prisma, scope, [secondBotId])).toEqual([second.id]);
    expect(await newestRunIds(db.prisma, { ...scope, userId: other.userId })).toEqual([]);
  });

  it("returns one handed-over task per acting bot", async () => {
    const parent = await addRun(mine, mine.botId, "2026-09-05T10:00:00Z");
    const root = await db.prisma.delegationRoot.create({
      data: {
        rootTaskId: parent.taskId,
        spaceId: mine.spaceId,
        userId: mine.userId,
        coordinatorBotId: mine.botId,
        coordinatorThreadId: mine.threadId,
        tokenLimit: 100_000,
        deadlineAt: new Date("2026-12-31T00:00:00Z"),
      },
    });
    const delegate = (name: string, createdAt: string, comparisonId: string | null = null) =>
      db.prisma.delegation.create({
        data: {
          rootTaskId: root.rootTaskId,
          parentRunId: parent.id,
          spaceId: mine.spaceId,
          userId: mine.userId,
          requesterBotId: mine.botId,
          actingBotId: secondBotId,
          requesterName: "First",
          actingName: "Second",
          kind: "group-handoff",
          depth: 1,
          hop: 1,
          status: "accepted",
          snapshot: {},
          authority: {},
          reservedTokens: 0,
          attemptReservedTokens: 0,
          deadlineAt: root.deadlineAt,
          admissionKey: `newest-${name}-${parent.id}`,
          fingerprint: `newest-${name}-${parent.id}`,
          createdAt: new Date(createdAt),
          comparisonId,
        },
      });
    const newest = await delegate("newest", "2026-09-07T10:00:00Z");
    await delegate("older", "2026-09-06T10:00:00Z");
    // A finished comparison never becomes a bot's card that waits for an OK.
    await delegate("comparison", "2026-09-08T10:00:00Z", "comparison");

    const scope = { spaceId: mine.spaceId, userId: mine.userId };
    expect(await newestDelegationIds(db.prisma, scope)).toEqual([newest.id]);
    expect(
      await newestDelegationIds(db.prisma, { spaceId: other.spaceId, userId: other.userId }),
    ).toEqual([]);
  });

  it("keeps the saved progress of a running turn and drops it when the run ends", async () => {
    const progress = async (id: string) =>
      (await db.prisma.run.findUniqueOrThrow({ where: { id } })).turnCheckpoint;
    for (const status of ["completed", "failed", "cancelled"]) {
      const run = await addRun(mine, mine.botId, "2026-09-08T10:00:00Z", {
        status: "running",
        turnCheckpoint: "saved",
      });
      await db.prisma.run.update({ where: { id: run.id }, data: { leaseOwner: null } });
      expect(await progress(run.id)).toBe("saved");
      // An interrupted run goes back to the queue and still needs it.
      await db.prisma.run.update({ where: { id: run.id }, data: { status: "queued" } });
      expect(await progress(run.id)).toBe("saved");
      await db.prisma.run.updateMany({ where: { id: run.id }, data: { status } });
      expect(await progress(run.id)).toBeNull();
    }
  });
});
