import { describe, expect, it } from "vitest";
import { changedBotAccess, restoredBotAccess } from "./bot-access";

const inherit = { botId: "bot", access: "inherit" as const, toolIds: [] };
const off = { botId: "bot", access: "none" as const, toolIds: [] };
const custom = (...toolIds: string[]) => ({ botId: "bot", access: "custom" as const, toolIds });

describe("changedBotAccess", () => {
  it.each([
    ["a bot that nobody touched", [custom("read")], [custom("read")]],
    ["a limit that waits for a review", [custom()], [{ ...custom(), needsReview: true }]],
    ["a bot that is still off", [off], [{ ...off, toolIds: ["read"] }]],
    ["a bot without a choice of its own", [inherit], []],
    ["a bot that was switched off and on again", [custom("read")], [custom("read")]],
  ])("leaves out %s", (_name, current, loaded) => {
    expect(changedBotAccess(current, loaded, ["read", "write"])).toEqual([]);
  });

  it("sends a changed limit without the tools the space no longer allows", () => {
    expect(changedBotAccess([custom("read", "write")], [custom("read")], ["write"])).toEqual([
      custom("write"),
    ]);
  });

  it("sends on, off and the review of a bot that uses the tools of the space", () => {
    expect(changedBotAccess([off], [custom("read")], ["read"])).toEqual([off]);
    expect(changedBotAccess([inherit], [off], ["read"])).toEqual([inherit]);
    expect(changedBotAccess([inherit], [{ ...inherit, needsReview: true }], ["read"])).toEqual([
      inherit,
    ]);
  });
});

describe("restoredBotAccess", () => {
  it.each([
    ["some tools", { ...off, toolIds: ["read"] }, ["read"], false],
    ["no tools", { ...off, needsReview: true }, [], true],
    ["no tools, still on when the window opened", custom(), [], false],
  ])("brings back a limit to %s", (_name, before, toolIds, needsReview) => {
    expect(restoredBotAccess("bot", [before])).toEqual({ ...custom(...toolIds), needsReview });
  });

  it("gives a bot without a limit the tools of the space", () => {
    expect(restoredBotAccess("bot", [off])).toEqual({ ...inherit, needsReview: false });
    expect(restoredBotAccess("bot", [])).toEqual({ ...inherit, needsReview: false });
  });
});
