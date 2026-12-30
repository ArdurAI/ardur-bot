import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assertTransition, canTransition, ownRuns, runToJoin } from "./run-state.js";

describe("run state machine", () => {
  it("allows takeover resume onto a lease", () => {
    expect(canTransition("waiting_takeover", "leased")).toBe(true);
    expect(canTransition("waiting_takeover", "running")).toBe(false);
  });

  it("rejects rewriting a completed run", () => {
    expect(() => assertTransition("completed", "running")).toThrow(/illegal/i);
  });

  it("never leaves a terminal state except failed retry", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("completed" as const, "cancelled" as const),
        fc.constantFrom(
          "queued" as const,
          "leased" as const,
          "running" as const,
          "waiting_input" as const,
          "completed" as const,
        ),
        (from, to) => {
          expect(canTransition(from, to)).toBe(false);
        },
      ),
    );
  });
});

describe("the run a person's message joins", () => {
  const waitingWebhook = { id: "webhook", trigger: "webhook", status: "queued" };
  const askingWebhook = { id: "webhook", trigger: "webhook", status: "waiting_input" };
  const working = { id: "working", trigger: "user", status: "running" };
  const next = { id: "next", trigger: "follow_up", status: "queued" };

  it.each([
    { runs: [waitingWebhook, working], joins: "working" },
    { runs: [{ ...waitingWebhook, status: "running" }, next], joins: "next" },
    { runs: [next, working], joins: "working" },
    { runs: [waitingWebhook], joins: "webhook" },
    { runs: [], joins: undefined },
  ])("is $joins", ({ runs, joins }) => {
    expect(runToJoin(runs)?.id).toBe(joins);
  });

  it("leaves a webhook's card out while the owner has work of their own", () => {
    expect(ownRuns([askingWebhook, working])).toEqual([working]);
    expect(ownRuns([askingWebhook])).toEqual([askingWebhook]);
  });
});
