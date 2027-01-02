import {
  COMPUTER_NOT_CONNECTED_MESSAGE,
  COMPUTER_UNREACHABLE_MESSAGE,
  DISK_FULL_MESSAGE,
} from "@ardurbot/contracts";
import { BoardCreateSchema } from "@ardurbot/contracts/board";
import { ORPCError } from "@orpc/client";
import { expect, it } from "vitest";
import { actionMessage, errorMessage } from "./orpc-action-message";

const fallback = "Could not update learning. Try again.";

it("shows the translated fallback for an error the server did not map, whatever its text", () => {
  // What the client receives when a service throws a plain Error, such as a suggestion that was
  // already handled in another tab.
  expect(
    actionMessage(
      new ORPCError("INTERNAL_SERVER_ERROR", { message: "Internal server error", status: 500 }),
      fallback,
    ),
  ).toBe(fallback);
  expect(
    actionMessage(
      new ORPCError("INTERNAL_SERVER_ERROR", { message: "connect ECONNREFUSED", status: 500 }),
      fallback,
    ),
  ).toBe(fallback);
  // A proxy's error page, which the client decodes by status alone.
  expect(actionMessage(new ORPCError("BAD_GATEWAY", { status: 502 }), fallback)).toBe(fallback);
  expect(actionMessage(new ORPCError("TIMEOUT"), fallback)).toBe(fallback);
});

it("shows a sentence the server wrote for people", () => {
  expect(
    actionMessage(
      new ORPCError("FORBIDDEN", { message: "This bot cannot reach this board's computer." }),
      fallback,
    ),
  ).toBe("This bot cannot reach this board's computer.");
  expect(
    actionMessage(
      new ORPCError("BAD_REQUEST", {
        message: "Another write is in progress. Try again in a few seconds.",
      }),
      fallback,
    ),
  ).toBe("Another write is in progress. Try again in a few seconds.");
});

it("says that the disk is full", () => {
  const full = new ORPCError("INSUFFICIENT_STORAGE", { status: 507, message: DISK_FULL_MESSAGE });
  expect(actionMessage(full, fallback)).toBe(DISK_FULL_MESSAGE);
});

it("keeps what is wrong with a bot's other computer", () => {
  for (const message of [COMPUTER_UNREACHABLE_MESSAGE, COMPUTER_NOT_CONNECTED_MESSAGE])
    expect(actionMessage(new ORPCError("BAD_REQUEST", { message }), fallback)).toBe(message);
});

it("falls back when a user-facing code arrives with no sentence of its own", () => {
  expect(actionMessage(new ORPCError("FORBIDDEN"), fallback)).toBe(fallback);
  expect(actionMessage(new ORPCError("UNAUTHORIZED"), fallback)).toBe(fallback);
  expect(actionMessage(new ORPCError("NOT_FOUND", { status: 404 }), fallback)).toBe(fallback);
});

it("falls back for anything that is not a server error", () => {
  expect(actionMessage(new TypeError("Failed to fetch"), fallback)).toBe(fallback);
  expect(actionMessage("not an error", fallback)).toBe(fallback);
});

it("keeps an error the app raised itself, but not a lost connection or a bare server error", () => {
  expect(errorMessage(new Error("Microphone failed"), fallback)).toBe("Microphone failed");
  expect(errorMessage(new Error(""), fallback)).toBe(fallback);
  expect(errorMessage(new TypeError("Failed to fetch"), fallback)).toBe(fallback);
  expect(
    errorMessage(
      new Error("Cannot parse response body, please check the response body and content-type."),
      fallback,
    ),
  ).toBe(fallback);
  expect(errorMessage(new ORPCError("BAD_GATEWAY", { status: 502 }), fallback)).toBe(fallback);
  expect(errorMessage(new ORPCError("INTERNAL_SERVER_ERROR"), fallback)).toBe(fallback);
  expect(
    errorMessage(new ORPCError("CONFLICT", { message: "This bot is working." }), fallback),
  ).toBe("This bot is working.");
  expect(errorMessage("not an error", fallback)).toBe(fallback);
});

it("says that a text is too long, and never shows the list a check of the input gives", () => {
  const issues = [{ code: "too_big", origin: "string", maximum: 80, path: ["name"] }];
  const refused = (data: unknown) =>
    new ORPCError("BAD_REQUEST", { message: "Input validation failed", data });
  const long = "A text is too long. The limit is 80 characters.";
  expect(actionMessage(refused({ issues }), fallback)).toBe(long);
  expect(errorMessage(refused({ issues }), fallback)).toBe(long);
  expect(errorMessage(refused({ issues: [{ code: "invalid_type" }] }), fallback)).toBe(fallback);
  // The same check in the app itself, before anything is sent.
  const own = (item: object) => BoardCreateSchema.safeParse({ title: "Tea", ...item }).error;
  expect(errorMessage(own({ description: "a".repeat(32_001) }), fallback)).toBe(
    "A text is too long. The limit is 32000 characters.",
  );
  expect(errorMessage(own({ labels: ["two\nlines"] }), fallback)).toBe(fallback);
});
