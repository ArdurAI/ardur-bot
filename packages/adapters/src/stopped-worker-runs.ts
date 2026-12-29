import type { PrismaClient } from "@ardurbot/db";

/** False only when no process has this id. A process we may not signal still exists. */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Ends the holds of runs whose worker is gone, so the reconciler continues them now instead of
 * when the hold runs out minutes later. A run's owner is its worker's process id, so this is only
 * correct where every worker runs on this machine: the desktop app's local mode. Never use it in
 * containers: each has its own process ids, so two living workers can have the same one, and the
 * second would take the first one's run. Call it before this worker takes its first job. A run
 * whose owner still exists is left alone.
 */
export async function releaseRunsOfStoppedWorkers(
  prisma: PrismaClient,
  options: { ownId: string; exists?: (pid: number) => boolean },
): Promise<string[]> {
  const exists = options.exists ?? processExists;
  const held = await prisma.run.findMany({
    where: {
      status: { in: ["leased", "running"] },
      leaseOwner: { not: null },
      leaseExpiresAt: { gt: new Date() },
    },
    select: { id: true, leaseOwner: true, leaseFence: true },
  });
  const released: string[] = [];
  for (const run of held) {
    const pid = Number(run.leaseOwner);
    // This worker has taken nothing yet, so its own id on a run is a reused process id.
    const stopped =
      run.leaseOwner === options.ownId || (Number.isInteger(pid) && pid > 0 && !exists(pid));
    if (!stopped) continue;
    const ended = await prisma.$transaction(async (tx) => {
      const { count } = await tx.run.updateMany({
        where: {
          id: run.id,
          status: { in: ["leased", "running"] },
          leaseOwner: run.leaseOwner,
          leaseFence: run.leaseFence,
        },
        data: { leaseExpiresAt: new Date(0) },
      });
      // Its hold on a shared computer would keep the bot's next run waiting the same way.
      if (count === 1)
        await tx.computerExecutionLease.updateMany({
          where: { runId: run.id },
          data: { expiresAt: new Date(0) },
        });
      return count === 1;
    });
    if (ended) released.push(run.id);
  }
  return released;
}
