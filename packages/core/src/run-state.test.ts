import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assertTransition,
  canTransition,
  outsideSource,
  ownRuns,
  runToJoin,
  startedOutside,
  waitsForScreenRequest,
} from "./run-state.js";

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
  const waitingWebhook = {
    id: "webhook",
    trigger: "webhook",
    outsideSource: null,
    status: "queued",
  };
  const askingWebhook = {
    id: "webhook",
    trigger: "webhook",
    outsideSource: null,
    status: "waiting_input",
  };
  const working = { id: "working", trigger: "user", outsideSource: null, status: "running" };
  const next = { id: "next", trigger: "follow_up", outsideSource: null, status: "queued" };

  it.each([
    { runs: [waitingWebhook, working], joins: "working" },
    { runs: [{ ...waitingWebhook, status: "running" }, next], joins: "next" },
    { runs: [next, working], joins: "working" },
    { runs: [waitingWebhook], joins: undefined },
    { runs: [], joins: undefined },
  ])("is $joins", ({ runs, joins }) => {
    expect(runToJoin(runs)?.id).toBe(joins);
  });

  it.each([
    { block: { kind: "channel_message" }, outside: true },
    { block: { kind: "channel_message", fromOwner: true }, outside: true },
    { block: { kind: "bot_message_received", fromAnotherPerson: true }, outside: true },
    { block: { kind: "bot_message_received" }, outside: false },
    { block: { kind: "text" }, outside: false },
  ])("treats a run that $block.kind started as outside work: $outside", ({ block, outside }) => {
    const run = {
      id: "other",
      trigger: "messaging",
      outsideSource: null,
      sourceMessage: { blocks: [block] },
    };
    expect(startedOutside(run)).toBe(outside);
    expect(runToJoin([{ ...run, status: "running" }, next])?.id).toBe(outside ? "next" : "other");
  });

  it("keeps the source of a request that another bot of the owner passed on", () => {
    const passedOn = {
      trigger: "bot_message",
      sourceMessage: { blocks: [{ kind: "bot_message_received", fromBotName: "Zoe" }] },
    };
    expect(outsideSource({ ...passedOn, outsideSource: null })).toBeUndefined();
    for (const source of [
      { kind: "event" },
      { kind: "agent", name: "Mia" },
      { kind: "group", name: "Mia" },
    ]) {
      expect(outsideSource({ ...passedOn, outsideSource: source })).toEqual(source);
      expect(startedOutside({ ...passedOn, outsideSource: source })).toBe(true);
    }
    expect(startedOutside({ ...passedOn, outsideSource: { kind: "unknown" } })).toBe(false);
  });

  it("tells the owner's own words in a group chat from those of the others", () => {
    const post = { kind: "channel_message", fromLabel: "Mia" };
    const run = (block: object) =>
      outsideSource({
        trigger: "messaging",
        outsideSource: null,
        sourceMessage: { blocks: [block] },
      });
    expect(run(post)).toEqual({ kind: "group", name: "Mia" });
    expect(run({ ...post, fromOwner: true })).toBeUndefined();
  });

  it("never holds up the owner with a webhook's card", () => {
    expect(ownRuns([askingWebhook, working])).toEqual([working]);
    expect(ownRuns([askingWebhook])).toEqual([]);
  });
});

describe("waitsForScreenRequest", () => {
  it("is true only for a run that has not started behind the same bot's screen request", () => {
    const asks = { botId: "ada", status: "waiting_takeover" as const };
    const queued = { botId: "ada", status: "queued" as const };
    expect(waitsForScreenRequest(queued, [asks, queued])).toBe(true);
    const leased = { ...queued, status: "leased" as const };
    expect(waitsForScreenRequest(leased, [asks, leased])).toBe(true);
    expect(waitsForScreenRequest(asks, [asks, queued])).toBe(false);
    expect(waitsForScreenRequest({ ...queued, status: "running" }, [asks])).toBe(false);
    expect(waitsForScreenRequest(queued, [{ ...asks, botId: "beck" }, queued])).toBe(false);
    expect(waitsForScreenRequest(queued, [{ ...asks, status: "waiting_input" }])).toBe(false);
  });
});
