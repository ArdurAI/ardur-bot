import type { PrismaClient } from "@ardurbot/db";

const PAUSE_MS = 1_000;
/** A connection that vanished without a word never answers. The next question gets a new one. */
const QUESTION_MS = 10_000;

/**
 * Waits until the database answers a query. Gives up after `timeoutMs` or when `signal` aborts;
 * the caller's next query then fails as it would have without the wait.
 */
export async function waitForDatabase(
  prisma: Pick<PrismaClient, "$queryRaw">,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
): Promise<void> {
  const giveUpAt = Date.now() + timeoutMs;
  while (!signal?.aborted && Date.now() < giveUpAt) {
    const limit = Math.min(QUESTION_MS, giveUpAt - Date.now());
    if (await answered(prisma.$queryRaw`select 1`, limit, signal)) return;
    await answered(new Promise(() => {}), PAUSE_MS, signal);
  }
}

function answered(question: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const finish = (answer: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(answer);
    };
    const stop = () => finish(false);
    const timer = setTimeout(stop, ms);
    signal?.addEventListener("abort", stop, { once: true });
    question.then(() => finish(true), stop);
  });
}
