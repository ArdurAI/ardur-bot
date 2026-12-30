import { afterEach, expect, it, vi } from "vitest";
import type { WorkItem } from "./board.js";
import {
  BoardConfigurationSchema,
  BoardWorkspaceSchema,
  boardColumn,
  boardDay,
  boardDayInput,
} from "./board.js";

afterEach(() => vi.unstubAllEnvs());

it("keeps existing workspace payloads compatible and validates configuration", () => {
  expect(
    BoardWorkspaceSchema.parse({
      id: "board",
      kind: "space",
      path: "/fixture/board",
      prefix: "work",
      name: "Work",
      initialized: true,
      enabled: true,
    }),
  ).toMatchObject({ isDefault: false, allowAllBots: true, allowedBotIds: [] });
  expect(BoardConfigurationSchema.safeParse({ name: "" }).success).toBe(false);
  expect(BoardConfigurationSchema.safeParse({ isDefault: false }).success).toBe(false);
});
it("projects identical columns from RPC arrays and indexed membership for long boards", () => {
  const array = { readyIds: ["ready"], blockedIds: ["dependent"] };
  const indexed = { readyIds: new Set(array.readyIds), blockedIds: new Set(array.blockedIds) };
  const now = Date.parse("2026-09-25T12:00:00Z");
  for (const [id, status, expected] of [
    ["ready", "open", "ready"],
    ["dependent", "open", "blocked"],
    ["working", "hooked", "in_progress"],
    ["waiting", "pinned", "deferred"],
    ["done", "closed", "done"],
  ]) {
    const item = { id, status, deferUntil: null, closedAt: "2026-09-25T11:00:00Z" } as WorkItem;
    expect(boardColumn(item, array, now)).toBe(expected);
    expect(boardColumn(item, indexed, now)).toBe(expected);
  }
});
it.each([
  ["America/Chicago", "2027-01-02T06:00:00Z", "2027-01-03T01:00:00Z"],
  ["Europe/Berlin", "2027-01-01T23:00:00Z", "2027-01-02T18:00:00Z"],
  ["Asia/Kolkata", "2027-01-01T18:30:00Z", "2027-01-02T13:30:00Z"],
  ["Pacific/Auckland", "2027-01-01T11:00:00Z", "2027-01-02T06:00:00Z"],
])("reads January 2 from the form and from Beads itself in %s", (zone, midnight, evening) => {
  vi.stubEnv("TZ", zone);
  // A control: the zone really applies here.
  expect(new Date(midnight).getHours()).toBe(0);
  for (const value of ["2027-01-02T00:00:00Z", midnight, evening]) {
    expect(boardDay(value, "en")).toBe("Jan 2, 2027");
    expect(boardDayInput(value)).toBe("2027-01-02");
  }
});
it("shows a date it cannot read as it is and leaves the date field empty", () => {
  expect(boardDay("next week", "en")).toBe("next week");
  expect(boardDayInput("next week")).toBe("");
});
