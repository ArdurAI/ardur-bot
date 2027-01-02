import { refusedInput, rpcErrorMessage } from "@ardurbot/core";
import { t } from "./i18n";

/** An RPC failure that carries the server's error code, so callers can name a specific fix.
 * `code` is the ORPC status (e.g. "BAD_REQUEST", or a custom top-level code some routes use);
 * `data` is the error's own `data` payload, some routes' way of attaching a machine-readable
 * code such as `engine-missing` — read it with `errorDataCode` from `@ardurbot/contracts`. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** Only mapped server failures may supply a sentence to the interface. */
export class RpcServerError extends RpcError {}

export function actionMessage(error: unknown, fallback: string): string {
  const limit = refusedInput(error)?.textLimit;
  if (limit !== undefined)
    return t("A text is too long. The limit is {limit} characters.", { limit });
  return error instanceof RpcServerError ? t(rpcErrorMessage(error, fallback)) : fallback;
}

/**
 * Like `actionMessage`, for calls that can also fail in the app itself, such as a file or a
 * paired home: that error's own sentence stays. A lost connection gives the fallback.
 */
export function errorMessage(error: unknown, fallback: string): string {
  if (
    error instanceof RpcError ||
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    !(error instanceof Error) ||
    // A check of the input in the app itself, whose text is a list for programs.
    refusedInput(error)
  )
    return actionMessage(error, fallback);
  return error.message || fallback;
}
