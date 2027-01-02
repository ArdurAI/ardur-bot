import * as z from "zod";
import { RuntimeProblemSchema } from "./runtime-pins.js";

export const ProviderErrorKindSchema = z.enum(["model-unavailable", "auth", "rate-limit", "other"]);
export type ProviderErrorKind = z.infer<typeof ProviderErrorKindSchema>;

/** Older run.failed events may contain only error, or no error at all. */
export const RunFailurePayloadSchema = z.object({
  error: z.string().optional(),
  runtimeProblem: RuntimeProblemSchema.optional(),
  providerErrorKind: ProviderErrorKindSchema.optional(),
});
export type RunFailurePayload = z.infer<typeof RunFailurePayloadSchema>;

/** Fixed safe copy shared by the worker and failure banners. */
export const COMPUTER_BOOT_FAILED_MESSAGE = "Computer failed to boot";
export const COMPUTER_UNREACHABLE_MESSAGE =
  "Could not reach this bot's computer. Check that it is on and connected, then retry.";
/** It answers, but the sign-in or its key is the problem. Computers names the cause. */
export const COMPUTER_NOT_CONNECTED_MESSAGE =
  "Could not connect to this bot's computer. To see why, the owner of this server can test it in Settings → Computers.";
/** Only a person can free space, and until then nothing can be saved. */
export const DISK_FULL_MESSAGE =
  "The disk of the computer that runs Ardur is full. Free some space there, then try again.";
export const RUN_STALLED_MESSAGE = "The bot stopped responding. Retry the run.";
export const MODEL_UNREACHABLE_MESSAGE =
  "Could not reach the model. Check your internet connection, or start the model if it runs on your own computer. Then retry.";
export const MODEL_CONNECTION_LOST_MESSAGE =
  "The connection to the model was lost before the answer was complete. Retry the run.";

// Only messages that talk about the model itself offer "Change model"; an unrelated
// "not supported" (an image input, a tool) must not send the user to the model picker.
const MODEL_UNAVAILABLE =
  /\bmodel\b(?:\s+["'`][^"'`\n]+["'`]|\s+[\w./:-]+)?\s+(?:is\s+)?(?:not supported|not available|does not exist|not found|unknown)\b|\bunknown model\b/i;

const HTTP_STATUS = /^(?:[\w .-]{1,60} error \()?(\d{3})\)?(?::\s*|\s+)/i;

/**
 * Takes a provider's refusal apart. The model library writes the HTTP status in front of the
 * answer, as "401: {…}", "401 {…}" or "OpenAI API error (401): {…}". A second line can follow.
 */
export function readProviderAnswer(text: string): { status?: number; body?: unknown } {
  const found = HTTP_STATUS.exec(text);
  const status = found ? Number(found[1]) : undefined;
  const answer = text.slice(found?.[0].length ?? 0);
  for (const candidate of [answer, answer.split("\n", 1)[0]!]) {
    try {
      return { status, body: JSON.parse(candidate) };
    } catch {
      // Plain text has no body to read.
    }
  }
  return { status };
}

/** The sentence inside a provider's answer, and what kind of failure it is. */
export function parseProviderError(
  text: string,
  providerErrorKind?: ProviderErrorKind,
): {
  message: string;
  kind: ProviderErrorKind;
} {
  // Plain text and malformed JSON remain readable as received.
  let message = text;
  const { body } = readProviderAnswer(text);
  if (body && typeof body === "object") {
    if ("detail" in body && typeof body.detail === "string") {
      message = body.detail;
    } else if (
      "error" in body &&
      body.error &&
      typeof body.error === "object" &&
      "message" in body.error &&
      typeof body.error.message === "string"
    ) {
      message = body.error.message;
    } else if ("message" in body && typeof body.message === "string") {
      message = body.message;
    }
  }
  return {
    message,
    kind: providerErrorKind ?? (MODEL_UNAVAILABLE.test(message) ? "model-unavailable" : "other"),
  };
}
