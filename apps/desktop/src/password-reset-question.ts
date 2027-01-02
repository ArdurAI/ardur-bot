import type { ChildProcess } from "node:child_process";
import type { PasswordResetQuestion } from "@ardurbot/contracts/password-reset-channel";
import { passwordResetAnswer } from "@ardurbot/contracts/password-reset-channel";

/** Asks the API that this app started. Its channel has no address that anybody else could use. */
export function askPasswordReset(
  api: ChildProcess,
  question: PasswordResetQuestion,
  id: string,
  timeoutMs = 5_000,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const end = () => {
      clearTimeout(timer);
      api.off("message", hear);
    };
    const fail = () => {
      end();
      reject(new Error("The API did not answer."));
    };
    const hear = (message: unknown) => {
      const answer = passwordResetAnswer(message, id);
      if (!answer) return;
      end();
      resolve(answer.value);
    };
    const timer = setTimeout(fail, timeoutMs);
    api.on("message", hear);
    api.send({ passwordReset: question, id }, (error) => {
      if (error) fail();
    });
  });
}
