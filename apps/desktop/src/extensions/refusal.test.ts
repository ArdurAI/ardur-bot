import { expect, it } from "vitest";
import { requestError } from "./refusal.js";

const general = "Error: The request failed. Check the connection and try again.";
const body = (message: unknown) => JSON.stringify({ json: { code: "BAD_REQUEST", message } });

it("passes on why the server refused, and nothing about a fault", () => {
  const reason = "marketplace.json is not UTF-8 text. Save it as UTF-8 and try again.";
  // Electron hands the page this text, so the mark has to be in it.
  expect(String(requestError(400, body(reason)))).toBe(`ServerRefusal: ${reason}`);
  expect(String(requestError(500, body("Internal server error")))).toBe(general);
  expect(String(requestError(502, "<html>Bad gateway</html>"))).toBe(general);
  expect(String(requestError(404, "<html>Not found</html>"))).toBe(general);
  expect(String(requestError(400, body(null)))).toBe(general);
});
