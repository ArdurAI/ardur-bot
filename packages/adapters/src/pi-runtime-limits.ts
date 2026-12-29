import { isPrivateOpenAiCompatibleHostname } from "./openai-compatible-url.js";

export {
  DEFAULT_MODEL_MAX_TOKENS,
  REASONING_MODEL_MAX_TOKENS,
  resolveCompletionMaxTokens,
} from "@ardurbot/contracts";

/** How long a model may stay silent before the run counts as hung. */
export const MODEL_STREAM_TIMEOUT_MS = 120_000;
/**
 * For silence that says nothing. A model on the owner's own computer can need minutes to read a
 * prompt before its first word, and native runtimes do not pass on that their model is thinking.
 */
export const LONG_MODEL_STREAM_TIMEOUT_MS = 600_000;
const REQUEST_GRACE_MS = 60_000;
/** The longest silence of any request, for the connection underneath it. */
export const MAX_REQUEST_SILENCE_MS = LONG_MODEL_STREAM_TIMEOUT_MS + REQUEST_GRACE_MS;

/** How long a whole run may stay silent, whichever program runs the model. */
export function runQuietLimitMs(
  runtimeKind: string,
  model: { provider: string; baseUrl?: string },
): number {
  return runtimeKind === "pi" ? modelStreamTimeoutMs(model) : LONG_MODEL_STREAM_TIMEOUT_MS;
}

export function modelStreamTimeoutMs(model: { provider: string; baseUrl?: string }): number {
  if (model.provider === "ollama") return LONG_MODEL_STREAM_TIMEOUT_MS;
  if (!model.baseUrl || !URL.canParse(model.baseUrl)) return MODEL_STREAM_TIMEOUT_MS;
  return isPrivateOpenAiCompatibleHostname(new URL(model.baseUrl).hostname)
    ? LONG_MODEL_STREAM_TIMEOUT_MS
    : MODEL_STREAM_TIMEOUT_MS;
}

/**
 * How long one request may stay silent. Longer than the run's own limit, so that the run ends a
 * hung model with a clear message, before the request is sent a second time.
 */
export function modelRequestTimeoutMs(model: { provider: string; baseUrl?: string }): number {
  return modelStreamTimeoutMs(model) + REQUEST_GRACE_MS;
}
/** One retry keeps a transient blip from killing the turn without outliving the lease. */
export const MODEL_STREAM_MAX_RETRIES = 1;

export const TOOL_RESULT_TEXT_LIMIT = 12_000;

export function clipToolResultText(text: string, limit: number = TOOL_RESULT_TEXT_LIMIT): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * Share one remaining character budget across all text parts.
 * Later text is omitted once the aggregate limit is exhausted; non-text parts stay.
 */
export function clipToolResultContent<T>(
  content: T[],
  limit: number = TOOL_RESULT_TEXT_LIMIT,
): T[] {
  let remaining = limit;
  const clipped: T[] = [];
  for (const part of content) {
    if (
      !part ||
      typeof part !== "object" ||
      !("type" in part) ||
      (part as { type?: unknown }).type !== "text" ||
      !("text" in part)
    ) {
      clipped.push(part);
      continue;
    }
    if (remaining <= 0) continue;
    const text = String((part as { text: unknown }).text);
    if (text.length <= remaining) {
      clipped.push(part);
      remaining -= text.length;
      continue;
    }
    clipped.push({ ...part, text: clipToolResultText(text, remaining) });
    remaining = 0;
  }
  return clipped;
}

/** Prompt tokens providers bill, including cache read/write rather than the uncached remainder. */
export function billedPromptTokens(usage: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens:
      nonNegativeCount(usage.input) +
      nonNegativeCount(usage.cacheRead) +
      nonNegativeCount(usage.cacheWrite),
    outputTokens: nonNegativeCount(usage.output),
  };
}

function nonNegativeCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}
