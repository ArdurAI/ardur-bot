// @vitest-environment jsdom
import { composerDrafts } from "@ardurbot/core";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ThreadRoute from "../app/thread";
import type * as Api from "./api";
import { rpc, subscribeThread } from "./api";
import { threadRefreshDelayMs } from "./refresh";
import { clearSessionToken } from "./session";

const route = vi.hoisted(() => ({
  params: { botId: "first", messageId: undefined as string | undefined },
  isFocused: () => true,
  behind: false,
  setOptions: vi.fn(),
  setParams: vi.fn(),
}));
vi.mock("expo-router", () => ({
  useRouter: () => route,
  useNavigation: () => route,
  useLocalSearchParams: () => route.params,
  useFocusEffect: (effect: () => undefined | (() => void)) => {
    const { behind } = route;
    useEffect(() => (behind ? undefined : effect()), [behind, effect]);
  },
}));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => false }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: box,
  useKeyboardState: () => false,
}));
function box({ children }: { children: ReactNode }) {
  return createElement("div", null, children);
}
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Platform: { OS: "android" },
  View: box,
  Text: box,
  Modal: () => null,
  TextInput: ({ value, onChangeText }: { value: string; onChangeText: (text: string) => void }) => {
    field = { value, type: onChangeText };
    return null;
  },
  FlatList: () => null,
  ScrollView: () => null,
  Pressable: ({
    accessibilityLabel,
    onPress,
    disabled,
  }: {
    accessibilityLabel: string;
    onPress: () => void;
    disabled?: boolean;
  }) => createElement("button", { type: "button", onClick: onPress, disabled }, accessibilityLabel),
}));
vi.mock("expo-clipboard", () => ({}));
vi.mock("expo-secure-store", () => ({ setItemAsync: vi.fn(async () => {}) }));
vi.mock("./dispatch", () => ({}));
vi.mock("./ai-consent", () => ({}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof Api>()),
  rpc: vi.fn(),
  subscribeThread: vi.fn(() => new Promise(() => {})),
}));
vi.mock("./native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("./live-notifications", () => ({
  setOpenNotificationThread: vi.fn(async () => {}),
  dismissThreadNotifications: vi.fn(async () => {}),
  stopLiveNotifications: vi.fn(async () => {}),
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./artifact-open", () => ({}));
vi.mock("./pick-attachments", () => ({}));
vi.mock("./voice", () => ({ stopSpeaking: vi.fn() }));
vi.mock("@ardurbot/chat-ui/native", () => ({}));
vi.mock("../components/AppConnectCard", () => ({}));
vi.mock("../components/ApprovalPreview", () => ({}));
vi.mock("../components/AskActions", () => ({}));
vi.mock("../components/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/bot-runtime-label", () => ({}));
vi.mock("../components/compact-work-record", () => ({}));
vi.mock("../components/composer-recipients", () => ({}));
vi.mock("../components/context-section", () => ({}));
vi.mock("../components/coordination-line", () => ({}));
vi.mock("../components/DispatchStatus", () => ({ DispatchStatus: () => null }));
vi.mock("../components/markdown-artifact-preview", () => ({}));
vi.mock("../components/message-feedback", () => ({}));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../components/peer-message-receipt", () => ({}));
vi.mock("../components/run-evidence", () => ({}));

const running = {
  threadId: "thread",
  cursor: 1,
  run: { id: "run", status: "running" },
  messages: [],
  olderCursor: null,
};
const stopped = { ...running, cursor: 2, run: null };
function deferredSnapshot() {
  let resolve!: (value: typeof running | typeof stopped) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<typeof running | typeof stopped>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let field: { value: string; type: (text: string) => void };
const get = vi.fn();
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const render = () => act(async () => root.render(createElement(ThreadRoute)));
const send = () => [...node.querySelectorAll("button")].find((b) => b.textContent === "Send");
const stop = () => [...node.querySelectorAll("button")].find((b) => b.textContent === "Stop");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  route.params = { botId: "first", messageId: undefined };
  route.behind = false;
  get.mockReset();
  vi.mocked(rpc)
    .mockReset()
    .mockImplementation(async (path) => {
      if (path === "threads/messages")
        return { threadId: "thread", messages: [], olderCursor: null };
      return path === "threads/get" ? get() : [];
    });
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  composerDrafts.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("does not offer Stop for the last bot while the next snapshot is pending", async () => {
  get.mockResolvedValueOnce(running).mockReturnValue(new Promise(() => {}));
  await render();
  expect(stop()).toBeDefined();
  route.params.botId = "second";
  await render();
  await act(async () => stop()?.click());
  expect(rpc).not.toHaveBeenCalledWith("threads/stop", { botId: "second" });
  expect(stop()).toBeUndefined();
});

it("does not restore Stop when an earlier poll finishes after the stop refresh", async () => {
  const poll = deferredSnapshot();
  get
    .mockResolvedValueOnce(running)
    .mockReturnValueOnce(poll.promise)
    .mockResolvedValueOnce(stopped);
  await render();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(threadRefreshDelayMs("running"));
  });
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => stop()!.click());
  expect(stop()).toBeUndefined();
  await act(async () => poll.resolve(running));
  expect(stop()).toBeUndefined();
});

it("ignores a late load failure from the previous bot", async () => {
  const first = deferredSnapshot();
  get.mockReturnValueOnce(first.promise).mockResolvedValue(stopped);
  await render();
  route.params.botId = "second";
  await render();
  await act(async () => first.reject(new Error("Previous bot failed")));
  expect(node.textContent).not.toContain("Previous bot failed");
});

it("says that the chat could not load, and stops saying so once it is there", async () => {
  get.mockRejectedValueOnce(new TypeError("Network request failed")).mockResolvedValue(running);
  await render();
  expect(node.textContent).toContain("Could not load this chat.");
  expect(node.textContent).not.toContain("Network request failed");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(threadRefreshDelayMs(undefined));
  });
  expect(stop()).toBeDefined();
  expect(node.textContent).not.toContain("Could not load this chat.");
});

it("does not replace a newer snapshot with a slow initial load of the same bot", async () => {
  const first = deferredSnapshot();
  get.mockReturnValueOnce(first.promise).mockResolvedValueOnce(stopped);
  await render();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(threadRefreshDelayMs(undefined));
  });
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => first.resolve(running));
  expect(stop()).toBeUndefined();
});

it("shows a load that finishes while a newer refresh is still pending", async () => {
  const first = deferredSnapshot();
  get.mockReturnValueOnce(first.promise).mockReturnValue(new Promise(() => {}));
  await render();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(threadRefreshDelayMs(undefined));
  });
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => first.resolve(running));
  expect(stop()).toBeDefined();
});

it("keeps a live request for input when an idle poll finishes after cleanup", async () => {
  const poll = deferredSnapshot();
  get.mockResolvedValueOnce(stopped).mockReturnValueOnce(poll.promise);
  await render();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(threadRefreshDelayMs(undefined));
  });
  const event = vi.mocked(subscribeThread).mock.calls.at(-1)![2];
  await act(async () => event({ type: "run.waiting_input", runId: "new", seq: 3 }));
  expect(stop()).toBeDefined();
  await act(async () => poll.resolve(stopped));
  expect(stop()).toBeDefined();
});

it("keeps a search result's snapshot when the original thread load finishes last", async () => {
  const first = deferredSnapshot();
  get.mockReturnValueOnce(first.promise).mockResolvedValueOnce(stopped);
  await render();
  route.params.messageId = "result";
  await render();
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => first.resolve(running));
  expect(stop()).toBeUndefined();
});

it("ignores a message jump failure after leaving the search result", async () => {
  const jump = deferredSnapshot();
  get.mockResolvedValueOnce(stopped).mockReturnValueOnce(jump.promise);
  await render();
  route.params.messageId = "result";
  await render();
  route.params.messageId = undefined;
  await render();
  await act(async () => jump.reject(new Error("Previous result failed")));
  expect(node.textContent).not.toContain("Previous result failed");
});

it("keeps unsent words with their chat, also when sending fails after it was left", async () => {
  let fail!: (error: Error) => void;
  get.mockResolvedValue(stopped);
  await render();
  await act(async () => field.type("tea for two"));
  route.params.botId = "second";
  await render();
  expect(field.value).toBe("");
  route.params.botId = "first";
  await render();
  expect(field.value).toBe("tea for two");

  vi.mocked(rpc).mockImplementation(async (path) =>
    path === "threads/send"
      ? new Promise((_, reject) => {
          fail = reject;
        })
      : path === "threads/get"
        ? get()
        : [],
  );
  await act(async () => send()!.click());
  route.params.botId = "second";
  await render();
  await act(async () => fail(new Error("offline")));
  expect(field.value).toBe("");
  route.params.botId = "first";
  await render();
  expect(field.value).toBe("tea for two");

  // The same words once more: the server must see that it is the same message.
  await act(async () => send()!.click());
  const nonces = vi
    .mocked(rpc)
    .mock.calls.filter(([path]) => path === "threads/send")
    .map(([, input]) => (input as { clientNonce: string }).clientNonce);
  expect(nonces).toHaveLength(2);
  expect(nonces[0]).toBeTruthy();
  expect(nonces[1]).toBe(nonces[0]);
});

it("shows what was written on another screen of the same chat after going back", async () => {
  get.mockResolvedValue(stopped);
  await render();
  await act(async () => field.type("tea"));
  route.behind = true;
  await render();
  composerDrafts.save("first", { text: "tea and cake", skill: null, mentions: [] });
  route.behind = false;
  await render();
  expect(field.value).toBe("tea and cake");
  await act(async () => field.type("tea and cake for two"));
  expect(composerDrafts.read("first").text).toBe("tea and cake for two");
});

it("keeps the message that unsent words answer, also when sending fails", async () => {
  const cancelReply = () =>
    [...node.querySelectorAll("button")].find((b) => b.textContent === "Cancel reply");
  get.mockResolvedValue(stopped);
  const reply = { id: "question", role: "bot", blocks: [{ kind: "text", text: "Milk?" }] };
  composerDrafts.save("first", { text: "yes", skill: null, mentions: [], reply });
  await render();
  expect(cancelReply()).toBeDefined();
  route.params.botId = "second";
  await render();
  expect(cancelReply()).toBeUndefined();
  route.params.botId = "first";
  await render();

  vi.mocked(rpc).mockImplementation(async (path) => {
    if (path === "threads/send") throw new Error("offline");
    return path === "threads/get" ? get() : [];
  });
  await act(async () => send()!.click());
  expect(field.value).toBe("yes");
  expect(cancelReply()).toBeDefined();
  await act(async () => send()!.click());
  const sent = vi
    .mocked(rpc)
    .mock.calls.filter(([path]) => path === "threads/send")
    .map(([, input]) => input as { clientNonce: string; replyToMessageId?: string });
  expect(sent.map((input) => input.replyToMessageId)).toEqual(["question", "question"]);
  expect(sent[1]!.clientNonce).toBe(sent[0]!.clientNonce);

  // The whole chat is loaded and the message is no longer in it, so the server would refuse.
  get.mockResolvedValue({ ...stopped, botId: "first", olderCursor: null });
  route.params.botId = "second";
  await render();
  route.params.botId = "first";
  await render();
  expect(cancelReply()).toBeUndefined();

  // The page around an old message lacks the newest messages, so it proves nothing.
  const old = { id: "old", role: "user", blocks: [{ kind: "text", text: "Tea?" }] };
  vi.mocked(rpc).mockImplementation(async (path) =>
    path === "threads/get"
      ? get()
      : path === "threads/messages"
        ? { threadId: "thread", messages: [old], olderCursor: null }
        : [],
  );
  route.params.messageId = "old";
  await render();
  expect(vi.mocked(rpc).mock.calls.some(([path]) => path === "threads/messages")).toBe(true);
  expect(cancelReply()).toBeDefined();
  route.params.messageId = undefined;

  get.mockResolvedValue({ ...stopped, botId: "first", olderCursor: 12 });
  route.params.botId = "second";
  await render();
  route.params.botId = "first";
  await render();
  await act(async () => cancelReply()!.click());
  expect(composerDrafts.read("first").reply).toBeNull();
});

it("does not take away words written while an earlier message is sent", async () => {
  let finish!: (sent: unknown) => void;
  get.mockResolvedValue(stopped);
  await render();
  await act(async () => field.type("tea for two"));
  vi.mocked(rpc).mockImplementation(async (path) =>
    path === "threads/send"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : path === "threads/get"
        ? get()
        : [],
  );
  await act(async () => send()!.click());
  expect(field.value).toBe("");
  await act(async () => field.type("and cake"));
  await act(async () => finish({ kind: "started", runId: "run", taskId: "task" }));
  expect(field.value).toBe("and cake");
});

it("does not bring a message back after the person signed out", async () => {
  let fail!: (error: Error) => void;
  get.mockResolvedValue(stopped);
  await render();
  await act(async () => field.type("tea for two"));
  vi.mocked(rpc).mockImplementation(async (path) =>
    path === "threads/send"
      ? new Promise((_, reject) => {
          fail = reject;
        })
      : path === "threads/get"
        ? get()
        : [],
  );
  await act(async () => send()!.click());
  await act(async () => root.unmount());
  await clearSessionToken();
  await act(async () => fail(new Error("signed out")));
  root = createRoot(node);
  await render();
  expect(field.value).toBe("");
});
