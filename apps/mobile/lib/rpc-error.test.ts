import { expect, it } from "vitest";
import { errorMessage, RpcError, RpcServerError } from "./rpc-error";

const fallback = "Could not load bots";

it("shows the server's own sentence and the app's own sentence", () => {
  expect(
    errorMessage(new RpcServerError("Another write is in progress.", "CONFLICT"), fallback),
  ).toBe("Another write is in progress.");
  expect(errorMessage(new Error("Home unreachable"), fallback)).toBe("Home unreachable");
});

it("shows the fallback for a lost connection, a proxy page or a bare server error", () => {
  expect(errorMessage(new RpcError("Network request failed"), fallback)).toBe(fallback);
  expect(errorMessage(new TypeError("Network request failed"), fallback)).toBe(fallback);
  expect(errorMessage(new SyntaxError("Unexpected token <"), fallback)).toBe(fallback);
  expect(
    errorMessage(new RpcServerError("Internal server error", "INTERNAL_SERVER_ERROR"), fallback),
  ).toBe(fallback);
  expect(errorMessage(new Error(""), fallback)).toBe(fallback);
  expect(errorMessage("not an error", fallback)).toBe(fallback);
});
