import {
  computerConnectionMessage,
  isSandboxGoneError,
  toComputerRef,
  worksInSavedHome,
} from "@ardurbot/adapters";
import { FleetReachabilityReasonSchema } from "@ardurbot/contracts/fleet";
import { getLogger } from "@ardurbot/logging";
import { ORPCError } from "@orpc/server";
import type { RouterDeps } from "./router.js";

type Deps = Pick<RouterDeps, "prisma" | "home">;
type GoneComputer = Parameters<typeof toComputerRef>[0] & { id: string; screenGeneration: number };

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
 * A computer that never slept has no saved revision yet, so its files would look missing.
 */
export async function forgetGoneComputer(
  deps: Deps,
  computer: GoneComputer,
  error: unknown,
): Promise<void> {
  getLogger().error(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, error);
  const homeRevision = worksInSavedHome(deps.home, toComputerRef(computer))
    ? await deps.home.revise(computer.homeKey).catch((failure: unknown) => {
        // A full disk must not keep the row "running"; files saved earlier can still be read.
        getLogger().error(`computer ${computer.id} home was not marked as saved`, failure);
        return undefined;
      })
    : undefined;
  await deps.prisma.computer.updateMany({
    // A run may be starting this computer, or have started it again, under the same reference.
    // Every start raises the generation.
    where: {
      id: computer.id,
      providerRef: computer.providerRef,
      state: "running",
      screenGeneration: computer.screenGeneration,
    },
    data: { state: "stopped", providerRef: null, homeRevision },
  });
}

/**
 * What to tell the person when a computer elsewhere gives no answer; null for any other error.
 * Its connection gives only the short name of the cause. A longer text can be from the database.
 */
export function lostConnection(
  computer: { connectionId?: string | null },
  error: unknown,
): ORPCError<"BAD_REQUEST", undefined> | null {
  const named =
    computer.connectionId &&
    error instanceof Error &&
    FleetReachabilityReasonSchema.safeParse(error.message).success;
  const message = named ? computerConnectionMessage(error) : null;
  return message ? new ORPCError("BAD_REQUEST", { message, cause: error }) : null;
}

/** Use a computer that should be running. Pair it with `rereadWhenGone`. */
export async function onRunningComputer<T>(
  deps: Deps,
  computer: GoneComputer,
  use: () => Promise<T>,
): Promise<T> {
  try {
    return await use();
  } catch (error) {
    if (!isSandboxGoneError(error)) throw lostConnection(computer, error) ?? error;
    await forgetGoneComputer(deps, computer, error);
    throw new ComputerWentAway(error);
  }
}

/**
 * Do the work once more when its computer turned out to be stopped: then the saved files answer.
 * A request that names the computer's generation is told to refresh instead, because stopping
 * starts a new one; the apps then ask again by themselves.
 */
export async function rereadWhenGone<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ComputerWentAway)) throw error;
    return work();
  }
}
