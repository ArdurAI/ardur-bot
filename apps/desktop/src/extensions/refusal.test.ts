import { expect, it } from "vitest";
import { requestError } from "./refusal.js";

const general = "Error: The request failed. Check the connection and try again.";
const body = (code: string, message: unknown) => JSON.stringify({ json: { code, message } });

it("passes on why the server refused, and nothing about a fault", () => {
  const reason = "marketplace.json is not UTF-8 text. Save it as UTF-8 and try again.";
  // Electron hands the page this text, so the mark has to be in it.
  expect(String(requestError(400, body("BAD_REQUEST", reason)))).toBe(`ServerRefusal: ${reason}`);
  for (const [status, answer] of [
    [500, body("INTERNAL_SERVER_ERROR", "The database is busy.")],
    // Only the code in words.
    [403, body("FORBIDDEN", "Forbidden")],
    [400, body("BAD_REQUEST", null)],
    [502, "<html>Bad gateway</html>"],
    [404, "null"],
  ] as const)
    expect(String(requestError(status, answer))).toBe(general);
});
