import type { OutsideSource } from "@ardurbot/core";
import { outsideSource } from "@ardurbot/core";
import type { Prisma } from "./client.js";

/**
 * A run that continues a request from outside keeps that source, so it asks the owner before it
 * changes anything, like the run it came from.
 */
export async function inheritedOutsideSource(
  tx: Prisma.TransactionClient,
  runIds: readonly (string | null | undefined)[],
): Promise<{ outsideSource?: OutsideSource }> {
  const ids = runIds.filter((id): id is string => Boolean(id));
  if (!ids.length) return {};
  const runs = await tx.run.findMany({
    where: { id: { in: ids } },
    select: { trigger: true, outsideSource: true, sourceMessage: { select: { blocks: true } } },
    orderBy: { createdAt: "asc" },
  });
  const source = runs.map(outsideSource).find(Boolean);
  return source ? { outsideSource: source } : {};
}
