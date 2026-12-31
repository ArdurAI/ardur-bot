import { isSandboxGoneError } from "@ardurbot/adapters";
import { getLogger } from "@ardurbot/logging";
import type { RouterDeps } from "./router.js";

type GoneComputer = { id: string; providerRef: string | null };

/** The computer stopped behind our back; its row says so now and the work can be read again. */
class ComputerWentAway extends Error {
  constructor(cause: unknown) {
    super("The computer is not running.", { cause });
    this.name = "ComputerWentAway";
  }
}

/**
 * The computer ended while its row still says running: a restart of the machine, a container that
 * was stopped by hand, or a provider's idle timeout. Clear the dead reference so the next use
 * boots it again. An active control lease stays: expireComputerControl owns that release.
 */
export async function forgetGoneComputer(
  prisma: RouterDeps["prisma"],
  computer: GoneComputer,
  error: unknown,
): Promise<void> {
  getLogger().error(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, error);
  await prisma.computer.updateMany({
    where: { id: computer.id, providerRef: computer.providerRef },
    data: { state: "stopped", providerRef: null },
  });
}

/** Use a computer that should be running. Pair it with `rereadWhenGone`. */
export async function onRunningComputer<T>(
  prisma: RouterDeps["prisma"],
  computer: GoneComputer,
  use: () => Promise<T>,
): Promise<T> {
  try {
    return await use();
  } catch (error) {
    if (!isSandboxGoneError(error)) throw error;
    await forgetGoneComputer(prisma, computer, error);
    throw new ComputerWentAway(error);
  }
}

/** Do the work once more when its computer turned out to be stopped: then the saved files answer. */
export async function rereadWhenGone<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ComputerWentAway)) throw error;
    return work();
  }
}
