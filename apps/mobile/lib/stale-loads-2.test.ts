// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, createElement as h, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AiDataSharing from "../app/ai-data-sharing";
import Capabilities from "../app/capabilities";
import RoutineDetail from "../app/routine";
import { DispatchStatus } from "../components/DispatchStatus";
import { GoalBudgetDetails } from "../components/goal-budget-details";
import { MarkdownArtifactPreview } from "../components/markdown-artifact-preview";
import { PeerConversation } from "../components/peer-conversation";

const api = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  read: vi.fn(),
  pending: vi.fn(),
  paired: vi.fn(),
  status: vi.fn(),
  push: vi.fn(),
  params: {} as Record<string, string>,
  focused: true,
}));
vi.mock("./api", () => ({ rpc: api.rpc }));
vi.mock("./artifact-open", () => ({ readMobileArtifactText: api.read }));
vi.mock("./dispatch", () => ({
  dispatchClient: { pending: api.pending },
  hasPairedDevice: api.paired,
  dispatchStatus: api.status,
  subscribeDispatchStatus: () => () => {},
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./native", () => ({
  useResolvedAppearance: () => "light",
  useMobileTokens: () => ({}),
  useThemedStyles: (create: () => unknown) => create(),
  native: {},
}));
const t = (text: string) => text;
vi.mock("./i18n", () => ({ useI18n: () => ({ t }) }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: api.push }),
  useLocalSearchParams: () => api.params,
  useFocusEffect: (effect: () => void) => {
    const focused = api.focused;
    useEffect(() => (focused ? effect() : undefined), [focused, effect]);
  },
}));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
function content({ children }: { children: ReactNode }) {
  return h("div", null, children);
}
vi.mock("@ardurbot/chat-ui/native", () => ({ ChatMarkdown: content }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: content }));
vi.mock("react-native", () => ({
  Alert: { alert: api.alert },
  StyleSheet: { create: (styles: unknown) => styles },
  ActivityIndicator: () => null,
  View: content,
  Text: content,
  ScrollView: content,
  SafeAreaView: content,
  Modal: content,
  Button: ({
    title,
    onPress,
    disabled,
  }: {
    title: string;
    onPress: () => void;
    disabled: boolean;
  }) => h("button", { type: "button", onClick: onPress, disabled }, title),
  Pressable: ({
    children,
    onPress,
    disabled,
  }: {
    children: ReactNode;
    onPress: () => void;
    disabled: boolean;
  }) => h("button", { type: "button", onClick: onPress, disabled }, children),
  Switch: ({
    value,
    onValueChange,
    disabled,
    accessibilityLabel,
  }: {
    value: boolean;
    onValueChange: (next: boolean) => void;
    disabled: boolean;
    accessibilityLabel: string;
  }) =>
    h(
      "button",
      {
        type: "button",
        role: "switch",
        "aria-checked": value,
        onClick: () => onValueChange(!value),
        disabled,
      },
      accessibilityLabel,
    ),
}));

function pending() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.focused = true;
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
const render = (element: ReactNode) => act(async () => root.render(element));
const button = (title: string) =>
  [...node.querySelectorAll("button")].find((item) => item.textContent === title)!;

it.each(["success", "failure"])(
  "ignores a late permission status %s after withdrawal",
  async (result) => {
    const status = pending();
    const recipient = { name: "Voice", key: "voice", use: "voice", detail: "" };
    api.rpc.mockReturnValueOnce(status.promise).mockResolvedValueOnce({
      recipients: [{ ...recipient, allowed: false }],
    });
    await render(h(AiDataSharing));
    await act(async () => button("Withdraw all mobile permissions").click());
    expect(api.rpc).toHaveBeenLastCalledWith("aiConsent/revoke", { key: null });
    expect(button("Allow on mobile")).toBeDefined();
    await act(async () => {
      if (result === "success") status.resolve({ recipients: [{ ...recipient, allowed: true }] });
      else status.reject(new Error("obsolete status"));
    });
    expect(button("Allow on mobile")).toBeDefined();
    expect(api.alert).not.toHaveBeenCalled();
  },
);

const capabilities = (connectorSearch: boolean) => ({
  settings: { connectorSearch },
  computers: [],
  unsupportedRuntimes: [],
  canConfigure: true,
});
async function refocus() {
  api.focused = false;
  await render(h(Capabilities));
  api.focused = true;
  await render(h(Capabilities));
}

it("keeps the saved capability when a prior focus read finishes last", async () => {
  const refresh = pending();
  api.rpc
    .mockResolvedValueOnce(capabilities(true))
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValueOnce({ connectorSearch: false })
    .mockResolvedValueOnce(capabilities(false));
  await render(h(Capabilities));
  await refocus();
  await act(async () => button("Connector search").click());
  expect(api.rpc).toHaveBeenCalledWith("capabilities/configure", { connectorSearch: false });
  expect(button("Connector search").getAttribute("aria-checked")).toBe("false");
  await act(async () => refresh.resolve(capabilities(true)));
  expect(button("Connector search").getAttribute("aria-checked")).toBe("false");
});

it("unlocks capabilities after a save spans a focus change", async () => {
  const save = pending();
  let enabled = true;
  api.rpc.mockImplementation(async (path) =>
    path === "capabilities/configure" ? save.promise : capabilities(enabled),
  );
  await render(h(Capabilities));
  await act(async () => button("Connector search").click());
  await refocus();
  expect(button("Connector search").disabled).toBe(true);
  enabled = false;
  await act(async () => save.resolve({ connectorSearch: false }));
  expect(button("Connector search").disabled).toBe(false);
  expect(button("Connector search").getAttribute("aria-checked")).toBe("false");
});

it("says that capabilities could not be loaded, and loads them on Retry", async () => {
  api.rpc.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(capabilities(true));
  await render(h(Capabilities));
  expect(node.textContent).toContain("Could not load data");
  expect(node.textContent).not.toContain("Could not save");
  await act(async () => button("Retry").click());
  expect(button("Connector search").getAttribute("aria-checked")).toBe("true");
  expect(node.textContent).not.toContain("Could not load data");
});

it("does not call a saved capability unsaved when reading it back fails", async () => {
  api.rpc.mockResolvedValueOnce(capabilities(true));
  api.rpc.mockResolvedValueOnce({ connectorSearch: false });
  api.rpc.mockRejectedValueOnce(new Error("offline"));
  api.rpc.mockResolvedValue(capabilities(false));
  await render(h(Capabilities));
  await act(async () => button("Connector search").click());
  expect(node.textContent).toContain("Could not load data");
  expect(node.textContent).not.toContain("Could not save");
  await act(async () => button("Retry").click());
  expect(button("Connector search").getAttribute("aria-checked")).toBe("false");
  expect(node.textContent).not.toContain("Could not load data");
});

it("does not offer the previous routine's conversation for a new link", async () => {
  const next = pending();
  api.params = { botId: "first", routineId: "daily" };
  api.rpc
    .mockResolvedValueOnce([{ id: "daily", name: "Old task", crons: [], prompt: "Old prompt" }])
    .mockReturnValueOnce(next.promise);
  await render(h(RoutineDetail));
  expect(button("Open conversation")).toBeDefined();
  api.params = { botId: "second", routineId: "weekly" };
  await render(h(RoutineDetail));
  expect(button("Open conversation")).toBeUndefined();
  await act(async () => next.resolve([]));
  expect(node.textContent).toContain("This routine no longer exists");
  expect(node.textContent).not.toContain("Old prompt");
});

it("ignores an older pending dispatch after the next status cleared it", async () => {
  const old = pending();
  api.status.mockReturnValue("Sending");
  api.paired.mockResolvedValue(true);
  api.pending.mockReturnValueOnce(old.promise).mockResolvedValue(null);
  await render(h(DispatchStatus));
  api.status.mockReturnValue("Delivered");
  await render(h(DispatchStatus));
  expect(node.textContent).toContain("Delivered");
  await act(async () => old.resolve({ id: "old" }));
  expect(button("Discard")).toBeUndefined();
  expect(node.textContent).toContain("Delivered");
});

it("hides the old discard action while checking a new dispatch status", async () => {
  const next = pending();
  api.status.mockReturnValue("Waiting for home");
  api.paired.mockResolvedValue(true);
  api.pending.mockResolvedValueOnce({ id: "old" }).mockReturnValueOnce(next.promise);
  await render(h(DispatchStatus));
  expect(button("Discard")).toBeDefined();
  api.status.mockReturnValue("Delivered");
  await render(h(DispatchStatus));
  expect(button("Discard")).toBeUndefined();
  await act(async () => next.resolve(null));
  expect(node.textContent).toContain("Delivered");
});

it("does not restore dispatch controls from an old pairing read", async () => {
  const old = pending();
  api.status.mockReturnValue("Sending");
  api.paired.mockReturnValueOnce(old.promise).mockResolvedValue(false);
  api.pending.mockResolvedValue({ id: "pending" });
  await render(h(DispatchStatus));
  api.status.mockReturnValue(null);
  await render(h(DispatchStatus));
  await act(async () => old.resolve(true));
  expect(button("Retry")).toBeUndefined();
});

it("clears a peer transcript when the same peer is viewed from another bot", async () => {
  const next = pending();
  const peer = { peerBotId: "peer", peerName: "Peer", botName: "Bot", onOpenPeer: vi.fn() };
  const blocks = [{ kind: "bot_message_sent", toBotId: "peer", text: "First bot's message" }];
  api.rpc
    .mockResolvedValueOnce({ messages: [{ id: "one", role: "bot", blocks }] })
    .mockReturnValueOnce(next.promise);
  await render(h(PeerConversation, { ...peer, botId: "first" }));
  expect(node.textContent).toContain("First bot's message");
  await render(h(PeerConversation, { ...peer, botId: "second" }));
  expect(node.textContent).not.toContain("First bot's message");
  await act(async () => next.reject(new Error("offline")));
  expect(node.textContent).toContain("Could not load this chat.");
  expect(node.textContent).not.toContain("First bot's message");
});

it("removes the old markdown while another thread's file is loading", async () => {
  const next = pending();
  api.read.mockResolvedValueOnce("Private notes").mockReturnValueOnce(next.promise);
  const preview = (botId: string) =>
    h(MarkdownArtifactPreview, {
      threadTarget: { botId },
      target: { artifactId: "same", name: "Notes", mimeType: "text/markdown" },
      onClose: vi.fn(),
    });
  await render(preview("first"));
  expect(node.textContent).toContain("Private notes");
  await render(preview("second"));
  expect(node.textContent).not.toContain("Private notes");
  await act(async () => next.resolve("Second notes"));
  expect(node.textContent).toContain("Second notes");
});

it("keeps the new group's goal when a previous delivery refresh finishes", async () => {
  const old = pending();
  const goal = {
    id: "old",
    groupId: "first",
    usedTokens: 0,
    availableTokens: 10,
    reservedTokens: 0,
    boardDeliveryActions: [{ id: "delivery", attempt: 1 }],
  };
  api.rpc.mockImplementation(async (path, body) => {
    if (path === "groups/list") return [];
    if (path === "goals/boardDelivery") return goal;
    return body.groupId === "first"
      ? goal
      : { ...goal, id: "new", groupId: "second", boardDeliveryActions: [] };
  });
  await render(h(GoalBudgetDetails, { groupId: "first" }));
  await act(async () => button("Goal").click());
  api.rpc.mockResolvedValueOnce(goal).mockReturnValueOnce(old.promise);
  await act(async () => button("Mark board update handled").click());
  await render(h(GoalBudgetDetails, { groupId: "second" }));
  expect(button("Goal")).toBeDefined();
  await act(async () => old.resolve(goal));
  expect(button("Goal")).toBeDefined();
});

it.each(["Mark done", "Mark board update handled"])(
  "does not restore %s from a pre-change goal poll",
  async (action) => {
    vi.useFakeTimers();
    const poll = pending();
    const step = {
      id: "step",
      title: "Review",
      ownerIsUser: true,
      prerequisiteIds: [],
      status: "pending",
    };
    const goal = {
      id: "goal",
      groupId: "group",
      status: "running",
      usedTokens: 0,
      availableTokens: 10,
      reservedTokens: 0,
      plan: { revision: 1, steps: [step] },
      boardDeliveryActions: [{ id: "delivery", attempt: 1 }],
    };
    const updated = {
      ...goal,
      plan: { revision: 2, steps: [{ ...step, status: "done" }] },
      boardDeliveryActions: [],
    };
    api.rpc
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(goal)
      .mockResolvedValueOnce(goal)
      .mockReturnValueOnce(poll.promise)
      .mockResolvedValue(updated);
    await render(h(GoalBudgetDetails, { groupId: "group" }));
    await act(async () => button("Goal").click());
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    await act(async () => button(action).click());
    expect(button("Reopen")).toBeDefined();
    await act(async () => poll.resolve(goal));
    expect(button(action)).toBeUndefined();
    expect(button("Reopen")).toBeDefined();
  },
);

it("offers Retry when the AI permissions cannot be loaded", async () => {
  api.rpc.mockRejectedValueOnce(new TypeError("Network request failed"));
  api.rpc.mockResolvedValueOnce({ recipients: [] });
  await render(h(AiDataSharing));
  expect(node.textContent).toContain("Could not load permissions.");
  await act(async () => button("Retry").click());
  expect(node.textContent).not.toContain("Could not load permissions.");
  expect(node.textContent).toContain("No AI services configured.");
});

it("offers Retry when a routine cannot be loaded, but not when it is gone", async () => {
  api.params = { botId: "bot", routineId: "one" };
  api.rpc.mockRejectedValueOnce(new TypeError("Network request failed"));
  api.rpc.mockResolvedValueOnce([]);
  await render(h(RoutineDetail));
  expect(node.textContent).toContain("Could not load routine");
  await act(async () => button("Retry").click());
  expect(node.textContent).toContain("This routine no longer exists");
  expect(button("Retry")).toBeUndefined();
});
