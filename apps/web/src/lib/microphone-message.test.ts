import { afterEach, expect, it, vi } from "vitest";
import { microphoneMessage } from "./microphone-message";

afterEach(() => vi.unstubAllGlobals());

const unavailable =
  "Speech recognition is not available here. Connect a voice provider that can transcribe.";
const named = (name: string) => Object.assign(new Error("private diagnostic"), { name });

it.each([
  ["not-allowed", "The microphone is blocked. Allow it for this page, then try again."],
  [named("NotAllowedError"), "The microphone is blocked. Allow it for this page, then try again."],
  ["audio-capture", "No microphone was found. Connect one, then try again."],
  [named("NotFoundError"), "No microphone was found. Connect one, then try again."],
  ["network", unavailable],
  ["service-not-allowed", unavailable],
  [named("AbortError"), "Microphone failed"],
  [undefined, "Microphone failed"],
])("says what to do about %s", (error, sentence) => {
  expect(microphoneMessage(error)).toBe(sentence);
});

it("names https on a page that was opened without it", () => {
  vi.stubGlobal("window", { isSecureContext: false });
  const sentence = "The microphone only works when the server is opened over https.";
  expect(microphoneMessage("not-allowed")).toBe(sentence);
  expect(microphoneMessage(new TypeError("mediaDevices is undefined"))).toBe(sentence);
});
