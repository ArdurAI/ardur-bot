import type { Auth } from "@ardurbot/auth";
import { passwordResetToken } from "@ardurbot/auth";
import type { PasswordResetQuestion } from "@ardurbot/contracts/password-reset-channel";
import { passwordResetQuestion } from "@ardurbot/contracts/password-reset-channel";
import { isMessagingEmail } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { getLogger } from "@ardurbot/logging";

/** The app opens the page at once, so the token needs no more. */
const LIFETIME_MS = 10 * 60 * 1000;

export type OwnerPasswordReset = Record<PasswordResetQuestion, () => Promise<string | null>>;

/** Only for the owner: another person at this computer must not get into somebody's account. */
export function ownerPasswordReset(prisma: PrismaClient, auth: Auth): OwnerPasswordReset {
  const owner = async () => {
    const settings = await prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { ownerUserId: true },
    });
    if (!settings?.ownerUserId) return null;
    const user = await prisma.user.findUnique({
      where: { id: settings.ownerUserId },
      select: { id: true, email: true },
    });
    return user && !isMessagingEmail(user.email) ? user : null;
  };
  return {
    account: async () => (await owner())?.email ?? null,
    token: async () => {
      const user = await owner();
      return user ? passwordResetToken(auth, user.id, LIFETIME_MS) : null;
    },
  };
}

/** Answers the desktop app that started this process, and nobody else. */
export function answerPasswordReset(
  app: Pick<NodeJS.Process, "on" | "send">,
  reset: OwnerPasswordReset,
): void {
  if (!app.send) return;
  app.on("message", async (message: unknown) => {
    const asked = passwordResetQuestion(message);
    if (!asked) return;
    const value = await reset[asked.question]().catch((error: unknown) => {
      getLogger().error("password reset failed", error);
      return null;
    });
    // The app can be gone by now.
    app.send?.({ passwordReset: "answer", id: asked.id, value }, () => undefined);
  });
}
