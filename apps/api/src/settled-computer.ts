import { setTimeout as wait } from "node:timers/promises";
import { ORPCError } from "@orpc/server";

const LOOK_AGAIN_MS = 250;
const LOOKS = 20;

/**
 * A turn marks its computer as starting, and as saving, for a moment. Until that is over, a change
 * could go to the copy of the files that is about to be overwritten.
 */
export async function whenSettled<
  T extends { computer: { kind: string; state: string; providerRef: string | null } | null },
>(resolve: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let look = 1; ; look++) {
    const target = await resolve();
    const { computer } = target;
    // The files of a Docker computer and its saved files are the same folder.
    if (!computer || computer.kind === "docker") return target;
    // After a failure its own files can be newer than the saved ones.
    if (computer.state === "error" && computer.providerRef)
      throw new ORPCError("CONFLICT", { message: "Start the computer first." });
    if (computer.state !== "booting" && computer.state !== "suspending") return target;
    if (look === LOOKS) throw new ORPCError("CONFLICT", { message: "Computer is busy" });
    await wait(LOOK_AGAIN_MS, undefined, { signal });
  }
}
