// @vitest-environment jsdom

import type { WorkItem } from "@ardurbot/contracts/board";
import { BoardViewSchema, WorkItemSchema } from "@ardurbot/contracts/board";
import type { ReactNode } from "react";
import { act, createElement as h, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BoardScreen from "../app/board";
import BoardsSettings from "../app/boards-settings";
import FilesScreen from "../app/ide";
import { MobileBoard } from "../components/board-view";
import { rpc } from "./api";

const fakes = vi.hoisted(() => ({
  space: "space",
  read: vi.fn(),
  params: {} as Record<string, string>,
  setParams: vi.fn(),
  push: vi.fn(),
  paired: false,
  pairing: vi.fn(),
  requestClose: undefined as (() => void) | undefined,
  alert: vi.fn(),
  save: vi.fn(),
}));
vi.mock("./api", () => ({ rpc: vi.fn(), selectedSpaceId: () => fakes.space }));
vi.mock("./dispatch", () => ({ hasPairedDevice: () => fakes.pairing() }));
vi.mock("./learning", () => ({
  loadLearningSettings: async () => ({ enabled: false, canConfigure: true }),
  enableLearningReview: vi.fn(),
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: fakes.read,
  setItemAsync: fakes.save.mockResolvedValue(undefined),
}));
const translate = (text: string) => text;
vi.mock("./i18n", () => ({ dateLocaleForUi: () => "en", useI18n: () => ({ t: translate }) }));
vi.mock("./native", () => ({ useMobileTokens: () => ({}), useResolvedAppearance: () => "light" }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  Redirect: ({ href }: { href: unknown }) => h("output", null, JSON.stringify(href)),
  useLocalSearchParams: () => fakes.params,
  useRouter: () => ({ setParams: fakes.setParams, push: fakes.push }),
  useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  AppState: { currentState: "active" },
  Alert: { alert: fakes.alert },
  ActivityIndicator: () => h("span", null, "Loading"),
  View: ({ children }: { children: ReactNode }) => h("div", null, children),
  ScrollView: ({ children }: { children: ReactNode }) => h("div", null, children),
  Text: ({ children }: { children: ReactNode }) => h("span", null, children),
  Modal: ({
    visible,
    children,
    onRequestClose,
  }: {
    visible: boolean;
    children: ReactNode;
    onRequestClose?: () => void;
  }) => {
    fakes.requestClose = onRequestClose;
    return visible ? h("div", { role: "dialog" }, children) : null;
  },
  Button: ({
    title,
    onPress,
    disabled,
  }: {
    title: string;
    onPress: () => void;
    disabled?: boolean;
  }) => h("button", { type: "button", onClick: onPress, disabled }, title),
  Switch: ({
    value,
    onValueChange,
    accessibilityLabel,
  }: {
    value: boolean;
    onValueChange: (v: boolean) => void;
    accessibilityLabel: string;
  }) =>
    h("input", {
      type: "checkbox",
      checked: value,
      "aria-label": accessibilityLabel,
      onChange: () => onValueChange(!value),
    }),
  TextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (v: string) => void;
    accessibilityLabel: string;
  }) =>
    h("input", {
      value,
      "aria-label": accessibilityLabel,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChangeText(event.target.value),
    }),
  FlatList: ({
    data,
    renderItem,
    ListEmptyComponent,
  }: {
    data: WorkItem[];
    renderItem: (value: { item: WorkItem }) => ReactNode;
    ListEmptyComponent?: ReactNode;
  }) =>
    h(
      "div",
      null,
      data.length
        ? data.map((item) => h("div", { key: item.id }, renderItem({ item })))
        : ListEmptyComponent,
    ),
}));
const item = WorkItemSchema.parse({
  id: "work-a",
  title: "Ready work",
  description: "Item description",
  acceptanceCriteria: "Verify results",
  type: "task",
  status: "open",
  priority: 1,
  assignee: null,
  labels: [],
  parent: null,
  dependencies: [],
  dueAt: null,
  deferUntil: null,
  estimateMinutes: null,
  externalRef: null,
  createdAt: "",
  updatedAt: "",
  closedAt: null,
  commentCount: 0,
  comments: [],
  history: [],
});
const board = BoardViewSchema.parse({
  workspaces: [
    {
      id: "workspace",
      kind: "space",
      name: "Board",
      path: "/fixture/board",
      prefix: "board",
      enabled: true,
      initialized: true,
    },
  ],
  workspaceId: "workspace",
  snapshot: { items: [item], readyIds: [item.id], blockedIds: [] },
  selected: null,
  followingIds: [],
  bots: [],
  problem: null,
});
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  fakes.space = "space";
  fakes.read.mockReset().mockResolvedValue(null);
  fakes.params = {};
  fakes.paired = false;
  fakes.pairing.mockReset().mockImplementation(async () => fakes.paired);
  vi.mocked(rpc).mockImplementation(async (procedure) =>
    procedure === "board/view"
      ? board
      : procedure === "me"
        ? { isDeploymentOwner: true }
        : procedure === "bots/list"
          ? []
          : procedure === "board/workspaces"
            ? { workspaces: board.workspaces, problem: null }
            : procedure === "board/upkeep"
              ? { enabled: true }
              : item,
  );
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const button = (title: string) =>
  [...node.querySelectorAll("button")].find((button) => button.textContent === title)!;
it("preserves legacy Board item links under Overview", async () => {
  fakes.params = { workspace: "workspace", item: "work-a" };
  await act(async () => root.render(h(BoardScreen)));
  expect(JSON.parse(node.textContent!)).toEqual({
    pathname: "/overview",
    params: { workspace: "workspace", item: "work-a", view: "board" },
  });
});
it("loads the whole board and opens items through the Overview selection", async () => {
  await act(async () => root.render(h(MobileBoard)));
  expect(node.textContent).toContain("Ready work");
  await act(async () => button("Ready work").click());
  expect(fakes.setParams).toHaveBeenCalledWith({
    view: "board",
    workspace: "workspace",
    item: "work-a",
  });
  expect(
    vi.mocked(rpc).mock.calls.filter(([procedure]) => procedure === "board/view"),
  ).toHaveLength(1);
});
it("follows and changes status through the shared authorized RPCs", async () => {
  vi.mocked(rpc).mockImplementation(async (procedure) =>
    procedure === "board/view" ? { ...board, selected: item } : item,
  );
  await act(async () => root.render(h(MobileBoard)));
  await act(async () => button("Follow").click());
  expect(rpc).toHaveBeenCalledWith("board/follow", {
    workspaceId: "workspace",
    id: "work-a",
    following: true,
  });
  const blocked = [...node.querySelectorAll('[role="dialog"] button')].find(
    (button) => button.textContent === "Blocked",
  )!;
  await act(async () => (blocked as HTMLButtonElement).click());
  expect(rpc).toHaveBeenCalledWith("board/update", {
    workspaceId: "workspace",
    id: "work-a",
    patch: { status: "blocked", deferUntil: null },
  });
  // The open item covers the page, so Undo has to be inside it.
  expect(button("Undo").closest('[role="dialog"]')).not.toBeNull();
});
it("shows an item's days, labels and the titles of linked items", async () => {
  const selected: WorkItem = {
    ...item,
    assignee: "Mia",
    dueAt: "2027-01-02T00:00:00Z",
    labels: ["party"],
    dependencies: [
      { id: "tea-party", type: "parent-child", direction: "outgoing" },
      { id: "gone", type: "blocks", direction: "outgoing" },
    ],
  };
  vi.mocked(rpc).mockResolvedValue({
    ...board,
    snapshot: {
      ...board.snapshot,
      items: [selected, { ...item, id: "tea-party", title: "Tea party" }],
    },
    selected,
  });
  await act(async () => root.render(h(MobileBoard)));
  const text = node.querySelector('[role="dialog"]')!.textContent;
  expect(text).toContain("Assignee Mia");
  expect(text).toContain("Due Jan 2, 2027");
  expect(text).toContain("Labels party");
  expect(text).toContain("Part ofTea partyBlocked bygone");
  expect(text).not.toContain("Defer until");
});
it("offers Send only for bots that can reach the board, and says when none can", async () => {
  const boxed = { id: "boxed", name: "Boxed", canReachBoard: false };
  let bots: object[] = [
    { id: "host", name: "Host", canReachBoard: true },
    boxed,
    { id: "older", name: "Older" },
  ];
  vi.mocked(rpc).mockImplementation(async (procedure) =>
    procedure === "board/view" ? { ...board, selected: item, bots } : item,
  );
  await act(async () => root.render(h(MobileBoard)));
  expect(button("Host")).toBeDefined();
  expect(button("Older")).toBeDefined();
  expect(button("Boxed")).toBeUndefined();
  expect(node.textContent).not.toContain("No bot here can reach this board's computer.");

  bots = [boxed];
  await act(async () => root.unmount());
  root = createRoot(node);
  await act(async () => root.render(h(MobileBoard)));
  expect(button("Boxed")).toBeUndefined();
  expect(node.textContent).toContain("No bot here can reach this board's computer.");
});
it("keeps signed read-only device grants read-only", async () => {
  fakes.paired = true;
  vi.mocked(rpc).mockResolvedValue({ ...board, selected: item });
  await act(async () => root.render(h(MobileBoard)));
  expect(node.textContent).toContain("Sign in to manage boards.");
  expect(node.textContent).not.toContain("Follow");
  expect(node.textContent).not.toContain("Send to bot");
});
it("never overlaps a slow summary request", async () => {
  vi.useFakeTimers();
  vi.mocked(rpc).mockImplementation(() => new Promise(() => undefined));
  await act(async () => root.render(h(MobileBoard)));
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(rpc).toHaveBeenCalledTimes(1);
});
it("configures boards in Settings and confirms archiving before mutation", async () => {
  await act(async () => root.render(h(BoardsSettings)));
  expect(node.textContent).toContain("Make default");
  await act(async () => button("Archive board").click());
  expect(vi.mocked(rpc).mock.calls.some(([procedure]) => procedure === "board/configure")).toBe(
    false,
  );
  expect(fakes.alert).toHaveBeenCalledWith(
    "Archive board?",
    "Board files will be kept.",
    expect.any(Array),
  );
  await act(async () => fakes.alert.mock.calls.at(-1)![2][1].onPress());
  expect(rpc).toHaveBeenCalledWith("board/configure", {
    workspaceId: "workspace",
    patch: { enabled: false },
  });
});
async function type(label: string, value: string) {
  const input = node.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("quick-adds in the chosen column and persists local filters without fetching again", async () => {
  await act(async () => root.render(h(MobileBoard)));
  await act(async () => button("Blocked").click());
  await type("New item", "Next work");
  await act(async () => button("Add").click());
  expect(rpc).toHaveBeenCalledWith("board/create", {
    workspaceId: "workspace",
    item: { title: "Next work", type: "task", priority: 2 },
  });
  expect(rpc).toHaveBeenCalledWith("board/update", {
    workspaceId: "workspace",
    id: item.id,
    patch: { status: "blocked" },
  });
  const count = vi.mocked(rpc).mock.calls.length;
  await type("Search", "missing");
  expect(fakes.save).toHaveBeenLastCalledWith(
    "ardurbot.board-filters.space",
    expect.stringContaining('"text":"missing"'),
  );
  expect(rpc).toHaveBeenCalledTimes(count);
  // This column is empty anyway, so the search is not the reason.
  expect(node.textContent).not.toContain("No results");
  await act(async () => button("Ready").click());
  expect(node.textContent).toContain("No results");
  await act(async () => button("Clear").click());
  expect(node.textContent).not.toContain("No results");
  expect(node.textContent).toContain("Ready work");
});
it("never saves one space's filters under another space while its storage read is pending", async () => {
  await act(async () => root.render(h(MobileBoard)));
  await type("Search", "private");
  let finish!: (value: null) => void;
  fakes.read.mockReturnValueOnce(
    new Promise<null>((resolve) => {
      finish = resolve;
    }),
  );
  fakes.space = "next";
  await act(async () => root.render(h(MobileBoard)));
  expect(fakes.save).not.toHaveBeenCalledWith("ardurbot.board-filters.next", expect.anything());
  await act(async () => finish(null));
  expect(node.querySelector<HTMLInputElement>('[aria-label="Search"]')!.value).toBe("");
  expect(button("Ready work")).toBeDefined();
});

it("checks the space again when polling a mounted board", async () => {
  vi.useFakeTimers();
  await act(async () => root.render(h(MobileBoard)));
  await type("Search", "private");
  fakes.space = "next";
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(fakes.read).toHaveBeenLastCalledWith("ardurbot.board-filters.next");
  expect(fakes.save).not.toHaveBeenCalledWith(
    "ardurbot.board-filters.next",
    expect.stringContaining("private"),
  );
  expect(button("Ready work")).toBeDefined();
});

it("hides a previous selection and drops its draft when a different item opens", async () => {
  fakes.params = { workspace: "workspace", item: item.id };
  let finish!: (view: unknown) => void;
  vi.mocked(rpc)
    .mockResolvedValueOnce({ ...board, selected: item })
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
  await act(async () => root.render(h(MobileBoard)));
  await type("Comment", "Only for the first item");
  fakes.params = { workspace: "workspace", item: "work-b" };
  await act(async () => root.render(h(MobileBoard)));
  expect(button("Follow")).toBeUndefined();
  await act(async () => finish({ ...board, selected: { ...item, id: "work-b", title: "Next" } }));
  expect(button("Follow")).toBeDefined();
  expect(node.querySelector<HTMLInputElement>('[aria-label="Comment"]')!.value).toBe("");
});

it("opens an item from the list at once while a slow board answers", async () => {
  const listed = { ...item, commentCount: 1 };
  const snapshot = { ...board.snapshot, items: [listed] };
  fakes.params = { workspace: "workspace" };
  let finish!: (view: unknown) => void;
  vi.mocked(rpc)
    .mockResolvedValueOnce({ ...board, snapshot })
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
  await act(async () => root.render(h(MobileBoard)));
  fakes.params = { workspace: "workspace", item: item.id };
  await act(async () => root.render(h(MobileBoard)));
  const dialog = () => node.querySelector('[role="dialog"]')?.textContent;
  expect(dialog()).toContain("Item description");
  expect(dialog()).toContain("Loading");
  const comments = [{ id: "c1", author: "Mia", text: "Lemon, please", createdAt: "" }];
  await act(async () => finish({ ...board, snapshot, selected: { ...listed, comments } }));
  expect(dialog()).toContain("Lemon, please");
  expect(dialog()).not.toContain("Loading");
});

it("does not offer the previous workspace's actions after a failed switch", async () => {
  fakes.params = { workspace: "workspace", item: item.id };
  vi.mocked(rpc)
    .mockResolvedValueOnce({ ...board, selected: item })
    .mockRejectedValue(new Error("offline"));
  await act(async () => root.render(h(MobileBoard)));
  expect(button("Follow")).toBeDefined();
  fakes.params = { workspace: "other", item: item.id };
  await act(async () => root.render(h(MobileBoard)));
  expect(node.textContent).toContain("Could not load Board");
  expect(button("Follow")).toBeUndefined();
  expect(button("Add")).toBeUndefined();
});

it("rolls back a failed status change and posts comments through the shared service", async () => {
  vi.mocked(rpc).mockImplementation(async (procedure) => {
    if (procedure === "board/update") throw new Error("unavailable");
    return procedure === "board/view" ? { ...board, selected: item } : item;
  });
  await act(async () => root.render(h(MobileBoard)));
  const blocked = [...node.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (button) => button.textContent === "Blocked",
  )!;
  await act(async () => blocked.click());
  expect(node.textContent).toContain("Could not update the board. Try again.");
  expect(node.textContent).not.toContain("Undo");
  expect(button("Ready work")).toBeDefined();
  await type("Comment", "Checked the work");
  await act(async () => button("Comment").click());
  expect(rpc).toHaveBeenCalledWith("board/comment", {
    workspaceId: "workspace",
    id: item.id,
    text: "Checked the work",
  });
});
it("offers native read-only file browsing through the existing IDE authorization", async () => {
  vi.mocked(rpc).mockImplementation(async (procedure) => {
    if (procedure === "ide/roots") return [{ id: "root", name: "Project" }];
    if (procedure === "ide/list") return { entries: [{ path: "README.md", kind: "file" }] };
    if (procedure === "ide/read") return { content: "Project notes", binary: false };
    throw new Error(`Unexpected procedure: ${procedure}`);
  });
  await act(async () => root.render(h(FilesScreen)));
  await act(async () => button("README.md").click());
  expect(rpc).toHaveBeenCalledWith("ide/read", { rootId: "root", path: "README.md" });
  expect(node.textContent).toContain("Project notes");
  expect(node.textContent).toContain("Open the IDE on desktop to edit.");
});
it("explains Files access on paired phones without attempting account-only IDE requests", async () => {
  fakes.paired = true;
  await act(async () => root.render(h(FilesScreen)));
  expect(node.textContent).toContain("Sign in to browse files.");
  expect(rpc).not.toHaveBeenCalled();
});
it("clears a created quick-add even if its subsequent status change fails", async () => {
  vi.mocked(rpc).mockImplementation(async (procedure) => {
    if (procedure === "board/update") throw new Error("unavailable");
    return procedure === "board/view" ? board : item;
  });
  await act(async () => root.render(h(MobileBoard)));
  await act(async () => button("Blocked").click());
  await type("New item", "Next work");
  await act(async () => button("Add").click());
  expect(node.querySelector<HTMLInputElement>('[aria-label="New item"]')!.value).toBe("");
  expect(button("Add").disabled).toBe(true);
  expect(node.textContent).toContain("Could not update the board. Try again.");
  expect(
    vi.mocked(rpc).mock.calls.filter(([procedure]) => procedure === "board/create"),
  ).toHaveLength(1);
});
it.each(["Close", "Android Back"])(
  "dismisses the selection immediately with %s while offline",
  async (action) => {
    fakes.params = { workspace: "workspace", item: item.id };
    vi.mocked(rpc)
      .mockResolvedValueOnce({ ...board, selected: item })
      .mockRejectedValue(new Error("offline"));
    await act(async () => root.render(h(MobileBoard)));
    expect(node.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => (action === "Close" ? button("Close").click() : fakes.requestClose!()));
    expect(node.querySelector('[role="dialog"]')).toBeNull();
    expect(fakes.setParams).toHaveBeenCalledWith(expect.objectContaining({ item: "" }));
  },
);
it.each(["Blocked", "Follow", "Comment", "Builder"])(
  "shows a failed %s action and recovery inside the native sheet",
  async (action) => {
    vi.mocked(rpc).mockImplementation(async (procedure) => {
      if (procedure === "board/view")
        return { ...board, selected: item, bots: [{ id: "builder", name: "Builder" }] };
      throw new Error("offline");
    });
    await act(async () => root.render(h(MobileBoard)));
    if (action === "Comment") await type("Comment", "Check this");
    const target = [...node.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
      (button) => button.textContent === action,
    )!;
    await act(async () => target.click());
    const sheet = node.querySelector('[role="dialog"]')!;
    expect(sheet.textContent).toContain("Could not update the board. Try again.");
    const dismiss = [...sheet.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Dismiss",
    );
    expect(dismiss).toBeDefined();
    const before = vi
      .mocked(rpc)
      .mock.calls.filter(([procedure]) => procedure === "board/view").length;
    await act(async () => dismiss!.click());
    expect(
      vi.mocked(rpc).mock.calls.filter(([procedure]) => procedure === "board/view"),
    ).toHaveLength(before + 1);
    expect(sheet.textContent).not.toContain("Could not update the board. Try again.");
  },
);
it("keeps a failed action's message when the board reads itself again", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(rpc).mockImplementation(async (procedure) => {
      if (procedure === "board/view") return { ...board, selected: item };
      throw new Error("offline");
    });
    await act(async () => root.render(h(MobileBoard)));
    await act(async () => button("Follow").click());
    const views = () =>
      vi.mocked(rpc).mock.calls.filter(([procedure]) => procedure === "board/view").length;
    const before = views();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(views()).toBeGreaterThan(before);
    expect(node.textContent).toContain("Could not update the board. Try again.");
  } finally {
    vi.useRealTimers();
  }
});
it("drops unavailable bot IDs when editing the mobile board allowlist", async () => {
  vi.mocked(rpc).mockImplementation(async (procedure) => {
    if (procedure === "me") return { isDeploymentOwner: true };
    if (procedure === "bots/list") return [{ id: "builder", name: "Builder" }];
    if (procedure === "board/upkeep") return { enabled: true };
    if (procedure === "board/workspaces")
      return {
        workspaces: [
          { ...board.workspaces[0], allowAllBots: false, allowedBotIds: ["archived", "deleted"] },
        ],
        problem: null,
      };
    return {};
  });
  await act(async () => root.render(h(BoardsSettings)));
  await act(async () => node.querySelector<HTMLInputElement>('[aria-label="Builder"]')!.click());
  expect(rpc).toHaveBeenCalledWith("board/configure", {
    workspaceId: "workspace",
    patch: { allowedBotIds: ["builder"] },
  });
});
it.each(["me", "paired-device"])(
  "retries ownership bootstrap after the initial %s check fails",
  async (failure) => {
    if (failure === "me") vi.mocked(rpc).mockRejectedValueOnce(new Error("offline"));
    else fakes.pairing.mockRejectedValueOnce(new Error("offline"));
    await act(async () => root.render(h(BoardsSettings)));
    expect(node.textContent).toContain("Could not load Board; retry.");
    await act(async () => button("Retry").click());
    expect(node.textContent).toContain("Make default");
    expect(node.textContent).not.toContain("Could not load Board; retry.");
  },
);
