/** What Postgres and the system say when nothing more fits. `EDQUOT` is one person's share. */
const DISK_FULL_CODES: ReadonlySet<unknown> = new Set(["53100", "ENOSPC", "EDQUOT"]);

/** A model runtime keeps only the text of an error. The database library writes the code there. */
const DISK_FULL_TEXT = /\bCode: `53100`/;

type Layers = {
  message?: unknown;
  code?: unknown;
  originalCode?: unknown;
  cause?: unknown;
  meta?: { driverAdapterError?: unknown };
};

/**
 * Only codes count. A sentence such as "No space left on device" can also come from the computer
 * of a bot, which is another disk.
 */
export function isDiskFull(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const { code, originalCode, cause, meta, message } = error as Layers;
  return (
    DISK_FULL_CODES.has(code) ||
    DISK_FULL_CODES.has(originalCode) ||
    (typeof message === "string" && DISK_FULL_TEXT.test(message)) ||
    isDiskFull(cause, depth + 1) ||
    // A start that failed, and whose clean-up failed too, gives both errors.
    (error instanceof AggregateError && error.errors.some((one) => isDiskFull(one, depth + 1))) ||
    isDiskFull(meta?.driverAdapterError, depth + 1)
  );
}
