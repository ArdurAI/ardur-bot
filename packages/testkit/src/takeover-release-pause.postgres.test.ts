import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@ardurbot/db";
import {
  computerHomeKey,
  computerScopeKey,
  createDb,
  finalizeComputerControlRelease,
  pauseRunForTakeover,
  sendUserMessage,
} from "@ardurbot/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedScope } from "./scoreboard/experiments/durable.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const cleared = {
  controlLeaseId: null,
  controlLeaseExpiresAt: null,
  controlBotId: null,
  controlRunId: null,
};

describe.skipIf(!enabled).sequential("takeover release during a steered run (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  const ids: string[] = [];

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
  });
  afterAll(async () => {
    if (!db) return;
    try {
      // seedScope uses one fresh UUID for the organization, space and user.
      const where = { id: { in: ids } };
      const organizations = await db.prisma.organization.deleteMany({ where });
      const users = await db.prisma.user.deleteMany({ where });
      expect([organizations.count, users.count]).toEqual([ids.length, ids.length]);
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function steeredRun(reason: "done" | "skipped" | "expired") {
    const { prisma } = db;
    const { spaceId, userId, botId, threadId } = await prisma.$transaction((tx) =>
      seedScope(tx as PrismaClient),
    );
    ids.push(spaceId);
    const scope = { spaceId, userId, botId, threadId };
    const task = await prisma.task.create({
      data: { ...scope, prompt: "Check the screen", status: "running" },
    });
    const { id: runId } = await prisma.run.create({
      data: {
        ...scope,
        taskId: task.id,
        trigger: "user",
        status: "waiting_takeover",
        startedAt: new Date(),
        leaseFence: 1,
        attempts: { create: { fence: 1, status: "waiting_takeover", finishedAt: new Date() } },
      },
    });
    const leaseId = randomUUID();
    const expiresAt = new Date(Date.now() + 300_000);
    const binding = { controlBotId: botId, controlLeaseId: leaseId, controlRunId: runId };
    const held = { ...binding, controlHolder: "user", controlLeaseExpiresAt: expiresAt };
    const { id: computerId } = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        scopeKey: computerScopeKey("team", spaceId),
        homeKey: computerHomeKey("team", spaceId),
        kind: "docker",
        state: "running",
        bots: { connect: { id: botId } },
        executionLeases: { create: { botId, runId, fence: 1, expiresAt } },
        ...held,
      },
    });
    const readRun = () => prisma.run.findUniqueOrThrow({ where: { id: runId } });
    const readComputer = () => prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    expect(await readRun()).toMatchObject({
      ...scope,
      status: "waiting_takeover",
      leaseOwner: null,
      leaseFence: 1,
      checkpoint: null,
    });
    expect(await readComputer()).toMatchObject({ spaceId, state: "running", ...held });

    const sent = await sendUserMessage(prisma, {
      ...scope,
      trigger: "follow_up",
      prompt: "Keep going",
      blocks: [{ kind: "text", text: "Keep going" }],
    });
    expect(sent.runId).toBe(runId);
    const worker = { leaseOwner: "takeover-worker", leaseFence: 2 };
    await prisma.run.update({
      where: { id: runId, status: "waiting_takeover", leaseFence: 1 },
      data: { ...worker, status: "leased", leaseExpiresAt: expiresAt, checkpoint: null },
    });
    await prisma.run.update({
      where: { id: runId, status: "leased", ...worker },
      data: { status: "running" },
    });
    const attempt = { runId, fence: worker.leaseFence, status: "running" };
    const { id: attemptId } = await prisma.attempt.create({ data: attempt });
    expect(await readComputer()).toMatchObject(held);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());

    // The release callers disable input but retain the binding until finalization.
    const controlLeaseExpiresAt = reason === "expired" ? new Date(0) : expiresAt;
    await prisma.computer.update({
      where: { id: computerId, ...held },
      data: { controlHolder: "none", controlLeaseExpiresAt },
    });
    expect(await readComputer()).toMatchObject({
      spaceId,
      ...binding,
      controlHolder: "none",
      controlLeaseExpiresAt,
    });
    async function assertRunning(checkpoint: string | null) {
      expect(await readRun()).toMatchObject({
        ...scope,
        ...worker,
        status: "running",
        leaseExpiresAt: expiresAt,
        checkpoint,
      });
      const row = await prisma.attempt.findUniqueOrThrow({ where: { id: attemptId } });
      expect(row).toMatchObject({ ...attempt, finishedAt: null });
    }
    await assertRunning(null);
    const target = { spaceId, botId, runId, computerId };
    const pause = { ...target, ...worker, threadId, attemptId, reason: "Check the screen again" };
    const holder = reason === "expired" ? "none" : "bot";
    const release = { ...target, leaseId, holder, reason } as const;
    return { pause, release, assertRunning, readRun, readComputer };
  }

  // Keep setup and evidence checks outside it.fails so unrelated failures still fail the suite.
  for (const reason of ["done", "skipped", "expired"] as const) {
    describe(`release first (${reason})`, () => {
      const checkpoint = reason === "done" ? "takeover" : "takeover-skipped";
      let finalRun: { status: string; checkpoint: string | null };

      beforeAll(async () => {
        const { pause, release, assertRunning, readRun, readComputer } = await steeredRun(reason);
        const { runId, threadId } = pause;
        const released = await finalizeComputerControlRelease(db.prisma, release);
        expect(released).toEqual({ runId });
        await assertRunning(checkpoint);
        expect(await readComputer()).toMatchObject({ ...cleared, controlHolder: release.holder });

        const paused = await pauseRunForTakeover(db.prisma, pause);
        finalRun = await readRun();
        const computer = await readComputer();
        const events = await db.prisma.event.findMany({
          where: { threadId, runId },
          orderBy: { seq: "asc" },
        });
        const waiting = finalRun.status === "waiting_takeover";
        const types = ["thread.message.created", "computer.takeover.released"];
        if (waiting) {
          expect(paused).toBe(true);
          expect(finalRun).toMatchObject({
            checkpoint: null,
            leaseOwner: null,
            leaseExpiresAt: null,
            leaseFence: pause.leaseFence,
          });
          types.push("computer.takeover.requested");
        }
        expect(events.map((event) => event.type)).toEqual(types);
        expect(events[1]?.payload).toMatchObject({ reason, leaseId: release.leaseId });
        expect(computer).toMatchObject({
          ...cleared,
          controlHolder: waiting ? "none" : release.holder,
          controlRunId: waiting ? runId : null,
        });
      });

      // Documents the known loss of a committed release when the worker pauses again.
      it.fails("keeps the release decision without waiting for the screen again", () => {
        expect(finalRun).toMatchObject({
          status: expect.not.stringMatching(/^waiting_takeover$/),
          checkpoint,
        });
      });
    });
  }
});
