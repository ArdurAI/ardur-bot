import { SERVER_REFUSAL } from "@ardurbot/contracts/desktop-errors";

/**
 * The error for a request that the server did not do. A refusal (4xx) carries the server's own
 * reason, such as what is wrong with a chosen folder, and is marked so that the page shows it as
 * it is. Any other failure has no reason for people.
 */
export function requestError(status: number, body: string): Error {
  if (status >= 400 && status < 500) {
    try {
      const reason: unknown = JSON.parse(body)?.json?.message;
      if (typeof reason === "string" && reason) {
        const refusal = new Error(reason);
        refusal.name = SERVER_REFUSAL;
        return refusal;
      }
    } catch {
      // Not an answer of the server itself, such as a proxy's error page.
    }
  }
  return new Error("The request failed. Check the connection and try again.");
}
