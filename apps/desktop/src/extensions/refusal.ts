/**
 * What to say when the server did not do what this app asked. A refusal (4xx) carries the server's
 * own reason, such as what is wrong with a chosen folder. Any other failure has none for people.
 */
export function refusalReason(status: number, body: string): string {
  if (status >= 400 && status < 500) {
    try {
      const reason: unknown = JSON.parse(body)?.json?.message;
      if (typeof reason === "string" && reason) return reason;
    } catch {
      // Not an answer of the server itself, such as a proxy's error page.
    }
  }
  return "The request failed. Check the connection and try again.";
}
