import { refusedInput, rpcErrorMessage } from "@ardurbot/core";
import { t } from "@lingui/core/macro";
import { ORPCError } from "@orpc/client";
import { computerFailureText } from "./computer-failure";
import { hermesContextMessage } from "./hermes-refusal";

/**
 * The server's own sentence when a request failed for a reason worth saying, or the given
 * fallback. Its code decides: an error the server did not map never shows its text.
 */
export function actionMessage(error: unknown, fallback: string): string {
  const limit = refusedInput(error)?.textLimit;
  if (limit !== undefined) return t`A text is too long. The limit is ${limit} characters.`;
  if (!(error instanceof ORPCError)) return fallback;
  const message = rpcErrorMessage(error, fallback);
  return computerFailureText(message) ?? hermesContextMessage(message);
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
    // A check of the input in the app itself, whose text is a list for programs.
    refusedInput(error) ||
    // The client's own text when the connection drops in the middle of an answer.
    error.message.startsWith("Cannot parse response body")
  )
    return actionMessage(error, fallback);
  return error.message || fallback;
}
