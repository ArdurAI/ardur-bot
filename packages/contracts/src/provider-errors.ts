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
