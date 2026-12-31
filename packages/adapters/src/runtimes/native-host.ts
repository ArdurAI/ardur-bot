import type { Prisma, PrismaClient } from "@ardurbot/db";

/** Until host pairing exists, one OS login must not become every server user's subscription. */
export async function nativeHostOwner(
  prisma: PrismaClient | Prisma.TransactionClient,
  userId: string,
): Promise<boolean> {
  if (process.env.ARDURBOT_HOST_BRIDGE === "api") {
    const registration = await prisma.hostRegistration.findUnique({ where: { id: "default" } });
    return registration?.userId === userId;
  }
  const users = await prisma.user.findMany({ select: { id: true }, take: 2 });
  return users.length === 1 && users[0]?.id === userId;
}
export const NATIVE_HOST_OWNER_MESSAGE =
  "Native runtimes need a single-user host for now. Choose another runtime.";
