import { t } from "@lingui/core/macro";
import { ORPCError } from "@orpc/client";

/**
 * Apply recreates the API container mid-request. ORPC then surfaces a generic transport
 * failure instead of the sidecar's completed run. Treat those as "wait for the new API".
 */
export function isLikelyUpdaterRecreateDisconnect(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Update calls never answer above 500 themselves: a proxy lost the server, or stopped waiting.
  if (error instanceof ORPCError && error.status > 500) return true;
  const message = error.message.toLowerCase();
  return (
    message.includes("failed to fetch") ||
    // The connection dropped in the middle of the answer.
    message.startsWith("cannot parse response body") ||
    message.includes("networkerror") ||
    message.includes("network request failed") ||
    message.includes("load failed") ||
    message.includes("fetch failed") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("socket hang up") ||
    message.includes("aborted") ||
    message.includes("the operation was aborted")
  );
}

export type RecreateLastRun = { ok: boolean; finishedAt: string | null };

/**
 * What the updater says about the update that is being followed. Only a run that finished since
 * then counts: the image tag is written before the services are replaced, so it proves nothing.
 */
export function confirmUpdaterRecreate(input: {
  finishedBefore: string | null;
  running: boolean;
  supported: boolean;
  installKind: string;
  lastRun: RecreateLastRun | null;
}): "waiting" | "running" | "unchanged" | "changed" | "failed" {
  if (input.supported !== true || input.installKind !== "sidecar") return "waiting";
  if (input.running) return "running";
  const run = input.lastRun;
  if (!run || run.finishedAt === null) return "waiting";
  if (run.finishedAt === input.finishedBefore) return "unchanged";
  return run.ok ? "changed" : "failed";
}

/** What to tell the person when the wait after an update ends without an answer. */
export function recreateWaitTimeoutError(input: { sawApi: boolean; sawSidecar: boolean }): Error {
  if (input.sawSidecar)
    return new Error(
      t`The update is taking longer than expected. Refresh this page in a few minutes.`,
    );
  if (input.sawApi)
    return new Error(
      t`The server is back, but its update service does not answer. Check the server's logs.`,
    );
  return new Error(t`The server did not come back. The updater's log says why.`);
}
