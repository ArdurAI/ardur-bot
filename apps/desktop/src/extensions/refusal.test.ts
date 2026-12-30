import { expect, it } from "vitest";
import { refusalReason } from "./refusal.js";

const general = "The request failed. Check the connection and try again.";
const body = (message: unknown) => JSON.stringify({ json: { code: "BAD_REQUEST", message } });

it("passes on why the server refused, and nothing about a fault", () => {
  const reason = "Choose a marketplace containing marketplace.json.";
  expect(refusalReason(400, body(reason))).toBe(reason);
  expect(refusalReason(500, body("Internal server error"))).toBe(general);
  expect(refusalReason(502, "<html>Bad gateway</html>")).toBe(general);
  expect(refusalReason(404, "<html>Not found</html>")).toBe(general);
  expect(refusalReason(400, body(null))).toBe(general);
});
