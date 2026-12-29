import { ORPCError } from "@orpc/server";

/**
 * Runs checks of something a person added: a ZIP, a folder, a manifest or a repository. They
 * throw plain sentences written for that person, which would otherwise arrive as "Internal
 * server error". Keep anything that can fail for another reason out of here.
 */
export async function readableCheck<T>(check: () => T | Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    // System errors carry a code, and their text can name paths on the server.
    if (error instanceof Error && error.constructor === Error && !("code" in error))
      throw new ORPCError("BAD_REQUEST", { message: error.message, cause: error });
    throw error;
  }
}
