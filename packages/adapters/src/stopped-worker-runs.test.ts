import type { PrismaClient } from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import { releaseRunsOfStoppedWorkers } from "./stopped-worker-runs.js";

function database(runs: { id: string; leaseOwner: string; leaseFence: number }[], count = 1) {
  const prisma = {
    run: {
      findMany: vi.fn(async (_input: { where: Record<string, unknown> }) => runs),
      updateMany: vi.fn(async (_input: unknown) => ({ count })),
    },
    computerExecutionLease: { updateMany: vi.fn(async (_input: unknown) => ({ count: 0 })) },
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(prisma),
  };
  return prisma;
}
const release = (
  prisma: ReturnType<typeof database>,
  options: Parameters<typeof releaseRunsOfStoppedWorkers>[1],
) => releaseRunsOfStoppedWorkers(prisma as unknown as PrismaClient, options);

describe("runs held by a worker that stopped", () => {
  it("ends the hold on the run and on its computer, only under the claim it read", async () => {
    const prisma = database([{ id: "run-1", leaseOwner: "4001", leaseFence: 3 }]);
    expect(await release(prisma, { ownId: "5000", exists: () => false })).toEqual(["run-1"]);
    expect(prisma.run.findMany.mock.calls[0]![0].where).toMatchObject({
      status: { in: ["leased", "running"] },
    });
    expect(prisma.run.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: "run-1",
        status: { in: ["leased", "running"] },
        leaseOwner: "4001",
        leaseFence: 3,
      },
      data: { leaseExpiresAt: new Date(0) },
    });
    expect(prisma.computerExecutionLease.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { runId: "run-1" },
      data: { expiresAt: new Date(0) },
    });
  });

  it("leaves a run alone while its worker still exists, or when the owner is not a process id", async () => {
    const prisma = database([
      { id: "alive", leaseOwner: "4001", leaseFence: 1 },
      { id: "named", leaseOwner: "worker-a", leaseFence: 1 },
    ]);
    expect(await release(prisma, { ownId: "5000", exists: () => true })).toEqual([]);
    expect(await release(prisma, { ownId: "5000", exists: (pid) => pid === 4001 })).toEqual([]);
    expect(prisma.run.updateMany).not.toHaveBeenCalled();
  });

  it("treats its own process id on a run as a reused one", async () => {
    const prisma = database([{ id: "run-1", leaseOwner: String(process.pid), leaseFence: 1 }]);
    expect(await release(prisma, { ownId: "another" })).toEqual([]);
    expect(await release(prisma, { ownId: String(process.pid) })).toEqual(["run-1"]);
  });

  it("does not touch the computer when the run changed hands meanwhile", async () => {
    const prisma = database([{ id: "run-1", leaseOwner: "4001", leaseFence: 3 }], 0);
    expect(await release(prisma, { ownId: "5000", exists: () => false })).toEqual([]);
    expect(prisma.computerExecutionLease.updateMany).not.toHaveBeenCalled();
  });
});
