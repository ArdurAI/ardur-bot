import { randomBytes } from "node:crypto";
import { isMessagingEmail } from "@ardurbot/core";
import type { Auth } from "./index.js";

const LIFETIME_MS = 60 * 60 * 1000;

/** What the page for a new password needs. It works once, and the library ends the sign-ins. */
export async function passwordResetToken(
  auth: Auth,
  userId: string,
  lifetimeMs: number,
): Promise<string> {
  const { internalAdapter } = await auth.$context;
  const token = randomBytes(24).toString("hex");
  await internalAdapter.createVerificationValue({
    identifier: `reset-password:${token}`,
    value: userId,
    expiresAt: new Date(Date.now() + lifetimeMs),
  });
  return token;
}

/**
 * A link that sets a new password, for a server that sends no email. It is the link of the email:
 * it works once, for an hour, and ends the person's other sign-ins. Only for a caller that controls
 * the server already. Null when nobody signs in with this address.
 */
export async function passwordResetLink(
  auth: Auth,
  webOrigin: string,
  email: string,
): Promise<string | null> {
  const { internalAdapter } = await auth.$context;
  const found = await internalAdapter.findUserByEmail(email.trim());
  if (!found || isMessagingEmail(found.user.email)) return null;
  const token = await passwordResetToken(auth, found.user.id, LIFETIME_MS);
  const link = new URL("/reset-password", webOrigin);
  link.searchParams.set("token", token);
  return link.href;
}
