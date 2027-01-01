import { RunFailurePayloadSchema } from "@ardurbot/contracts";
import type { Prisma } from "@ardurbot/db";

type FailedRun = { id: string; threadId: string; status: string };

function readFailure(payload: unknown) {
  const failure = RunFailurePayloadSchema.safeParse(payload).data;
  return failure
    ? { providerErrorKind: failure.providerErrorKind, runtimeProblem: failure.runtimeProblem }
    : undefined;
}

/** Recover the classification after a page reload without a run-table migration. */
export async function storedRunFailure(
  tx: Pick<Prisma.TransactionClient, "event">,
  run: FailedRun | null,
) {
  if (run?.status !== "failed") return undefined;
  const event = await tx.event.findFirst({
    where: { runId: run.id, threadId: run.threadId, type: "run.failed" },
    orderBy: { seq: "desc" },
    select: { payload: true },
  });
  return readFailure(event?.payload);
}

/** The same for a list of runs, with one question to the database. */
export async function storedRunFailures(
  tx: Pick<Prisma.TransactionClient, "event">,
  runs: readonly FailedRun[],
) {
  const failed = runs.filter((run) => run.status === "failed");
  if (!failed.length) return new Map<string | null, ReturnType<typeof readFailure>>();
  const events = await tx.event.findMany({
    where: {
      type: "run.failed",
      OR: failed.map((run) => ({ runId: run.id, threadId: run.threadId })),
    },
    orderBy: { seq: "asc" },
    select: { runId: true, payload: true },
  });
  // The last one of a run wins.
  return new Map(events.map((event) => [event.runId, readFailure(event.payload)]));
}

export async function storedRunFailureKind(...args: Parameters<typeof storedRunFailure>) {
  return (await storedRunFailure(...args))?.providerErrorKind;
}
