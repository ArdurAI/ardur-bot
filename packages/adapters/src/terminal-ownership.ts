import { randomUUID } from "node:crypto";
import { MAX_SANDBOX_COMMAND_TIMEOUT_MS } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";

export const HUMAN_TERMINAL_CONTROL =
  "A person has control of this computer; wait until they release it.";
export class ComputerAdmissionError extends Error {}
const RELEASE_AGAIN_MS = 5_000;
/** A reservation that stays behind would keep the computer busy for an hour. */
async function release(prisma: PrismaClient, id: string, until: number): Promise<void> {
  try {
    await prisma.computerAdmission.deleteMany({ where: { id } });
  } catch {
    if (Date.now() >= until) return;
    setTimeout(() => void release(prisma, id, until), RELEASE_AGAIN_MS).unref?.();
  }
}
/** Short DB transactions reserve admission; a long command never holds a connection. */
export async function withComputerAdmission<T>(
  prisma: PrismaClient,
  computerId: string,
  work: () => Promise<T>,
  human = false,
): Promise<T> {
  const id = randomUUID();
  const until = Date.now() + MAX_SANDBOX_COMMAND_TIMEOUT_MS + 60_000;
  await prisma.$transaction(async (tx) => {
    const [lock] = await tx.$queryRaw<
      Array<{ acquired: boolean }>
    >`SELECT pg_try_advisory_xact_lock(hashtext('computer-control'), hashtext(${computerId})) AS acquired`;
    if (!lock?.acquired) throw new ComputerAdmissionError("The computer is busy; try again.");
    const computer = await tx.computer.findUniqueOrThrow({ where: { id: computerId } });
    // Expiry alone cannot resume commands before provider cleanup has cleared control.
    if (!human && computer.controlLeaseId) throw new ComputerAdmissionError(HUMAN_TERMINAL_CONTROL);
    const active = await tx.computerAdmission.findFirst({
      where: { computerId, expiresAt: { gt: new Date() }, ...(human ? {} : { kind: "human" }) },
    });
    if (active) throw new ComputerAdmissionError("The computer is busy; try again.");
    await tx.computerAdmission.deleteMany({
      where: { computerId, expiresAt: { lte: new Date() } },
    });
    await tx.computerAdmission.create({
      data: {
        id,
        computerId,
        kind: human ? "human" : "command",
        expiresAt: new Date(until),
      },
    });
  });
  try {
    return await work();
  } finally {
    await release(prisma, id, until);
  }
}
