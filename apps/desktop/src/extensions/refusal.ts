import { SERVER_REFUSAL } from "@ardurbot/contracts/desktop-errors";

/**
 * The error for a request that the server did not do. The server's own reason, such as what is
 * wrong with a chosen folder, is marked so that the page shows it as it is. Any other failure has
 * no reason for people.
 */
export function requestError(status: number, body: string): Error {
  try {
    const { code, message } = JSON.parse(body).json;
    // "Forbidden" and the like only repeat the code in words.
    const bare = String(message).trim().toUpperCase().replace(/\s+/g, "_") === code;
    if (status >= 400 && status < 500 && typeof message === "string" && message && !bare) {
      const refusal = new Error(message);
      refusal.name = SERVER_REFUSAL;
      return refusal;
    }
  } catch {
    // Not an answer of the server itself, such as a proxy's error page.
  }
  return new Error("The request failed. Check the connection and try again.");
}
