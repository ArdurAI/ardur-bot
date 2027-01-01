import type { PrismaClient } from "@ardurbot/db";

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
    try {
      await prisma.$queryRaw`select 1`;
      return;
    } catch {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, 1_000);
        signal?.addEventListener("abort", finish, { once: true });
      });
    }
  }
}
