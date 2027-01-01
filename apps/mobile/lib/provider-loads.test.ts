// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Integrations from "../app/integrations";
import Models from "../app/models";
import VoiceSettings from "../app/voice";
import { loadLastBotId } from "./last-bot";

const request = vi.hoisted(() => vi.fn());
const params = vi.hoisted(() => ({ provider: "first" }));
let focused = true;
vi.mock("./api", () => ({ rpc: request }));
vi.mock("./last-bot", () => ({ loadLastBotId: vi.fn(async () => "") }));
vi.mock("../components/integration-catalog", () => ({ IntegrationCatalog: () => null }));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./device-voice", () => ({ loadDeviceVoiceEnabled: async () => false }));
vi.mock("./voice", () => ({}));
vi.mock("./message-action-sheet", () => ({}));
vi.mock("./native", () => ({
  native: {},
  useResolvedAppearance: () => "light",
  useThemedStyles: (make: () => unknown) => make(),
}));
vi.mock("../components/catalog-model-picker", () => ({
  CatalogModelPicker: ({ provider }: { provider: string }) => createElement("span", null, provider),
}));
vi.mock("../components/native-runtime-settings", () => ({ NativeRuntimeSettings: () => null }));
vi.mock("../components/runtime-reliability", () => ({ RuntimeReliability: () => null }));
vi.mock("../components/ollama-connection", () => ({ OllamaConnection: () => null }));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => params,
  useRouter: () => ({}),
  useFocusEffect: (effect: () => void) =>
    useEffect(() => {
      if (focused) return effect();
    }, [effect, focused]),
}));
function box({ children }: { children: ReactNode }) {
  return createElement("div", null, children);
}
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: box }));
vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ width: 360 }),
  View: box,
  ScrollView: box,
  Text: box,
  TextInput: () => null,
  ActivityIndicator: () => createElement("progress"),
  StyleSheet: { create: (styles: unknown) => styles },
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onPress: () => void;
  }) => createElement("div", { role: "button", onClick: disabled ? undefined : onPress }, children),
}));

let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const button = (text: string) =>
  [...node.querySelectorAll<HTMLElement>('button,[role="button"]')].find((b) =>
    b.textContent?.includes(text),
  );
const providers = ["first", "second"];
const status = vi.fn();
const voices = vi.fn();
function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  params.provider = "first";
  focused = true;
  status.mockReset().mockResolvedValue({});
  voices.mockReset();
  request.mockReset().mockImplementation(async (path, input) => {
    if (path === "me") return {};
    if (path === "models/list") return providers.map((provider) => ({ provider, id: provider }));
    if (path === "models/credentials")
      return providers.map((provider) => ({ provider, id: provider, hasKey: true }));
    if (path === "models/ollama") return status();
    if (path === "voice/catalog") return providers.map((id) => ({ id, name: id }));
    if (path === "voice/status") return { provider: "first" };
    if (path === "voice/credentials") return providers.map((provider) => ({ provider }));
    if (path === "voice/voices") return voices(input.provider);
  });
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("uses the requested provider when the previous model load finishes last", async () => {
  const first = deferred();
  status.mockReturnValueOnce(first.promise);
  await act(async () => root.render(createElement(Models)));
  params.provider = "second";
  await act(async () => root.render(createElement(Models)));
  await act(async () => first.resolve({}));
  await act(async () => button("Use this model")!.click());
  expect(request).toHaveBeenCalledWith("models/setDefault", {
    provider: "second",
    modelId: "second",
    credentialId: "second",
  });
});

it("keeps the model load busy after refocus when the old request rejects", async () => {
  const first = deferred();
  status.mockReturnValueOnce(first.promise).mockReturnValueOnce(new Promise(() => {}));
  const render = () => act(async () => root.render(createElement(Models)));
  await render();
  focused = false;
  await render();
  focused = true;
  await render();
  await act(async () => first.reject(new Error("Obsolete provider")));
  expect(node.textContent).not.toContain("Obsolete provider");
  expect(node.querySelector("progress")).not.toBeNull();
});

it("does not offer the previous model while loading another provider", async () => {
  await act(async () => root.render(createElement(Models)));
  expect(button("Use this model")).toBeDefined();
  status.mockReturnValueOnce(new Promise(() => {}));
  params.provider = "second";
  await act(async () => root.render(createElement(Models)));
  await act(async () => button("Use this model")?.click());
  expect(request.mock.calls.filter(([path]) => path === "models/setDefault")).toEqual([]);
});

it("does not call a new default failed when only reading the settings back fails", async () => {
  await act(async () => root.render(createElement(Models)));
  const answer = request.getMockImplementation()!;
  request.mockImplementation(async (path, input) => {
    if (path === "me") throw new TypeError("Network request failed");
    return answer(path, input);
  });
  await act(async () => button("Use this model")!.click());
  expect(request).toHaveBeenCalledWith("models/setDefault", expect.anything());
  expect(node.textContent).toContain("Now using");
  expect(node.textContent).not.toContain("Could not change the default model");
});

it("never sends a voice from a late list to the newly selected provider", async () => {
  const first = deferred();
  voices.mockReturnValueOnce(first.promise).mockResolvedValue([{ id: "new", label: "New voice" }]);
  await act(async () => root.render(createElement(VoiceSettings)));
  await act(async () => button("second")!.click());
  expect(voices).toHaveBeenLastCalledWith("second");
  await act(async () => first.resolve([{ id: "old", label: "Old voice" }]));
  await act(async () => button("Old voice")?.click());
  expect(request).not.toHaveBeenCalledWith("voice/setVoice", {
    provider: "second",
    voiceId: "old",
  });
  expect(button("New voice")).toBeDefined();
  expect(node.querySelector("progress")).toBeNull();
});

it("ignores errors from the previous focus while the next voice list is pending", async () => {
  const first = deferred();
  voices.mockReturnValueOnce(first.promise).mockReturnValueOnce(new Promise(() => {}));
  const render = () => act(async () => root.render(createElement(VoiceSettings)));
  await render();
  focused = false;
  await render();
  focused = true;
  await render();
  await act(async () => first.reject(new Error("Obsolete voice")));
  expect(node.textContent).not.toContain("Obsolete voice");
  expect(node.querySelector("progress")).not.toBeNull();
});

it("does not offer the last provider's voices when the new list fails", async () => {
  voices
    .mockResolvedValueOnce([{ id: "old", label: "Old voice" }])
    .mockRejectedValueOnce(new Error("List unavailable"));
  await act(async () => root.render(createElement(VoiceSettings)));
  expect(button("Old voice")).toBeDefined();
  await act(async () => button("second")!.click());
  expect(node.textContent).toContain("List unavailable");
  expect(button("Old voice")).toBeUndefined();
});

const connector = {
  connectorId: "demo",
  slug: "demo",
  name: "Demo",
  logo: null,
  connected: false,
  noAuth: false,
};
async function reopenIntegrations() {
  await act(async () => root.render(createElement(Integrations)));
  const toggle = () => act(async () => button("Other integrations")!.click());
  await toggle();
  await toggle();
  await toggle();
}

it("ignores a previous catalog error after integrations reopen", async () => {
  const first = deferred();
  request.mockReturnValueOnce(first.promise).mockResolvedValue([]);
  await reopenIntegrations();
  await act(async () => first.reject(new Error("Previous catalog")));
  expect(node.textContent).not.toContain("Previous catalog");
  expect(node.querySelector("progress")).toBeNull();
});

it("removes the current connection even if the previous account list finishes last", async () => {
  const account = {
    connectorId: "demo",
    provider: "demo",
    status: "connected",
    displayName: "Demo",
  };
  const first = deferred();
  const list = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue([{ ...account, id: "current" }]);
  request.mockImplementation(async (path) => {
    if (path === "connections/catalog") return [connector];
    if (path === "connections/list") return list();
    return [];
  });
  await reopenIntegrations();
  await act(async () => first.resolve([{ ...account, id: "previous" }]));
  await act(async () => button("Added")!.click());
  await act(async () => button("Remove")!.click());
  expect(request).toHaveBeenCalledWith("connections/revoke", { connectionId: "current" });
});

it("cannot revoke a previous account while the reopened list is pending", async () => {
  const previous = { connectorId: "demo", provider: "demo", status: "connected", id: "previous" };
  const list = vi
    .fn()
    .mockResolvedValueOnce([previous])
    .mockReturnValue(new Promise(() => {}));
  request.mockImplementation(async (path) => {
    if (path === "connections/catalog") return [connector];
    if (path === "connections/list") return list();
    return [];
  });
  await reopenIntegrations();
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => button("Added")?.click());
  await act(async () => button("Remove")?.click());
  expect(request).not.toHaveBeenCalledWith("connections/revoke", { connectionId: "previous" });
});

it("notifies the current bot after reopening integrations during a slow preference read", async () => {
  const first = deferred<string>();
  vi.mocked(loadLastBotId).mockReturnValueOnce(first.promise).mockResolvedValue("current");
  request.mockImplementation(async (path) => {
    if (path === "connections/catalog") return [connector];
    if (path === "connections/begin") return { connectionId: "connection", authorizationUrl: null };
    if (path === "connections/complete") return { status: "connected" };
    return [];
  });
  await reopenIntegrations();
  await act(async () => first.resolve("previous"));
  await act(async () => button("Add")!.click());
  expect(request).toHaveBeenCalledWith("onboarding/appConnected", {
    botId: "current",
    provider: "demo",
    connectorId: "demo",
  });
});

it("goes back to the saved voice when a new one could not be saved", async () => {
  voices.mockResolvedValue([
    { id: "old", label: "Old voice" },
    { id: "new", label: "New voice" },
  ]);
  const answer = request.getMockImplementation()!;
  let saving = async (): Promise<unknown> => Promise.reject(new Error("The server is away"));
  let voiceId = "old";
  request.mockImplementation(async (path, input) => {
    if (path === "voice/setVoice") return saving();
    if (path === "voice/credentials") return [{ provider: "first", voiceId }];
    return answer(path, input);
  });
  await act(async () => root.render(createElement(VoiceSettings)));
  expect(button("Old voice")?.textContent).toContain("✓");
  await act(async () => button("New voice")?.click());
  expect(node.textContent).toContain("The server is away");
  expect(button("Old voice")?.textContent).toContain("✓");
  expect(button("New voice")?.textContent).not.toContain("✓");

  saving = async () => {
    voiceId = "new";
  };
  await act(async () => button("New voice")?.click());
  expect(button("New voice")?.textContent).toContain("✓");
  expect(node.textContent).not.toContain("The server is away");
});

it("says so when the accounts cannot be read, and removes nothing blindly", async () => {
  const account = {
    id: "tea",
    connectorId: "demo",
    provider: "demo",
    status: "connected",
    displayName: "Tea account",
  };
  let away = true;
  let connected = true;
  request.mockImplementation(async (path) => {
    if (path === "connections/catalog") return [{ ...connector, connected }];
    if (path === "connections/revoke") {
      connected = false;
      return {};
    }
    if (away) throw new Error("The server is away");
    if (path === "connections/list") return connected ? [account] : [];
    return [];
  });
  await act(async () => root.render(createElement(Integrations)));
  await act(async () => button("Other integrations")!.click());
  expect(node.textContent).toContain("Could not load integrations");
  expect(node.textContent).not.toContain("No custom sources installed.");

  await act(async () => button("Added")!.click());
  expect(node.textContent).toContain("Could not load this list.");
  expect(node.textContent).not.toContain("No tools available.");
  // The page stays and says why. Before, it closed as if the app had been removed.
  await act(async () => button("Uninstall")!.click());
  expect(button("Uninstall")).toBeDefined();
  expect(node.textContent).toContain("Could not load integrations");

  // Now the accounts can be read: they are shown first, and the next press removes them.
  away = false;
  await act(async () => button("Uninstall")!.click());
  expect(node.textContent).not.toContain("Could not load integrations");
  expect(button("Remove")).toBeDefined();
  expect(request).not.toHaveBeenCalledWith("connections/revoke", expect.anything());
  await act(async () => button("Uninstall")!.click());
  expect(request).toHaveBeenCalledWith("connections/revoke", { connectionId: "tea" });
  expect(button("Uninstall")).toBeUndefined();
});

it("knows after a failed reading that an account may be missing", async () => {
  let accounts = 0;
  let catalogAway = false;
  const account = {
    id: "tea",
    connectorId: "demo",
    provider: "demo",
    status: "connected",
    displayName: "Tea account",
  };
  let connected = false;
  request.mockImplementation(async (path) => {
    if (path === "connections/catalog") {
      if (catalogAway) throw new Error("The server is away");
      return [{ ...connector, connected }];
    }
    if (path === "connections/begin") {
      connected = true;
      return { connectionId: "tea", authorizationUrl: null };
    }
    if (path === "connections/complete") return account;
    if (path === "connections/revoke") {
      catalogAway = true;
      return {};
    }
    if (path === "connections/list") {
      accounts += 1;
      if (accounts === 2) throw new Error("The server is away");
      return connected ? [account] : [];
    }
    return [];
  });
  await act(async () => root.render(createElement(Integrations)));
  await act(async () => button("Other integrations")!.click());
  // The app is connected, and only reading the accounts afterwards fails.
  await act(async () => button("Add")!.click());
  expect(node.textContent).toContain("Could not load integrations");
  await act(async () => button("Added")!.click());
  await act(async () => button("Uninstall")!.click());
  expect(button("Remove")).toBeDefined();
  expect(request).not.toHaveBeenCalledWith("connections/revoke", expect.anything());

  // Removed, but the list cannot be read afterwards: that is not a failed removal.
  await act(async () => button("Uninstall")!.click());
  expect(request).toHaveBeenCalledWith("connections/revoke", { connectionId: "tea" });
  expect(button("Uninstall")).toBeUndefined();
  expect(node.textContent).toContain("Could not load integrations");
  expect(node.textContent).not.toContain("The server is away");
});

it("names no active model while none is connected", async () => {
  const answer = request.getMockImplementation()!;
  request.mockImplementation(async (path, input) =>
    path === "me"
      ? { needsModel: true, defaultProvider: "first", defaultModel: "no-connection" }
      : answer(path, input),
  );
  await act(async () => root.render(createElement(Models)));
  expect(node.textContent).toContain("Active modelNot connected");
  expect(node.textContent).not.toContain("no-connection");
});

it.each([
  ["models", Models, "Could not load model settings", "Use this model"],
  ["voice", VoiceSettings, "Could not load voice settings", "second"],
] as const)("offers Retry when the %s settings cannot be loaded", async (...args) => {
  const [, screen, message, loaded] = args;
  voices.mockResolvedValue([]);
  request.mockRejectedValueOnce(new TypeError("Network request failed"));
  await act(async () => root.render(createElement(screen)));
  expect(node.textContent).toContain(message);
  // Nobody has read which model is in use.
  expect(node.textContent).not.toContain("Deployment default");
  expect(button(loaded)).toBeUndefined();
  await act(async () => button("Retry")!.click());
  expect(node.textContent).not.toContain(message);
  expect(button("Retry")).toBeUndefined();
  expect(button(loaded)).toBeDefined();
});

it("offers Retry when only the list of voices cannot be loaded", async () => {
  voices.mockRejectedValueOnce(new TypeError("Network request failed")).mockResolvedValue([]);
  await act(async () => root.render(createElement(VoiceSettings)));
  expect(node.textContent).toContain("Could not load voice settings");
  await act(async () => button("Retry")!.click());
  expect(node.textContent).not.toContain("Could not load voice settings");
  expect(voices).toHaveBeenCalledTimes(2);
  expect(button("Retry")).toBeUndefined();
});
