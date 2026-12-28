import { expect, it } from "vitest";
import { usageRunCount } from "./usage-summary";

it("shows runs, not usage records, when the home reports both", () => {
  expect(usageRunCount({ runs: 10, runCount: 4, inputTokens: 1, outputTokens: 1 })).toBe(4);
});

it("falls back to the older count from a home that has no run count", () => {
  expect(usageRunCount({ runs: 10, inputTokens: 1, outputTokens: 1 })).toBe(10);
});

it("keeps a run count of zero", () => {
  expect(usageRunCount({ runs: 3, runCount: 0, inputTokens: 1, outputTokens: 1 })).toBe(0);
});
