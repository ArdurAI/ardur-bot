import {
  MemoryAccessError,
  MemoryConflictError,
  MemoryGenerationError,
  MemoryRepositoryChangedError,
} from "@ardurbot/adapter-kit";
import type { Actor } from "@ardurbot/contracts";
import {
  MEMORY_REVIEW_UNAVAILABLE_MESSAGE,
  MODEL_LOCALITY_DENIED_MESSAGE,
  RuntimePinError,
} from "@ardurbot/contracts";
import { IsolationError } from "@ardurbot/db";
import { MemoryRedactionError } from "@ardurbot/memory";
import { ORPCError } from "@orpc/server";

export function memoryContext(actor: Actor) {
  return {
    spaceId: actor.spaceId,
    userId: actor.userId,
    operationId: "memory",
    traceId: "memory",
    signal: new AbortController().signal,
  };
}
export async function memoryRpc<T>(
  action: () => Promise<T>,
  failure = "Could not complete this memory operation. Check the document and try again.",
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ORPCError || error instanceof IsolationError) throw error;
    if (error instanceof RuntimePinError && error.problem.code === "locality-denied")
      throw new ORPCError("FORBIDDEN", {
        message: MODEL_LOCALITY_DENIED_MESSAGE,
        data: { code: "locality-denied" },
      });
    if (error instanceof Error && error.message === MEMORY_REVIEW_UNAVAILABLE_MESSAGE)
      throw new ORPCError("BAD_REQUEST", { message: MEMORY_REVIEW_UNAVAILABLE_MESSAGE });
    if (error instanceof MemoryAccessError)
      throw new ORPCError("FORBIDDEN", { message: error.message });
    if (error instanceof MemoryConflictError || error instanceof MemoryGenerationError)
      throw new ORPCError("CONFLICT", { message: error.message });
    if (error instanceof MemoryRepositoryChangedError)
      throw new ORPCError("PRECONDITION_FAILED", { message: error.message });
    if (error instanceof MemoryRedactionError)
      throw new ORPCError("BAD_REQUEST", {
        message: error.message,
        data: {
          code: "MEMORY_CREDENTIAL_LINE",
          lineNumber: error.lineNumber,
          maskedLine: error.maskedLine,
        },
      });
    if (
      error instanceof Error &&
      error.message === "Split this import into at most three sections."
    )
      throw new ORPCError("BAD_REQUEST", {
        message: error.message,
        data: { code: "MEMORY_IMPORT_SECTION_LIMIT" },
      });
    // Filenames, content, credentials, and provider responses never reach RPC errors.
    throw new ORPCError("BAD_REQUEST", { message: failure });
  }
}
