// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, createElement as h, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Home from "../app/index";
import { ErrorPage } from "../components/error-page";
import { useNotificationTaps } from "./board-notifications";

const api = vi.hoisted(() => ({
  rpc: vi.fn(),
  initial: vi.fn(),
  select: vi.fn(),
  router: { push: vi.fn(), navigate: vi.fn() },
  last: vi.fn(),
  listen: vi.fn(),
  focused: true,
}));
vi.mock("./api", () => ({
  rpc: api.rpc,
  selectInitialSpace: api.initial,
  selectSpace: api.select,
  loadSessionToken: async () => "session",
}));
vi.mock("./activity-mode", () => ({ loadActivityMode: async () => false }));
vi.mock("./activity", () => ({}));
vi.mock("./dispatch", () => ({ hasPairedDevice: async () => false }));
vi.mock("./live-notifications", () => ({}));
vi.mock("./push", () => ({ registerPushToken: async () => undefined }));
vi.mock("./appearance", () => ({
  mobileTokens: () => ({}),
  resolveMobileAppearance: () => "light",
}));
vi.mock("./native", () => ({ native: {}, useThemedStyles: () => ({}) }));
vi.mock("./i18n", () => ({ useI18n: () => ({ t: (s: string) => s }), t: (s: string) => s }));
vi.mock("../components/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/bot-organize-modal", () => ({ BotOrganizeModal: () => null }));
vi.mock("../components/group-avatar", () => ({ GroupAvatar: () => null }));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("expo-notifications", () => ({
  getLastNotificationResponseAsync: api.last,
  addNotificationResponseReceivedListener: api.listen,
}));
vi.mock("expo-router", () => ({
  useRouter: () => api.router,
  useFocusEffect: (effect: () => void) => {
    const focused = api.focused;
    useEffect(() => (focused ? effect() : undefined), [focused, effect]);
  },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock("react-native", () => ({
  AppState: { currentState: "active" },
  ActivityIndicator: () => null,
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children: ReactNode }) => h("div", null, children),
  Text: ({ children }: { children: ReactNode }) => h("span", null, children),
  Pressable: ({
    accessibilityLabel,
    onPress,
    children,
  }: {
    accessibilityLabel?: string;
    onPress: () => void;
    children: ReactNode;
  }) =>
    h("button", { type: "button", "aria-label": accessibilityLabel, onClick: onPress }, children),
  TextInput: ({ onChangeText }: { onChangeText: (value: string) => void }) =>
    h("input", {
      onInput: (event: React.FormEvent<HTMLInputElement>) =>
        onChangeText(event.currentTarget.value),
    }),
  RefreshControl: ({ refreshing, onRefresh }: { refreshing: boolean; onRefresh: () => void }) =>
    h("button", { type: "button", "aria-busy": refreshing, onClick: onRefresh }, "Refresh"),
  FlatList: ({
    data,
    renderItem,
    refreshControl,
    ListEmptyComponent,
  }: {
    data: unknown[];
    ListEmptyComponent: ReactNode;
    renderItem: (row: { item: unknown }) => ReactNode;
    refreshControl: ReactNode;
  }) =>
    h(
      "div",
      null,
      refreshControl,
      data.length ? null : ListEmptyComponent,
      data.map((item, i) => h("div", { key: i }, renderItem({ item }))),
    ),
}));

function pending() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { resolve, promise };
}
const navigation = { current: { bots: [], groups: [], botSections: [] }, spaces: [] };
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  node = document.createElement("div");
  root = createRoot(node);
  api.focused = true;
  api.initial.mockResolvedValue(true);
  api.rpc.mockImplementation(async (path) => (path === "me" ? { spaceId: "first" } : navigation));
  api.listen.mockReturnValue({ remove: vi.fn() });
  api.select.mockResolvedValue(true);
  api.last.mockResolvedValue(null);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("does not select a default space from an inbox response after blur", async () => {
  const old = pending();
  api.rpc.mockReturnValueOnce(old.promise);
  await act(async () => root.render(h(Home)));
  expect(api.rpc).toHaveBeenCalledWith("spaces/list");
  api.focused = false;
  await act(async () => root.render(h(Home)));
  await act(async () => old.resolve(navigation));
  expect(api.initial).not.toHaveBeenCalled();
  api.focused = true;
  await act(async () => root.render(h(Home)));
  expect(api.initial).toHaveBeenCalledExactlyOnceWith("first");
});

it("keeps a newer pull to refresh busy when the earlier request finishes", async () => {
  await act(async () => root.render(h(Home)));
  const old = pending();
  const next = pending();
  const refresh = node.querySelector<HTMLButtonElement>("[aria-busy]")!;
  api.rpc.mockReturnValueOnce(old.promise);
  await act(async () => refresh.click());
  api.rpc.mockReturnValueOnce(next.promise);
  await act(async () => refresh.click());
  await act(async () => old.resolve(navigation));
  expect(refresh.getAttribute("aria-busy")).toBe("true");
  await act(async () => next.resolve(navigation));
  expect(refresh.getAttribute("aria-busy")).toBe("false");
});

async function openSearch() {
  vi.useFakeTimers();
  await act(async () => root.render(h(Home)));
  await act(async () => node.querySelector<HTMLButtonElement>('[aria-label="Search"]')!.click());
  const input = node.querySelector("input")!;
  return (value: string) =>
    act(async () => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

it("removes the previous action as soon as the search query changes", async () => {
  const type = await openSearch();
  const hit = { title: "First hit", kind: "message", botId: "first" };
  api.rpc.mockResolvedValueOnce({ hits: [hit] });
  await type("first");
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(node.textContent).toContain("First hit");
  await type("second");
  expect(node.textContent).not.toContain("First hit");
  api.rpc.mockResolvedValueOnce({ hits: [{ ...hit, title: "Next hit", botId: "second" }] });
  await act(async () => vi.advanceTimersByTimeAsync(200));
  const next = [...node.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Next hit"),
  );
  await act(async () => next!.click());
  expect(api.router.push).toHaveBeenCalledWith({
    pathname: "/thread",
    params: { botId: "second", name: "Next hit" },
  });
});

it("says that the search failed instead of No results, and searches again on Retry", async () => {
  const type = await openSearch();
  api.rpc.mockRejectedValueOnce(new TypeError("Network request failed"));
  await type("tea");
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(node.textContent).toContain("Could not search");
  expect(node.textContent).not.toContain("No results");
  const retry = [...node.querySelectorAll("button")].find((b) => b.textContent === "Retry");
  api.rpc.mockResolvedValueOnce({ hits: [] });
  await act(async () => retry!.click());
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(node.textContent).toContain("No results");
  expect(node.textContent).not.toContain("Could not search");
});

it("discards a search that resolves while the inbox is blurred", async () => {
  const type = await openSearch();
  const old = pending();
  api.rpc.mockReturnValueOnce(old.promise);
  await type("daily");
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(api.rpc).toHaveBeenCalledWith("search/query", { q: "daily" });
  api.focused = false;
  await act(async () => root.render(h(Home)));
  await act(async () => old.resolve({ hits: [{ title: "Old space", botId: "old" }] }));
  api.focused = true;
  await act(async () => root.render(h(Home)));
  expect(node.textContent).not.toContain("Old space");
  api.rpc.mockResolvedValueOnce({ hits: [{ title: "New space", botId: "new" }] });
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(node.textContent).toContain("New space");
});

function Listener() {
  useNotificationTaps(true);
  return null;
}

function tap(identifier: string, data: Record<string, unknown>) {
  return { notification: { request: { identifier, content: { data } } } };
}

function response(id: string) {
  return tap(id, { board: { spaceId: id, workspaceId: "workspace", itemId: id } });
}

it("opens the chat that a tapped message is about, also over a slow board", async () => {
  const old = pending();
  api.last.mockResolvedValueOnce(null);
  api.select.mockReturnValueOnce(old.promise);
  await act(async () => root.render(h(Listener)));
  const notify = api.listen.mock.calls[0]![0];
  const chat = { kind: "completion", botId: "tea", threadId: "thread", spaceId: "kitchen" };
  await act(async () => notify(response("first")));
  await act(async () => notify(tap("bot", chat)));
  await act(async () => old.resolve(true));
  expect(api.router.push).not.toHaveBeenCalled();
  expect(api.router.navigate).toHaveBeenCalledExactlyOnceWith({
    pathname: "/thread",
    params: { botId: "tea", spaceId: "kitchen" },
  });
  await act(async () => notify(tap("group", { ...chat, groupId: "cooks" })));
  expect(api.router.navigate).toHaveBeenLastCalledWith({
    pathname: "/group-thread",
    params: { groupId: "cooks", spaceId: "kitchen" },
  });
  // A server from before this change does not name the space.
  await act(async () => notify(tap("old", { kind: "completion", botId: "tea" })));
  expect(api.router.navigate).toHaveBeenCalledTimes(2);
});

it("does not open a tapped message again when the layout starts again", async () => {
  api.last.mockResolvedValue(tap("once", { botId: "tea", spaceId: "kitchen" }));
  await act(async () => root.render(h(Listener)));
  expect(api.router.navigate).toHaveBeenCalledOnce();
  await act(async () => root.render(null));
  await act(async () => root.render(h(Listener)));
  expect(api.last).toHaveBeenCalledTimes(2);
  expect(api.router.navigate).toHaveBeenCalledOnce();
});

it("opens a tapped message after all when the layout stopped before its page was open", async () => {
  api.last.mockResolvedValue(response("late"));
  api.select.mockReturnValueOnce(new Promise(() => undefined));
  await act(async () => root.render(h(Listener)));
  await act(async () => root.render(null));
  expect(api.router.push).not.toHaveBeenCalled();
  await act(async () => root.render(h(Listener)));
  expect(api.router.push).toHaveBeenCalledOnce();
});

it("offers to draw a failed screen again", async () => {
  const retry = vi.fn(async () => undefined);
  await act(async () => root.render(h(ErrorPage, { error: new Error("private detail"), retry })));
  expect(node.textContent).toContain("Something went wrong");
  expect(node.textContent).not.toContain("private detail");
  await act(async () => node.querySelector("button")!.click());
  expect(retry).toHaveBeenCalledOnce();
});

it.each(["startup lookup", "space selection"])(
  "prefers the latest notification over a slow %s",
  async (slow) => {
    const old = pending();
    if (slow === "startup lookup") api.last.mockReturnValueOnce(old.promise);
    else api.select.mockReturnValueOnce(old.promise);
    await act(async () => root.render(h(Listener)));
    const notify = api.listen.mock.calls[0]![0];
    if (slow === "space selection") {
      await act(async () => notify(response("first")));
      expect(api.select).toHaveBeenCalledWith("first");
    }
    await act(async () => notify(response("next")));
    await act(async () => old.resolve(slow === "startup lookup" ? response("first") : true));
    expect(api.select).toHaveBeenLastCalledWith("next");
    expect(api.router.push).toHaveBeenCalledExactlyOnceWith({
      pathname: "/overview",
      params: { view: "board", workspace: "workspace", item: "next" },
    });
  },
);
