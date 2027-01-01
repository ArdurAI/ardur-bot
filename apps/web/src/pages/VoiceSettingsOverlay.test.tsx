// @vitest-environment jsdom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { renderSettings } from "../test/settings-ui";
import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";

const state = vi.hoisted(() => ({
  voiceId: "old",
  setVoice: vi.fn(),
  disconnect: vi.fn(async () => ({})),
  status: vi.fn(async () => ({ provider: "first" })),
}));
vi.mock("../lib/rpc", () => ({
  rpc: {
    voice: {
      catalog: async () => [{ id: "first", name: "First" }],
      credentials: async () => [{ provider: "first", voiceId: state.voiceId }],
      status: state.status,
      voices: async () => [
        { id: "old", label: "Old voice" },
        { id: "new", label: "New voice" },
      ],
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
