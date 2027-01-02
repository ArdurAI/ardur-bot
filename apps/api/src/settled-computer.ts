import { setTimeout as wait } from "node:timers/promises";
import { ORPCError } from "@orpc/server";

const LOOK_AGAIN_MS = 250;
const SHORT_MS = 5_000;

type Target = { computer: { kind: string; state: string; providerRef: string | null } | null };

/** A turn marks its computer as starting, and as saving, for a moment. */
export function isChanging(computer: Target["computer"]): boolean {
  return computer?.state === "booting" || computer?.state === "suspending";
}

/** Looks again until the time is over, and gives what the last look found. */
async function lookUntil<T>(
  resolve: () => Promise<T>,
  done: (target: T) => boolean,
  signal?: AbortSignal,
  forMs = SHORT_MS,
): Promise<T> {
  for (let waited = 0; ; waited += LOOK_AGAIN_MS) {
    const target = await resolve();
    if (waited >= forMs || done(target)) return target;
    await wait(LOOK_AGAIN_MS, undefined, { signal });
  }
}

/** Gives a running computer a moment when a turn has marked it. The caller checks the state. */
export function afterMoment<T extends Target>(
  resolve: () => Promise<T>,
  signal?: AbortSignal,
  forMs?: number,
): Promise<T> {
  return lookUntil(
    resolve,
    ({ computer }) => !computer?.providerRef || !isChanging(computer),
    signal,
    forMs,
  );
}

/** Until a turn is done with the mark, a change could go to files that are about to be overwritten. */
export async function whenSettled<T extends Target>(
  resolve: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const settled = ({ computer }: T) => {
    // The files of a Docker computer and its saved files are the same folder.
    if (!computer || computer.kind === "docker") return true;
    // After a failure its own files can be newer than the saved ones.
    if (computer.state === "error" && computer.providerRef)
      throw new ORPCError("CONFLICT", { message: "Start the computer first." });
    return !isChanging(computer);
  };
  const target = await lookUntil(resolve, settled, signal);
  if (!settled(target)) throw new ORPCError("CONFLICT", { message: "Computer is busy" });
  return target;
}
