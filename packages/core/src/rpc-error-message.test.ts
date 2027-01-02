import { expect, it } from "vitest";
import {
  deletedOrGone,
  refusedByServer,
  refusedInput,
  rpcErrorMessage,
} from "./rpc-error-message.js";

const fallback = "Could not update learning. Try again.";

it("decides by the error's code, never by the casing of its text", () => {
  for (const message of ["Internal server error", "Internal Server Error", "ECONNREFUSED"])
    expect(rpcErrorMessage({ code: "INTERNAL_SERVER_ERROR", message }, fallback)).toBe(fallback);
  expect(rpcErrorMessage({ code: "BAD_GATEWAY", message: "Bad Gateway" }, fallback)).toBe(fallback);
  expect(rpcErrorMessage({ message: "Something broke" }, fallback)).toBe(fallback);
});

it("shows a sentence the server wrote for people, and falls back for a bare code", () => {
  const sentence = "This bot cannot reach this board's computer.";
  expect(rpcErrorMessage({ code: "FORBIDDEN", message: sentence }, fallback)).toBe(sentence);
  expect(rpcErrorMessage({ code: "FORBIDDEN", message: "Forbidden" }, fallback)).toBe(fallback);
  expect(rpcErrorMessage({ code: "NOT_FOUND", message: "Not Found" }, fallback)).toBe(fallback);
  expect(rpcErrorMessage({ code: "CONFLICT", message: "" }, fallback)).toBe(fallback);
});

it("counts something that is already gone as deleted, and nothing else", async () => {
  const failure = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
  await expect(deletedOrGone(Promise.resolve({ ok: true }))).resolves.toBeUndefined();
  await expect(deletedOrGone(failure("NOT_FOUND"))).resolves.toBeUndefined();
  await expect(deletedOrGone(failure("CONFLICT"))).rejects.toThrow("CONFLICT");
  const page = Object.assign(new Error("Not Found"), { code: "NOT_FOUND", data: "<html></html>" });
  await expect(deletedOrGone(Promise.reject(page))).rejects.toThrow("Not Found");
  await expect(deletedOrGone(Promise.reject(new TypeError("Failed to fetch")))).rejects.toThrow(
    "Failed to fetch",
  );
});

it("shows that the disk is full, and lets the same request be sent again", () => {
  const full = { code: "INSUFFICIENT_STORAGE", message: "The disk is full." };
  expect(rpcErrorMessage(full, "Could not save")).toBe("The disk is full.");
  expect(refusedByServer(full)).toBe(false);
  expect(refusedByServer({ code: "CONFLICT" })).toBe(true);
});

it("never shows the library's text for a refused input, and knows the limit of a text", () => {
  const message = "Input validation failed";
  expect(rpcErrorMessage({ code: "BAD_REQUEST", message }, fallback)).toBe(fallback);
  const long = { code: "too_big", origin: "string", maximum: 80, path: ["name"] };
  const other = { code: "invalid_type", path: ["title"] };
  expect(refusedInput({ data: { issues: [other, long] } })).toEqual({ textLimit: 80 });
  expect(refusedInput({ issues: [long] })).toEqual({ textLimit: 80 });
  // A list with too many entries has a limit too, but not one of a text.
  expect(refusedInput({ issues: [{ ...long, origin: "array" }] })).toEqual({});
  for (const error of [undefined, null, "text", new Error("No"), { data: "<html></html>" }])
    expect(refusedInput(error)).toBeUndefined();
});
