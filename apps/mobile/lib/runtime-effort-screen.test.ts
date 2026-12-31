// @vitest-environment jsdom
import type { Bot, RuntimePin } from "@ardurbot/contracts";
import { modelPinOptionKey } from "@ardurbot/core";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { BotRuntimeLabel } from "../components/bot-runtime-label";
import { RuntimeSettings } from "../components/runtime-settings";
import { rpc } from "./api";
import { presentMessageActionSheet } from "./message-action-sheet";

vi.mock("./server-owner", () => ({ useServerOwner: () => true }));
vi.mock("./api", () => ({ rpc: vi.fn() }));
vi.mock("./message-action-sheet", () => ({ presentMessageActionSheet: vi.fn() }));
vi.mock("./i18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));
vi.mock("./native", () => ({ useMobileTokens: () => ({}), useResolvedAppearance: () => "light" }));
vi.mock("react-native", () => ({
  Text: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
  }) =>
    createElement(
      "button",
      { type: "button", onClick: onPress, "aria-label": accessibilityLabel },
      children,
    ),
  Switch: () => null,
  Linking: { openURL: vi.fn() },
}));
const pin: RuntimePin = {
  runtimeKind: "claude-code",
  provider: "anthropic",
  modelId: "claude-opus-5",
  effort: "high",
  credentialId: "native:claude-code",
  revision: 1,
};
const bot = {
  runtimeKind: pin.runtimeKind,
  modelProvider: pin.provider,
  modelId: pin.modelId,
  thinkingLevel: pin.effort,
  modelCredentialId: pin.credentialId,
  modelPinRevision: pin.revision,
} as Bot;

it.each([false, true, undefined])(
  "matches the header effort suffix for evidence %s",
  async (effortAttested) => {
    const node = document.createElement("div");
    const root = createRoot(node);
    const run = { runtimePin: pin, runtimeInfo: { runtimeKind: pin.runtimeKind, effortAttested } };
    await act(async () => root.render(createElement(BotRuntimeLabel, { bot, run })));
    expect(node.textContent).toBe(`Claude Code · high${effortAttested ? "" : " · requested"}`);
    await act(async () =>
      root.render(createElement(BotRuntimeLabel, { bot: { ...bot, modelPinRevision: 2 }, run })),
    );
    expect(node.textContent).toBe("Claude Code · high · requested");
    await act(async () => root.unmount());
  },
);

it("offers and selects the probed efforts through the native Thinking sheet", async () => {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  vi.mocked(rpc).mockResolvedValue({
    runtimeKind: "claude-code",
    available: true,
    version: "2.1.281",
    models: [{ id: pin.modelId, label: "Opus 5", efforts }],
  });
  const onEffort = vi.fn();
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      createElement(RuntimeSettings, {
        kind: "claude-code",
        onKind: vi.fn(),
        modelKey: modelPinOptionKey(pin.provider!, pin.modelId!, pin.credentialId!),
        onModel: vi.fn(),
        effort: "low",
        onEffort,
        experimental: true,
        onExperimental: vi.fn(),
      }),
    ),
  );
  await act(async () => node.querySelector<HTMLButtonElement>('[aria-label="Thinking"]')!.click());
  const sheet = vi.mocked(presentMessageActionSheet).mock.calls.at(-1)![0];
  expect(sheet.actions.map((action) => action.text)).toEqual(efforts);
  sheet.actions.find((action) => action.text === "high")!.onPress();
  expect(onEffort).toHaveBeenCalledWith("high");
  await act(async () => root.unmount());
});

it("offers Hermes in the native runtime sheet without clearing a shared model pin", async () => {
  vi.mocked(rpc).mockResolvedValue({ runtimeKind: "pi", available: true, models: [] });
  const onKind = vi.fn();
  const onModel = vi.fn();
  const onEffort = vi.fn();
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      createElement(RuntimeSettings, {
        kind: "pi",
        onKind,
        modelKey: modelPinOptionKey("ollama", "llama3.2:1b", "connection"),
        onModel,
        effort: "off",
        onEffort,
        experimental: false,
        onExperimental: vi.fn(),
      }),
    ),
  );
  await act(async () => node.querySelector<HTMLButtonElement>('[aria-label="Runs on"]')!.click());
  const sheet = vi.mocked(presentMessageActionSheet).mock.calls.at(-1)![0];
  sheet.actions.find((action) => action.text === "Hermes")!.onPress();
  expect(onKind).toHaveBeenCalledWith("hermes");
  expect(onModel).not.toHaveBeenCalled();
  expect(onEffort).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("shows a missing Hermes install without offering a separate model picker", async () => {
  vi.mocked(rpc).mockResolvedValue({
    runtimeKind: "hermes",
    available: false,
    reason: "Hermes is not installed on this computer.",
    models: [],
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      createElement(RuntimeSettings, {
        kind: "hermes",
        onKind: vi.fn(),
        modelKey: modelPinOptionKey("ollama", "llama3.2:1b", "connection"),
        onModel: vi.fn(),
        effort: "off",
        onEffort: vi.fn(),
        experimental: true,
        onExperimental: vi.fn(),
      }),
    ),
  );
  expect(node.textContent).toContain("Hermes is not installed on this computer.");
  expect(node.querySelector('[aria-label="Model"]')).toBeNull();
  expect(node.textContent).not.toContain("Connect Hermes");
  await act(async () => root.unmount());
});

it("selects Antigravity's fixed effort and hides the redundant Thinking control", async () => {
  vi.mocked(rpc).mockResolvedValue({
    runtimeKind: "antigravity",
    available: true,
    version: "1.2.12",
    signInStatus: "unknown",
    models: [
      { id: "gemini-3.8-flash-low", label: "Low", efforts: ["low"] },
      { id: "claude-sonnet-4-6", label: "No effort", efforts: [] },
    ],
  });
  const onEffort = vi.fn();
  const onModel = vi.fn();
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      createElement(RuntimeSettings, {
        kind: "antigravity",
        onKind: vi.fn(),
        modelKey: "",
        onModel,
        effort: "",
        onEffort,
        experimental: true,
        onExperimental: vi.fn(),
      }),
    ),
  );
  expect(node.querySelector('[aria-label="Thinking"]')).toBeNull();
  await act(async () => node.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click());
  const sheet = vi.mocked(presentMessageActionSheet).mock.calls.at(-1)![0];
  sheet.actions[0]!.onPress();
  expect(onEffort).toHaveBeenLastCalledWith("low");
  sheet.actions[1]!.onPress();
  expect(onEffort).toHaveBeenLastCalledWith("");
  expect(onModel).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
});
