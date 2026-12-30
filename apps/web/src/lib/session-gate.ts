export interface SessionGateInput {
  data: { user?: unknown } | null | undefined;
  isPending: boolean;
  error: { status?: number } | null;
}

export type SessionGate = "loading" | "unreachable" | "authenticated" | "anonymous";

/**
 * A failed session fetch is not a sign-out. Better Auth keeps the last known
 * session on a network error, but a cold load has nothing to keep, and its
 * refresh manager only polls once a session exists — so a request that fails
 * before the first success never retries. Routing that state to sign-in signs
 * out a user whose cookie is still valid, so it is reported separately.
 */
export function sessionGate(session: SessionGateInput): SessionGate {
  if (session.data?.user) return "authenticated";
  if (session.isPending) return "loading";
  // 401 is the server answering: there is genuinely no session.
  if (session.error && session.error.status !== 401) return "unreachable";
  return "anonymous";
}

/**
 * While signed out, Better Auth asks again whenever the tab becomes visible, and reports that as
 * pending without data. That looks like a cold "loading", which would unmount the page: a form
 * somebody is filling in would be emptied, and the reconnect screen would lose its backoff. Keep
 * the answer from before until there is a new one.
 */
export function heldSessionGate(gate: SessionGate, previous: SessionGate): SessionGate {
  const held = previous === "unreachable" || previous === "anonymous";
  return gate === "loading" && held ? previous : gate;
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 15_000;

/** Exponential backoff for retrying an unreachable session lookup. */
export function sessionRetryDelayMs(attempt: number): number {
  const exponent = Math.max(0, attempt);
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** exponent);
}
