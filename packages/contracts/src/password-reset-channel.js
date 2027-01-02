/**
 * What the desktop app asks the API it started, over the channel between the two processes. First
 * whose password it is, and after the person agreed, the token for the page that sets a new one.
 * Nobody else can ask: the channel has no address.
 */
const QUESTIONS = ["account", "token"];

/** @returns {{ id: string, question: "account" | "token" } | null} */
export function passwordResetQuestion(message) {
  const { passwordReset: question, id } = Object(message);
  return QUESTIONS.includes(question) && typeof id === "string" && id.length <= 64
    ? { id, question }
    : null;
}

/** @returns {{ value: string | null } | null} */
export function passwordResetAnswer(message, id) {
  const { passwordReset: kind, id: answered, value } = Object(message);
  if (kind !== "answer" || answered !== id) return null;
  return value === null || (typeof value === "string" && value.length <= 320) ? { value } : null;
}
