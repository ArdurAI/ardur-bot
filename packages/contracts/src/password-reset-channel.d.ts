export type PasswordResetQuestion = "account" | "token";
export function passwordResetQuestion(
  message: unknown,
): { id: string; question: PasswordResetQuestion } | null;
export function passwordResetAnswer(message: unknown, id: string): { value: string | null } | null;
