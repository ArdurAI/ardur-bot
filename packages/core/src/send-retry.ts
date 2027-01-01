/** One try to send a message. Kept after a failure, so the next try can reuse its IDs. */
export interface SendAttempt {
  /** What was sent. Null once the person has changed the message. */
  key: string | null;
  nonce: string;
  routineNonces: Record<string, string>;
}

/** A new random ID. Browsers leave `randomUUID` out on a page opened over plain http. */
export function newClientNonce(): string {
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === "function") return webCrypto.randomUUID();
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    const bytes = webCrypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The same message after a failure keeps its ID, so the server cannot store it twice. A routine
 * that may already have started keeps its ID even when the text around it changed.
 */
export function sendAttempt(
  failed: SendAttempt | null,
  key: string,
  routineIds: readonly string[],
): SendAttempt {
  const nonce = failed?.key === key ? failed.nonce : newClientNonce();
  return {
    key,
    nonce,
    routineNonces: Object.fromEntries(
      routineIds.map((id) => [id, failed?.routineNonces[id] ?? nonce]),
    ),
  };
}

/** A changed draft is a new message, even with the same words. Its routines may have started. */
export function forgetChangedSend(
  failed: SendAttempt | null,
  mentions: readonly { kind: string; id: string }[],
): SendAttempt | null {
  if (!failed) return null;
  const routineNonces = Object.fromEntries(
    Object.entries(failed.routineNonces).filter(([id]) =>
      mentions.some((mention) => mention.kind === "routine" && mention.id === id),
    ),
  );
  return Object.keys(routineNonces).length
    ? { key: null, nonce: failed.nonce, routineNonces }
    : null;
}
