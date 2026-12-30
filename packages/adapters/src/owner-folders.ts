import type { Prisma, PrismaClient } from "@ardurbot/db";
import { readRegisteredFolders } from "@ardurbot/host-runtime/desktop-sandbox";
import { nativeHostOwner } from "./runtimes/native-host.js";

/**
 * The folders the owner let bots use on this computer. A paired computer reports its own. The
 * installed app without a pairing keeps them in a file, which only the app writes.
 */
export async function ownerFolders(
  prisma: PrismaClient | Prisma.TransactionClient,
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const paired = await prisma.hostRegistration.findUnique({ where: { id: "default" } });
  if (paired) return paired.userId === userId ? paired.hostRoots : [];
  const file = env.ARDURBOT_HOST_ROOTS_FILE;
  if (!file || !(await nativeHostOwner(prisma, userId))) return [];
  return readRegisteredFolders(file);
}
