import type { PrismaClient } from "./client.js";
import { Prisma } from "./generated/prisma/client.js";

type Scope = { spaceId: string; userId: string };

/**
 * The newest run of each bot. Prisma applies `distinct` after it has read every matching row,
 * so a space with a long history would load all of its runs; the database picks them here.
 */
export async function newestRunIds(
  prisma: Pick<PrismaClient, "$queryRaw">,
  scope: Scope,
  botIds?: string[],
): Promise<string[]> {
  const bots = botIds ? Prisma.sql`AND "botId" IN (${Prisma.join(botIds)})` : Prisma.empty;
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON ("botId") id
    FROM "runs"
    WHERE "spaceId" = ${scope.spaceId} AND "userId" = ${scope.userId} ${bots}
    ORDER BY "botId", "createdAt" DESC, id DESC`;
  return rows.map((row) => row.id);
}

/**
 * The newest handed-over task of each acting bot, chosen by the database like the runs above.
 * Tasks of a comparison are not handed over by anyone, so they do not count.
 */
export async function newestDelegationIds(
  prisma: Pick<PrismaClient, "$queryRaw">,
  scope: Scope,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON ("actingBotId") id
    FROM "delegations"
    WHERE "spaceId" = ${scope.spaceId} AND "userId" = ${scope.userId} AND "comparisonId" IS NULL
    ORDER BY "actingBotId", "createdAt" DESC, id DESC`;
  return rows.map((row) => row.id);
}
