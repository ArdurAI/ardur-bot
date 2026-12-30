import { HERMES_CONTEXT_LIMIT_MESSAGE } from "@ardurbot/contracts";
import { rpcErrorMessage } from "@ardurbot/core";
import { i18n } from "@lingui/core";
import { ORPCError } from "@orpc/client";

/**
 * The server's own sentence when a request failed for a reason worth saying, or the given
 * fallback. Its code decides: an error the server did not map never shows its text.
 */
export function actionMessage(error: unknown, fallback: string): string {
  const message = error instanceof ORPCError ? rpcErrorMessage(error, fallback) : fallback;
  return message === HERMES_CONTEXT_LIMIT_MESSAGE ? i18n._(HERMES_CONTEXT_LIMIT_MESSAGE) : message;
}

/** The server looked at the request and said no, so sending the same one again cannot help. */
export function wasRefused(error: unknown): boolean {
  return (
    error instanceof ORPCError &&
    (error.code === "CONFLICT" || error.code === "PRECONDITION_FAILED")
  );
}

/**
 * Like `actionMessage`, for calls that can also fail in the app itself, such as a microphone or a
 * file: that error's own sentence stays. A lost connection gives the fallback instead of the
 * browser's "Failed to fetch".
 */
export function errorMessage(error: unknown, fallback: string): string {
  if (
    error instanceof ORPCError ||
    error instanceof TypeError ||
    !(error instanceof Error) ||
    // The client's own text when the connection drops in the middle of an answer.
    error.message.startsWith("Cannot parse response body")
  )
    return actionMessage(error, fallback);
  return error.message || fallback;
}
