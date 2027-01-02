/**
 * Codes the server raises with a sentence of its own for people, such as a busy board or a bot
 * that cannot reach it. Any other code carries only generic text: INTERNAL_SERVER_ERROR above
 * all, which is what every error the server did not map becomes.
 */
const USER_FACING_RPC_CODES = new Set([
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "TOO_MANY_REQUESTS",
  "INSUFFICIENT_STORAGE",
]);

/** These say when to ask again, not that the request itself was wrong. */
const ASK_AGAIN_LATER = new Set(["TOO_MANY_REQUESTS", "INSUFFICIENT_STORAGE"]);

/** What the request library says about every input a contract refuses. No sentence for people. */
const REFUSED_INPUT = "Input validation failed";

/**
 * The server's sentence for a failed request, or the caller's fallback when the error's code
 * has none. A bare error with a user-facing code carries only that code in words ("Forbidden",
 * "Not Found"), so it falls back too.
 */
export function rpcErrorMessage(
  error: { code?: string; message: string },
  fallback: string,
): string {
  if (!error.code || !USER_FACING_RPC_CODES.has(error.code) || !error.message) return fallback;
  return error.message === REFUSED_INPUT ||
    error.message.trim().toUpperCase().replace(/\s+/g, "_") === error.code
    ? fallback
    : error.message;
}

/**
 * Whether the server itself refused the request. A lost connection, a server error, a full disk
 * and a request that came too soon say nothing about the thing that was asked for, so it can be asked again.
 */
export function refusedByServer(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && !ASK_AGAIN_LATER.has(code) && USER_FACING_RPC_CODES.has(code);
}

/** What a schema refused: in the server's answer, or from the same check in the app itself. */
export function refusedInput(error: unknown): { textLimit?: number } | undefined {
  const source = error as { issues?: unknown; data?: { issues?: unknown } } | null | undefined;
  const issues = source?.issues ?? source?.data?.issues;
  if (!Array.isArray(issues)) return undefined;
  const long = issues.find(
    (issue) =>
      issue?.code === "too_big" && issue.origin === "string" && typeof issue.maximum === "number",
  );
  return long ? { textLimit: long.maximum } : {};
}

/**
 * Waits for a deletion. "Not found" counts as done: the first answer may have been lost, or
 * another device was faster, and trying again would fail for ever.
 */
export async function deletedOrGone(deletion: Promise<unknown>): Promise<void> {
  try {
    await deletion;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "NOT_FOUND")) throw error;
    // The 404 page of a proxy gets the same code, and only then the answer itself is in `data`.
    if ("data" in error && error.data !== undefined) throw error;
  }
}
