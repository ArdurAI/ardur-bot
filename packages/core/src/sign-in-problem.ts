export type SignInProblem =
  | "credentials"
  | "email"
  | "taken"
  | "password-length"
  | "password"
  | "reset-link"
  | "unconfirmed"
  | "wait";

const PROBLEMS = new Map<string, SignInProblem>([
  ["INVALID_EMAIL_OR_PASSWORD", "credentials"],
  ["INVALID_EMAIL", "email"],
  ["USER_ALREADY_EXISTS", "taken"],
  ["USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", "taken"],
  ["PASSWORD_TOO_SHORT", "password-length"],
  ["PASSWORD_TOO_LONG", "password-length"],
  ["INVALID_PASSWORD", "password"],
  ["INVALID_TOKEN", "reset-link"],
  ["TOKEN_EXPIRED", "reset-link"],
  ["EMAIL_NOT_VERIFIED", "unconfirmed"],
]);

/**
 * What the account service refused. Its own texts are English only, and some are for programs
 * ("[body.email] Invalid email address"). Both apps have a sentence for each of these.
 */
export function signInProblem(status: number, answer: unknown): SignInProblem | undefined {
  if (status === 429) return "wait";
  const { code, message } = (answer ?? {}) as { code?: unknown; message?: unknown };
  if (code === "VALIDATION_ERROR" && typeof message === "string") {
    if (message.includes("body.email]")) return "email";
    if (message.includes("body.password]")) return "password-length";
  }
  return typeof code === "string" ? PROBLEMS.get(code) : undefined;
}
