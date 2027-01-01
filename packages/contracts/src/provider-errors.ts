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
export const RUN_STALLED_MESSAGE = "The bot stopped responding. Retry the run.";
export const MODEL_UNREACHABLE_MESSAGE =
  "Could not reach the model. Check your internet connection, or start the model if it runs on your own computer. Then retry.";
export const MODEL_CONNECTION_LOST_MESSAGE =
  "The connection to the model was lost before the answer was complete. Retry the run.";

// Only messages that talk about the model itself offer "Change model"; an unrelated
// "not supported" (an image input, a tool) must not send the user to the model picker.
const MODEL_UNAVAILABLE =
  /\bmodel\b(?:\s+["'`][^"'`\n]+["'`]|\s+[\w./:-]+)?\s+(?:is\s+)?(?:not supported|not available|does not exist|not found|unknown)\b|\bunknown model\b/i;

/** The sentence inside a provider's answer, and what kind of failure it is. */
export function parseProviderError(
  text: string,
  providerErrorKind?: ProviderErrorKind,
): {
  message: string;
  kind: ProviderErrorKind;
} {
  let message = text;
  try {
    // The model library writes the HTTP status in front of the provider's JSON.
    const parsed: unknown = JSON.parse(text.replace(/^\d{3}:?\s+(?=\{)/, ""));
    if (parsed && typeof parsed === "object") {
      if ("detail" in parsed && typeof parsed.detail === "string") {
        message = parsed.detail;
      } else if (
        "error" in parsed &&
        parsed.error &&
        typeof parsed.error === "object" &&
        "message" in parsed.error &&
        typeof parsed.error.message === "string"
      ) {
        message = parsed.error.message;
      } else if ("message" in parsed && typeof parsed.message === "string") {
        message = parsed.message;
      }
    }
  } catch {
    // Plain text and malformed JSON remain readable as received.
  }
  return {
    message,
    kind: providerErrorKind ?? (MODEL_UNAVAILABLE.test(message) ? "model-unavailable" : "other"),
  };
}
