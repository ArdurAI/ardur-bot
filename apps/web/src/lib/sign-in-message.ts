import type { SignInProblem } from "@ardurbot/core";
import { signInProblem } from "@ardurbot/core";
import { t } from "@lingui/core/macro";

function sentence(problem: SignInProblem): string {
  switch (problem) {
    case "credentials":
      return t`The email or password is wrong.`;
    case "email":
      return t`This is not a valid email address.`;
    case "taken":
      return t`An account with this email already exists.`;
    case "password-length":
      return t`The password needs 8 to 128 characters.`;
    case "password":
      return t`The current password is wrong.`;
    case "reset-link":
      return t`This reset link is invalid or expired`;
    case "unconfirmed":
      return t`Open the link we emailed you to confirm your address.`;
    case "wait":
      return t`Too many tries. Wait a moment and try again.`;
  }
}

/** A sentence for a refused sign-in, sign-up or password change. */
export function signInMessage(
  error: { status: number; code?: string; message?: string },
  fallback: string,
): string {
  const problem = signInProblem(error.status, error);
  return problem ? sentence(problem) : (error.message ?? fallback);
}
