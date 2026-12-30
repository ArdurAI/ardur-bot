import { expect, it } from "vitest";
import { requestError } from "./refusal.js";

const general = "Error: The request failed. Check the connection and try again.";
const body = (code: string, message: unknown) => JSON.stringify({ json: { code, message } });

it("passes on why the server refused, and nothing about a fault", () => {
  const reason = "marketplace.json is not UTF-8 text. Save it as UTF-8 and try again.";
  // Electron hands the page this text, so the mark has to be in it.
  expect(String(requestError(body("BAD_REQUEST", reason)))).toBe(`ServerRefusal: ${reason}`);
  for (const answer of [
    body("INTERNAL_SERVER_ERROR", "Internal server error"),
    // Only the code in words.
    body("FORBIDDEN", "Forbidden"),
    body("BAD_REQUEST", null),
    "<html>Bad gateway</html>",
    "null",
  ])
    expect(String(requestError(answer))).toBe(general);
});
