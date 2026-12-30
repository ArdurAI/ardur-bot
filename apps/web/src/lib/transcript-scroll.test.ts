import { describe, expect, it } from "vitest";
import {
  transcriptCanSnapAfterFrame,
  transcriptFollowsAfterPress,
  transcriptIsNearEnd,
  transcriptMovedDown,
  transcriptPress,
  transcriptSnapFollows,
} from "./transcript-scroll.js";

describe("transcriptIsNearEnd", () => {
  it("follows only while the viewport is within 80px of the latest message", () => {
    expect(transcriptIsNearEnd({ scrollHeight: 1_000, scrollTop: 421, clientHeight: 500 })).toBe(
      true,
    );
    expect(transcriptIsNearEnd({ scrollHeight: 1_000, scrollTop: 420, clientHeight: 500 })).toBe(
      false,
    );
  });
});

describe("transcriptCanSnapAfterFrame", () => {
  it("does not snap after the reader moves while the frame is queued", () => {
    const transcript = { scrollTop: 950 };
    expect(transcriptCanSnapAfterFrame(transcript, transcript, 950)).toBe(true);
    transcript.scrollTop = 920;
    expect(transcriptCanSnapAfterFrame(transcript, transcript, 950)).toBe(false);
  });

  it("does not snap a replacement transcript", () => {
    const queuedTranscript = { scrollTop: 950 };
    const replacementTranscript = { scrollTop: 950 };
    expect(transcriptCanSnapAfterFrame(replacementTranscript, queuedTranscript, 950)).toBe(false);
  });
});

describe("transcriptMovedDown", () => {
  it("does not treat an uninitialized baseline as downward movement", () => {
    expect(transcriptMovedDown(null, 920)).toBe(false);
    expect(transcriptMovedDown(950, 920)).toBe(false);
    expect(transcriptMovedDown(920, 950)).toBe(true);
  });
});

describe("transcriptFollowsAfterPress", () => {
  const before = { scrollTop: 500, scrollHeight: 1_000, clientWidth: 600, clientHeight: 400 };
  it.each([
    ["a click on nothing", before, true],
    ["a drag that moved the chat", { ...before, scrollTop: 460 }, false],
    ["a click that opened a short line", { ...before, scrollHeight: 1_040 }, true],
    ["a click that opened long details", { ...before, scrollHeight: 1_300 }, false],
    ["a click that opened a panel", { ...before, scrollHeight: 1_300, clientWidth: 400 }, true],
  ])("after %s", (_name, after, follows) => {
    expect(transcriptFollowsAfterPress(transcriptPress(before, true), after, false)).toBe(follows);
    expect(transcriptFollowsAfterPress(transcriptPress(before, false), after, false)).toBe(false);
    expect(transcriptFollowsAfterPress(transcriptPress(before, true), after, true)).toBe(false);
  });

  it("follows again after a click that clears a selection at the end", () => {
    const end = { ...before, clientHeight: 500 };
    expect(transcriptFollowsAfterPress(transcriptPress(end, false), end, true)).toBe(false);
    expect(transcriptFollowsAfterPress(transcriptPress(end, false), end, false)).toBe(true);
  });
});

describe("transcriptSnapFollows", () => {
  it("pauses follow-to-end only while a quote selection is open", () => {
    expect(transcriptSnapFollows(true, false)).toBe(true);
    expect(transcriptSnapFollows(true, true)).toBe(false);
    expect(transcriptSnapFollows(false, false)).toBe(false);
    expect(transcriptSnapFollows(false, true)).toBe(false);
  });
});
