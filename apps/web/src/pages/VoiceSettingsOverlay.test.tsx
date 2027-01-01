// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { renderSettings } from "../test/settings-ui";
import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";

const state = vi.hoisted(() => ({
  voiceId: "old",
  isDefault: true,
  setVoice: vi.fn(),
  disconnect: vi.fn(async () => ({})),
  status: vi.fn(async (): Promise<object> => ({ provider: "first" })),
  voices: vi.fn(async (_input: { provider: string }) => [
    { id: "old", label: "Old voice" },
    { id: "new", label: "New voice" },
  ]),
}));
vi.mock("../lib/rpc", () => ({
  rpc: {
    voice: {
      catalog: async () => [
        { id: "first", name: "First" },
        { id: "second", name: "Second" },
      ],
      credentials: async () => [
        { provider: "first", voiceId: state.voiceId, isDefault: state.isDefault },
        { provider: "second", voiceId: "", isDefault: false },
      ],
      status: state.status,
      voices: state.voices,
      setVoice: state.setVoice,
      disconnect: state.disconnect,
    },
  },
}));

it("goes back to the saved voice when a new one could not be saved", async () => {
  const { container } = await renderSettings(<VoiceSettingsOverlay embedded onClose={() => {}} />);
  const voice = () => container.querySelector("select")!;
  const choose = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(
        voice(),
        value,
      );
      voice().dispatchEvent(new Event("change", { bubbles: true }));
    });
  expect(voice().value).toBe("old");
  state.setVoice.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await choose("new");
  expect(state.setVoice).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Could not save that voice");
  // A list that already shows the new voice would not let the person choose it again.
  expect(voice().value).toBe("old");

  // Saved, but the page could not be read again: that is no failed save.
  state.setVoice.mockImplementationOnce(async () => {
    state.voiceId = "new";
  });
  state.status.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await choose("new");
  expect(container.textContent).toContain("Could not load voice settings");
  expect(voice().value).toBe("new");
});

it.each([
  ["in a space where none is in use yet", false],
  ["of a provider that had no voices when it was connected", true],
])("lets a person use the voice shown, %s", async (_name, isDefault) => {
  Object.assign(state, { voiceId: "", isDefault });
  state.setVoice.mockReset().mockImplementationOnce(async () => {
    Object.assign(state, { voiceId: "old", isDefault: true });
  });
  state.status.mockImplementation(async () => ({
    provider: "first",
    ready: Boolean(state.voiceId),
  }));
  const { container } = await renderSettings(<VoiceSettingsOverlay embedded onClose={() => {}} />);
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === text);
  expect(container.querySelector("select")!.value).toBe("old");
  // A sample now would play the voice of another provider, or none.
  expect(button("Hear a sample")!.disabled).toBe(true);
  await act(async () => button("Use this voice")!.click());
  expect(state.setVoice).toHaveBeenCalledWith({ voiceId: "old", provider: "first" });
  expect(button("Use this voice")).toBeUndefined();
  expect(button("Hear a sample")!.disabled).toBe(false);
});

it("does not call a disconnect failed when only reading the settings back fails", async () => {
  const { container } = await renderSettings(<VoiceSettingsOverlay embedded onClose={() => {}} />);
  const disconnect = [...container.querySelectorAll("button")].find((item) =>
    item.textContent?.includes("Disconnect"),
  )!;
  state.status.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await act(async () => disconnect.click());
  expect(state.disconnect).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("Could not load voice settings");
  expect(container.textContent).not.toContain("Could not disconnect");
});

it("does not offer the voices of another provider when a key is refused", async () => {
  Object.assign(state, { voiceId: "old", isDefault: true });
  const { container } = await renderSettings(<VoiceSettingsOverlay embedded onClose={() => {}} />);
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent?.startsWith(text));
  expect(container.querySelectorAll("option")).toHaveLength(2);
  const refused = { message: "Second rejected that key." };
  state.voices.mockRejectedValueOnce(new ORPCError("PRECONDITION_FAILED", refused));
  await act(async () => button("Second")!.click());
  expect(state.voices).toHaveBeenLastCalledWith({ provider: "second" }, { signal: undefined });
  expect(container.textContent).toContain("Second rejected that key.");
  expect(container.textContent).not.toContain("Old voice");
  expect(button("Use this voice")).toBeUndefined();
});

it.each(["status", "voices"] as const)("offers Retry when the %s cannot be read", async (read) => {
  Object.assign(state, { voiceId: "old", isDefault: true });
  state[read].mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const { container } = await renderSettings(<VoiceSettingsOverlay embedded onClose={() => {}} />);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not load voice settings",
  );
  expect(container.textContent).not.toContain("New voice");
  const retry = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === "Retry",
  )!;
  await act(async () => retry.click());
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector("select")!.value).toBe("old");
  expect(container.textContent).toContain("New voice");
});
