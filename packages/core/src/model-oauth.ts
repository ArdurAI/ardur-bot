import { abortableDelay } from "./async.js";
import { refusedByServer } from "./rpc-error-message.js";

export type ModelOAuthCompletion =
  | { status: "pending" }
  | { status: "ready" }
  | { status: "error"; error: string };

type OAuthControllerRef = { current: AbortController | null };

export function cancelModelOAuthAttempt(ref: OAuthControllerRef, reset: () => void) {
  const controller = ref.current;
  controller?.abort();
  if (ref.current !== controller) return;
  ref.current = null;
  reset();
}

export function finishModelOAuthAttempt(
  ref: OAuthControllerRef,
  controller: AbortController,
  resetBusy: () => void,
) {
  if (ref.current !== controller) return;
  ref.current = null;
  resetBusy();
}

export async function waitForModelOAuthCompletion(
  complete: () => Promise<ModelOAuthCompletion>,
  options: { signal?: AbortSignal; attempts?: number; pollIntervalMs?: number } = {},
): Promise<{ status: "ready" }> {
  const attempts = options.attempts ?? 180;
  const pollIntervalMs = options.pollIntervalMs ?? 5000;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    throwIfAborted(options.signal);
    // One lost request must not end a sign-in that goes on in the browser.
    const result = await complete().catch((error: unknown) => {
      if (refusedByServer(error)) throw error;
      return null;
    });
    throwIfAborted(options.signal);
    if (result?.status === "ready") return result;
    if (result?.status === "error") throw new Error(result.error);
    if (attempt < attempts) await abortableDelay(pollIntervalMs, options.signal);
  }
  throw new Error("Sign-in timed out. Try again.");
}

/**
 * Saves the account of a finished sign-in. The server repeats its answer, so a lost one is asked
 * for again. A conflict means that the first request is still being worked on.
 */
export async function saveModelOAuth<T>(
  finish: () => Promise<T>,
  options: { signal?: AbortSignal; attempts?: number; pollIntervalMs?: number } = {},
): Promise<T> {
  const attempts = options.attempts ?? 6;
  for (let attempt = 1; ; attempt += 1) {
    throwIfAborted(options.signal);
    try {
      return await finish();
    } catch (error) {
      throwIfAborted(options.signal);
      const working = (error as { code?: unknown } | null)?.code === "CONFLICT";
      if (attempt >= attempts || (refusedByServer(error) && !working)) throw error;
    }
    await abortableDelay(options.pollIntervalMs ?? 5000, options.signal);
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("OAuth polling cancelled");
}
