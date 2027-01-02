import { DISK_FULL_MESSAGE } from "@ardurbot/contracts";
import { isDiskFull } from "@ardurbot/core";
import { ORPCError } from "@orpc/server";

/** Names a full disk in the answer. Without this it would be "Internal server error". */
export async function sayDiskFull<T>({ next }: { next: () => Promise<T> }): Promise<T> {
  try {
    return await next();
  } catch (error) {
    if (!isDiskFull(error)) throw error;
    throw new ORPCError("INSUFFICIENT_STORAGE", { status: 507, message: DISK_FULL_MESSAGE });
  }
}
