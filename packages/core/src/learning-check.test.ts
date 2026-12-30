import { describe, expect, it } from "vitest";
import { learningCheckEndsSoon } from "./learning-check.js";

const now = Date.parse("2026-12-30T12:00:00.000Z");
const report = (id: string, status: "running" | "completed" | "failed", secondsAgo: number) => ({
  id,
  status,
  startedAt: new Date(now - secondsAgo * 1000).toISOString(),
});
const requested = (secondsAgo: number, after?: string) => ({ at: now - secondsAgo * 1000, after });

describe("learningCheckEndsSoon", () => {
  it("follows a check that started just now, not one that broke off", () => {
    expect(learningCheckEndsSoon(report("a", "running", 5), null, now)).toBe(true);
    expect(learningCheckEndsSoon(report("a", "running", 61), null, now)).toBe(false);
    expect(learningCheckEndsSoon(report("a", "completed", 5), null, now)).toBe(false);
    expect(learningCheckEndsSoon(undefined, null, now)).toBe(false);
  });

  it("waits for a requested check that has not started, for at most a minute", () => {
    expect(learningCheckEndsSoon(undefined, requested(20), now)).toBe(true);
    expect(learningCheckEndsSoon(report("a", "completed", 900), requested(20, "a"), now)).toBe(
      true,
    );
    expect(learningCheckEndsSoon(report("a", "completed", 900), requested(61, "a"), now)).toBe(
      false,
    );
    expect(learningCheckEndsSoon(report("b", "completed", 1), requested(20, "a"), now)).toBe(false);
  });

  it("does not depend on the server having the same time", () => {
    expect(learningCheckEndsSoon(report("b", "running", 120), requested(3, "a"), now)).toBe(true);
    expect(learningCheckEndsSoon(report("b", "completed", 120), requested(3, "a"), now)).toBe(
      false,
    );
  });
});
