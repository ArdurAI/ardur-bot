// @vitest-environment jsdom
import type { BoardSnapshot, WorkItem } from "@ardurbot/contracts/board";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Board, BoardColumns } from "./Board";
import { DependencyGraph, graphPositions } from "./Graph";
import { ItemForm } from "./ItemForm";

const translate = (parts: TemplateStringsArray) => parts.join("");
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: translate, i18n: { locale: "en" } }),
}));
vi.mock("../../components/ai/primitives", () => ({ LoadingState: () => <span>Loading…</span> }));
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
  Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
  Switch: () => null,
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));
const calls = vi.hoisted(() => ({
  workspaces: vi.fn(),
  view: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  close: vi.fn(),
  follow: vi.fn(),
  snapshot: vi.fn(),
  show: vi.fn(),
  start: vi.fn(),
  export: vi.fn(),
}));
vi.mock("../../lib/rpc", () => ({
  rpc: { board: calls, goals: { boardResult: vi.fn(async () => null) } },
}));
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  vi.clearAllMocks();
  calls.workspaces.mockReset();
  calls.snapshot.mockReset();
  localStorage.clear();
  document.body.replaceChildren();
});
function item(id: string, status = "open"): WorkItem {
  return {
    id,
    title: id,
    description: "",
    acceptanceCriteria: "",
    type: "task",
    status,
    priority: 2,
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
    closedAt: status === "closed" ? new Date().toISOString() : null,
    commentCount: 0,
    comments: [],
    history: [],
    closeWhenDone: false,
  };
}
async function render(children: ReactNode, path = "/") {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () =>
    root.render(<MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>),
  );
  return node;
}
it("links a filing to the group or bot message, and to the thread when the run has none", async () => {
  const filing = (id: string, groupId: string | null, messageId: string | null) => ({
    ...item(id),
    filedBy: { botId: "builder", botName: "Builder", runId: id, groupId, messageId },
  });
  const node = await render(
    <BoardColumns
      snapshot={{
        items: [
          filing("board-a", "squad", "msg-1"),
          filing("board-b", null, "msg-2"),
          filing("board-c", null, null),
        ],
        readyIds: ["board-a", "board-b", "board-c"],
        blockedIds: [],
      }}
      onOpen={() => undefined}
    />,
  );
  expect(node.querySelector('a[href="/app/g/squad?m=msg-1"]')?.textContent).toContain("Builder");
  expect(node.querySelector('a[href="/app/builder?m=msg-2"]')).toBeTruthy();
  expect(node.querySelector('a[href="/app/builder"]')).toBeTruthy();
  expect(node.querySelector('a[href="/app/builder?run=board-c"]')).toBeNull();
});
it("preserves precise dates on unrelated edits and allows clearing or changing a date", async () => {
  const existing = {
    ...item("board-a"),
    dueAt: "2026-10-08T18:45:00Z",
    deferUntil: "2026-10-06T09:30:00Z",
  };
  const save = vi.fn(async () => undefined);
  const node = await render(<ItemForm item={existing} items={[]} bots={[]} save={save} />);
  node.querySelector<HTMLInputElement>('[name="title"]')!.value = "Updated title";
  await act(async () => {
    node
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(save).toHaveBeenLastCalledWith({ title: "Updated title" });
  node.querySelector<HTMLInputElement>('[name="dueAt"]')!.value = "";
  node.querySelector<HTMLInputElement>('[name="deferUntil"]')!.value = "2026-10-09";
  await act(async () => {
    node
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      dueAt: null,
      deferUntil: "2026-10-09T00:00:00.000Z",
    }),
  );
});
it("saves only what was changed in an item", async () => {
  const save = vi.fn(async () => undefined);
  const existing = {
    ...item("board-a"),
    description: "Say tea\n",
    labels: ["tea", "cup"],
    assignee: "bot:Tea",
    // Not among the items the form can offer.
    parent: "board-gone",
  };
  const node = await render(<ItemForm item={existing} items={[]} bots={[]} save={save} />);
  const submit = () =>
    act(async () => {
      node
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  await submit();
  expect(save).toHaveBeenLastCalledWith({});
  node.querySelector<HTMLInputElement>('[name="labels"]')!.value = "tea";
  node.querySelector<HTMLInputElement>('[name="assignee"]')!.value = "";
  node.querySelector<HTMLSelectElement>('[name="priority"]')!.value = "0";
  await submit();
  expect(save).toHaveBeenLastCalledWith({ labels: ["tea"], assignee: "", priority: 0 });
  // No answer, but it may have been saved: putting a label back must be sent too.
  save.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await submit();
  node.querySelector<HTMLInputElement>('[name="labels"]')!.value = "tea, cup";
  await submit();
  expect(save).toHaveBeenLastCalledWith({ labels: ["tea", "cup"], assignee: "", priority: 0 });
});
it("keeps an open form and its text while another program holds the board", async () => {
  calls.view.mockResolvedValue({ ...view(), selected: item("ready") });
  const node = await render(<Board />, "/?item=ready");
  const press = [...node.querySelectorAll("button")].find((b) => b.textContent === "Edit")!;
  await act(async () => press.click());
  const title = () => node.querySelector<HTMLInputElement>('[role="dialog"] [name="title"]');
  title()!.value = "Half typed";
  const again = () => act(async () => document.dispatchEvent(new Event("visibilitychange")));
  const empty = { ...view(), snapshot: { items: [], readyIds: [], blockedIds: [] }, bots: [] };
  calls.view.mockResolvedValueOnce({ ...empty, problem: { code: "busy", message: "Busy." } });
  await again();
  expect(node.textContent).toContain("Busy.");
  expect(title()?.value).toBe("Half typed");
  await again();
  expect(node.textContent).not.toContain("Busy.");
  expect(title()?.value).toBe("Half typed");
  calls.view.mockResolvedValueOnce({
    ...empty,
    problem: { code: "access_lost", message: "Gone." },
  });
  await again();
  expect(title()).toBeNull();
});
it("renders each column, hides old closures, and opens the selected item", async () => {
  const old = { ...item("old", "closed"), closedAt: "2000-01-01T00:00:00Z" };
  const snapshot: BoardSnapshot = {
    items: [
      item("ready"),
      item("working", "in_progress"),
      item("blocked"),
      item("deferred", "deferred"),
      item("done", "closed"),
      old,
    ],
    readyIds: ["ready"],
    blockedIds: ["blocked"],
  };
  const open = vi.fn();
  const node = await render(<BoardColumns snapshot={snapshot} onOpen={open} />);
  for (const [column, id] of [
    ["ready", "ready"],
    ["in_progress", "working"],
    ["blocked", "blocked"],
    ["deferred", "deferred"],
    ["done", "done"],
  ])
    expect(node.querySelector(`[data-board-column="${column}"] button`)?.textContent).toContain(id);
  expect(node.querySelectorAll("button")).toHaveLength(5);
  await act(async () => node.querySelector("button")!.click());
  expect(open).toHaveBeenCalledWith("ready");
});
it("keeps all five columns on an empty board", async () => {
  const node = await render(
    <BoardColumns
      snapshot={{ items: [], readyIds: [], blockedIds: [] }}
      onOpen={() => undefined}
    />,
  );
  expect(node.querySelectorAll("[data-board-column]")).toHaveLength(5);
  expect(
    [...node.querySelectorAll("h2")].map((heading) => heading.textContent?.replace(/ 0$/, "")),
  ).toEqual(["Ready", "In progress", "Blocked", "Deferred", "Done"]);
  expect(node.querySelectorAll("button")).toHaveLength(0);
});
const workspace = {
  id: "workspace",
  kind: "space",
  name: "Work",
  path: "/fixture/board",
  enabled: true,
  initialized: true,
  prefix: "work",
  isDefault: true,
  allowAllBots: true,
  allowedBotIds: [],
};
const view = (items: WorkItem[] = [item("ready")]) => ({
  workspaces: [workspace],
  workspaceId: workspace.id,
  snapshot: {
    items,
    allItems: items,
    readyIds: items.filter((item) => item.status === "open").map((item) => item.id),
    blockedIds: [],
  },
  selected: null,
  bots: [],
  followingIds: [],
  problem: null,
});
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    clear: () => values.clear(),
  });
  calls.view.mockReset().mockResolvedValue(view());
  calls.update.mockReset();
  calls.create.mockReset();
});
it("links an empty board to Settings without initialization controls", async () => {
  calls.view.mockResolvedValue({ ...view([]), workspaces: [], workspaceId: null });
  const openSettings = vi.fn();
  const node = await render(<Board openSettings={openSettings} />);
  expect(node.textContent).toContain("No board");
  await act(async () =>
    [...node.querySelectorAll("button")]
      .find((button) => button.textContent === "Set up a board")!
      .click(),
  );
  expect(openSettings).toHaveBeenCalledOnce();
  expect(calls.start).not.toHaveBeenCalled();
  expect(node.textContent).not.toContain("Start a board in this folder");
});
it("bounds slow summary polling independently of item count and skips hidden windows", async () => {
  vi.useFakeTimers();
  let resolve!: (value: ReturnType<typeof view>) => void;
  calls.view.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const node = await render(<Board />);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(calls.view).toHaveBeenCalledTimes(1);
  await act(async () =>
    resolve(view(Array.from({ length: 5000 }, (_, index) => item(`work-${index}`)))),
  );
  expect(node.querySelectorAll("[data-board-item]").length).toBeLessThanOrEqual(12);
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(calls.view).toHaveBeenCalledTimes(1);
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it("moves immediately on drop and rolls back on command rejection", async () => {
  let reject!: (reason: Error) => void;
  calls.update.mockImplementation(
    () =>
      new Promise((_resolve, no) => {
        reject = no;
      }),
  );
  const node = await render(<Board />);
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { getData: () => "ready" } });
  await act(async () =>
    node.querySelector('[data-board-column="in_progress"]')!.dispatchEvent(event),
  );
  expect(
    node.querySelector('[data-board-column="in_progress"] [data-board-item="ready"]'),
  ).not.toBeNull();
  expect(calls.update).toHaveBeenCalledWith({
    workspaceId: "workspace",
    id: "ready",
    patch: { status: "in_progress", deferUntil: null },
  });
  await act(async () => reject(new Error("command refused")));
  expect(
    node.querySelector('[data-board-column="ready"] [data-board-item="ready"]'),
  ).not.toBeNull();
  expect(node.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not update this item.",
  );
});
it("keeps an action's error through background refreshes and clears a load error", async () => {
  vi.useFakeTimers();
  calls.update.mockRejectedValue(new Error("command refused"));
  const node = await render(<Board />);
  const drop = () => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { getData: () => "ready" } });
    return act(async () =>
      node.querySelector('[data-board-column="in_progress"]')!.dispatchEvent(event),
    );
  };
  await drop();
  expect(node.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not update this item.",
  );
  const before = calls.view.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(31_000));
  expect(calls.view.mock.calls.length).toBeGreaterThan(before);
  expect(node.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not update this item.",
  );

  // A failed refresh shows its own error, and the next good refresh removes it.
  calls.view.mockRejectedValueOnce(new Error("offline"));
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("Could not load Board");
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(node.querySelector('[role="alert"]')).toBeNull();

  // An action that fails after a failed refresh still keeps its own error.
  calls.view.mockRejectedValueOnce(new Error("offline"));
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("Could not load Board");
  await drop();
  await act(async () => vi.advanceTimersByTimeAsync(31_000));
  expect(node.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not update this item.",
  );
  vi.useRealTimers();
});
it("drops an action's error when another item is opened", async () => {
  calls.update.mockRejectedValue(new Error("command refused"));
  calls.view.mockResolvedValue(view([item("ready"), item("other")]));
  // With the board already in the address, opening an item changes only the item.
  const node = await render(<Board />, "/app/board?workspace=workspace");
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { getData: () => "ready" } });
  await act(async () =>
    node.querySelector('[data-board-column="in_progress"]')!.dispatchEvent(event),
  );
  expect(node.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () =>
    node
      .querySelector<HTMLElement>('[data-board-item="other"] button, [data-board-item="other"]')!
      .click(),
  );
  expect(node.querySelector('[role="alert"]')).toBeNull();
});
it("shows comment times in local form and says when there are no epics", async () => {
  const commented = {
    ...item("ready"),
    comments: [{ id: "c1", author: "Owner", text: "note", createdAt: "2026-12-28T21:41:21Z" }],
    history: [{ id: "h1", author: "Owner", message: "created", createdAt: "not a date" }],
  } satisfies WorkItem;
  calls.view.mockResolvedValue({ ...view([commented]), selected: commented });
  const node = await render(<Board />);
  const time = node.querySelector('[role="dialog"] time');
  expect(time?.getAttribute("datetime")).toBe("2026-12-28T21:41:21Z");
  expect(time?.textContent).toBe(new Date("2026-12-28T21:41:21Z").toLocaleString());
  expect(node.querySelector('[role="dialog"]')?.textContent).toContain("created · not a date");

  const viewSelect = [...node.querySelectorAll("select")].find((select) =>
    [...select.options].some((option) => option.value === "epics"),
  )!;
  await act(async () => {
    viewSelect.value = "epics";
    viewSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(node.textContent).toContain("No epics yet.");
});
it("undoes a successful drop through the same authorized update", async () => {
  let current = item("ready");
  calls.view.mockImplementation(async () => view([current]));
  calls.update.mockImplementation(async ({ patch }) => {
    current = { ...current, ...patch };
    return current;
  });
  const node = await render(<Board />);
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { getData: () => "ready" } });
  await act(async () =>
    node.querySelector('[data-board-column="in_progress"]')!.dispatchEvent(event),
  );
  expect(
    node.querySelector('[data-board-column="in_progress"] [data-board-item="ready"]'),
  ).not.toBeNull();
  await act(async () =>
    [...node.querySelectorAll("button")].find((button) => button.textContent === "Undo")!.click(),
  );
  expect(calls.update).toHaveBeenLastCalledWith({
    workspaceId: "workspace",
    id: "ready",
    patch: { status: "open", deferUntil: null },
  });
  expect(
    node.querySelector('[data-board-column="ready"] [data-board-item="ready"]'),
  ).not.toBeNull();
});
it("marks the open item as done and offers to undo it", async () => {
  calls.view.mockImplementation(async ({ itemId }) => ({
    ...view(),
    selected: itemId ? item(itemId) : null,
  }));
  const node = await render(<Board />, "/app/board?workspace=workspace&item=ready");
  const button = (name: string) =>
    [...node.querySelectorAll("button")].find((candidate) => candidate.textContent === name);
  // The dialog's own button that leaves the item is called "Close" too.
  expect(button("Close")).toBeUndefined();
  await act(async () => button("Mark done")!.click());
  expect(calls.close).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "workspace",
    ids: ["ready"],
    reason: "Completed",
  });
  // The open item covers the page, so Undo has to be inside it.
  expect(button("Undo")!.closest('[role="dialog"]')).not.toBeNull();
  await act(async () => button("Undo")!.click());
  expect(calls.update).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "workspace",
    id: "ready",
    patch: { status: "open", deferUntil: null },
  });
  expect(button("Undo")).toBeUndefined();
});
it("keeps Undo bound to the original board after switching workspaces", async () => {
  calls.view.mockImplementation(async ({ workspaceId }) => ({
    ...view(),
    workspaceId: workspaceId ?? "workspace",
    workspaces: [workspace, { ...workspace, id: "folder", name: "Folder" }],
  }));
  calls.update.mockResolvedValue(item("ready", "in_progress"));
  const node = await render(<Board />);
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { getData: () => "ready" } });
  await act(async () =>
    node.querySelector('[data-board-column="in_progress"]')!.dispatchEvent(event),
  );
  const select = node.querySelector<HTMLSelectElement>('select[aria-label="Board"]')!;
  await act(async () => {
    select.value = "folder";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(select.value).toBe("folder");
  await act(async () =>
    [...node.querySelectorAll("button")].find((button) => button.textContent === "Undo")!.click(),
  );
  expect(calls.update).toHaveBeenLastCalledWith({
    workspaceId: "workspace",
    id: "ready",
    patch: { status: "open", deferUntil: null },
  });
});
it("removes the previous board's editing controls while the next workspace loads", async () => {
  const workspaces = [workspace, { ...workspace, id: "folder", name: "Folder" }];
  calls.view.mockResolvedValueOnce({ ...view(), workspaces });
  let resolve!: (result: ReturnType<typeof view>) => void;
  calls.view.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const node = await render(<Board />);
  const select = node.querySelector<HTMLSelectElement>('select[aria-label="Board"]')!;
  await act(async () => {
    select.value = "folder";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(node.querySelectorAll('[aria-label="New item"]')).toHaveLength(0);
  expect(
    [...node.querySelectorAll("button")].some((button) => button.textContent === "New item"),
  ).toBe(false);
  expect(node.textContent).toContain("Loading");
  expect(node.textContent).not.toContain("No board");
  await act(async () => resolve({ ...view(), workspaces, workspaceId: "folder" }));
  expect(node.querySelectorAll('[aria-label="New item"]')).toHaveLength(5);
});
it.each(["succeeds", "fails"])(
  "refreshes the selected board after an earlier board's pending mutation %s",
  async (outcome) => {
    const workspaces = [workspace, { ...workspace, id: "folder", name: "Folder" }];
    calls.view.mockImplementation(async ({ workspaceId }) => ({
      ...view([item(workspaceId === "folder" ? "folder-item" : "ready")]),
      workspaces,
      workspaceId: workspaceId ?? "workspace",
    }));
    let complete!: () => void;
    calls.update.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          complete = () =>
            outcome === "succeeds" ? resolve() : reject(new Error("command refused"));
        }),
    );
    const node = await render(<Board />);
    const drop = (id: string) => {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: { getData: () => id } });
      node.querySelector('[data-board-column="in_progress"]')!.dispatchEvent(event);
    };
    await act(async () => drop("ready"));
    await act(async () => {
      const select = node.querySelector<HTMLSelectElement>('select[aria-label="Board"]')!;
      select.value = "folder";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => complete());
    expect(node.querySelector('[data-board-item="folder-item"]')).not.toBeNull();
    expect(node.querySelector('[data-board-item="ready"]')).toBeNull();
    expect(calls.view).toHaveBeenLastCalledWith(
      { workspaceId: "folder", itemId: undefined },
      expect.anything(),
    );
    await act(async () => drop("folder-item"));
    expect(calls.update).toHaveBeenLastCalledWith({
      workspaceId: "folder",
      id: "folder-item",
      patch: { status: "in_progress", deferUntil: null },
    });
  },
);
it("does not restore an edited item after switching boards while the save is pending", async () => {
  const workspaces = [workspace, { ...workspace, id: "folder", name: "Folder" }];
  calls.view.mockResolvedValueOnce({ ...view(), workspaces, selected: item("ready") });
  let loadFolder!: (result: ReturnType<typeof view>) => void;
  calls.view.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        loadFolder = resolve;
      }),
  );
  let save!: (item: WorkItem) => void;
  calls.update.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        save = resolve;
      }),
  );
  const node = await render(<Board />, "/app/board?workspace=workspace&item=ready");
  await act(async () =>
    [...node.querySelectorAll("button")].find((button) => button.textContent === "Edit")!.click(),
  );
  await act(async () =>
    node
      .querySelector('[role="dialog"] form')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  await act(async () => {
    const select = node.querySelector<HTMLSelectElement>('select[aria-label="Board"]')!;
    select.value = "folder";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => save(item("ready")));
  expect(node.querySelector('[role="dialog"]')).toBeNull();
  await act(async () =>
    loadFolder({ ...view([item("folder-item")]), workspaces, workspaceId: "folder" }),
  );
  expect(node.querySelector('[data-board-item="folder-item"]')).not.toBeNull();
});
it("opens an item at once and keeps the board while a slow board answers", async () => {
  const listed = { ...item("ready"), description: "Two boxes", commentCount: 1 };
  calls.view.mockResolvedValueOnce(view([listed]));
  let resolve!: (result: unknown) => void;
  calls.view.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const node = await render(<Board />);
  await act(async () =>
    node
      .querySelector<HTMLElement>('[data-board-item="ready"] button, [data-board-item="ready"]')!
      .click(),
  );
  const dialog = () => node.querySelector('[role="dialog"]');
  expect(node.querySelector('[data-board-item="ready"]')).not.toBeNull();
  expect(dialog()?.textContent).toContain("Two boxes");
  expect(dialog()?.textContent).toContain("Loading");
  const comments = [{ id: "c1", author: "Mia", text: "Lemon, please", createdAt: "" }];
  await act(async () => resolve({ ...view([listed]), selected: { ...listed, comments } }));
  expect(dialog()?.textContent).toContain("Lemon, please");
  expect(node.textContent).not.toContain("Loading");
});
it("does not show an item of the board just left under the next board", async () => {
  const workspaces = [workspace, { ...workspace, id: "folder", name: "Folder" }];
  calls.view.mockResolvedValueOnce({ ...view([item("ready")]), workspaces });
  calls.view.mockImplementation(() => new Promise(() => {}));
  const node = await render(
    <>
      <Board />
      <Link to="/app/board?workspace=folder&item=ready">other</Link>
    </>,
  );
  await act(async () => node.querySelector<HTMLElement>("a")!.click());
  expect(node.querySelector('[role="dialog"]')).toBeNull();
  expect(node.textContent).toContain("Loading");
});
function Back() {
  const navigate = useNavigate();
  return (
    <button id="back" type="button" onClick={() => void navigate(-1)}>
      back
    </button>
  );
}
it("goes back without losing the board, and drops what was typed for the other item", async () => {
  const listed = [item("one"), item("two")];
  calls.view.mockImplementation(async ({ itemId }) => ({
    ...view(listed),
    selected: listed.find((row) => row.id === itemId) ?? null,
  }));
  const node = await render(
    <>
      <Board />
      <Back />
    </>,
  );
  const press = (selector: string) =>
    act(async () => node.querySelector<HTMLElement>(selector)!.click());
  await press('[data-board-item="one"]');
  await press('[data-board-item="two"]');
  const dialog = () => node.querySelector('[role="dialog"]');
  const edit = () =>
    [...dialog()!.querySelectorAll("button")].find((entry) => entry.textContent === "Edit");
  await act(async () => edit()!.click());
  expect(edit()).toBeUndefined();
  await press("#back");
  expect(dialog()?.textContent).toContain("one");
  expect(edit()).toBeDefined();
  calls.view.mockImplementation(() => new Promise(() => {}));
  await press("#back");
  expect(dialog()).toBeNull();
  expect(node.querySelector('[data-board-item="one"]')).not.toBeNull();
});
it("goes back to the default board without showing an item of the other board", async () => {
  const workspaces = [workspace, { ...workspace, id: "folder", name: "Folder" }];
  calls.view.mockImplementation(async ({ workspaceId }) => ({
    ...view([item("ready")]),
    workspaces,
    workspaceId: workspaceId ?? workspace.id,
  }));
  const node = await render(
    <>
      <Board />
      <Back />
      <Link to="/?workspace=folder">other</Link>
    </>,
    "/?item=ready",
  );
  await act(async () => node.querySelector<HTMLElement>("a")!.click());
  expect(node.querySelector('[data-board-item="ready"]')).not.toBeNull();
  calls.view.mockImplementation(() => new Promise(() => {}));
  await act(async () => node.querySelector<HTMLElement>("#back")!.click());
  expect(node.querySelector('[role="dialog"]')).toBeNull();
  expect(node.textContent).toContain("Loading");
});
it("does not blame the next item for an item that could not be loaded", async () => {
  const selectionProblem = { code: "item_not_found" as const, message: "Gone." };
  calls.view.mockResolvedValueOnce({ ...view([item("ready")]), selectionProblem });
  const node = await render(<Board />, "/?item=missing");
  expect(node.textContent).toContain("Could not load");
  calls.view.mockImplementation(() => new Promise(() => {}));
  await act(async () => node.querySelector<HTMLElement>('[data-board-item="ready"]')!.click());
  expect(node.querySelector('[role="dialog"]')?.textContent).toContain("ready");
  expect(node.textContent).not.toContain("Could not load");
});
it("opens the requested graph item without reloading the prior selection", async () => {
  calls.view.mockImplementation(async ({ itemId }) => ({
    ...view(),
    selected: itemId ? item(itemId) : null,
  }));
  const node = await render(<Board />);
  await act(async () => {
    const select = node.querySelector<HTMLSelectElement>('select[aria-label="View"]')!;
    select.value = "graph";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () =>
    node
      .querySelector<SVGGElement>('g[role="button"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
  expect(node.querySelector('[role="dialog"] h2')?.textContent).toBe("ready");
  expect(calls.view).toHaveBeenLastCalledWith(
    { workspaceId: "workspace", itemId: "ready" },
    expect.anything(),
  );
});
it("keeps cards visible and clears an unavailable item selection", async () => {
  calls.view.mockImplementation(async ({ itemId }) => ({
    ...view(),
    selectionProblem: itemId ? { code: "command_failed", message: "Item not found" } : null,
  }));
  const node = await render(<Board />, "/app/board?workspace=workspace&item=deleted");
  expect(node.querySelector('[data-board-item="ready"]')).not.toBeNull();
  const close = [...node.querySelectorAll<HTMLButtonElement>('[role="alert"] button')].find(
    (button) => button.textContent === "Close",
  );
  expect(close).toBeDefined();
  await act(async () => close!.click());
  expect(calls.view).toHaveBeenLastCalledWith(
    { workspaceId: "workspace", itemId: undefined },
    expect.anything(),
  );
  expect(node.querySelector('[role="alert"]')).toBeNull();
});
function input(node: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(node, value);
  node.dispatchEvent(new Event("input", { bubbles: true }));
}
it("quick-adds in the column and persists filters without another summary request", async () => {
  calls.create.mockResolvedValue(item("new"));
  const node = await render(<Board scope="owner:space" />);
  await act(async () =>
    input(node.querySelector<HTMLInputElement>('[data-board-column="blocked"] input')!, "New work"),
  );
  await act(async () =>
    node
      .querySelector('[data-board-column="blocked"] form')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(calls.create).toHaveBeenCalledWith({
    workspaceId: "workspace",
    item: { title: "New work", type: "task", priority: 2 },
  });
  expect(calls.update).toHaveBeenCalledWith({
    workspaceId: "workspace",
    id: "new",
    patch: { status: "blocked" },
  });
  const before = calls.view.mock.calls.length;
  await act(async () =>
    input(node.querySelector<HTMLInputElement>('[aria-label="Search"]')!, "missing"),
  );
  expect(node.querySelectorAll("[data-board-item]")).toHaveLength(0);
  expect(JSON.parse(localStorage.getItem("ardurbot:board-filters:owner:space")!)).toMatchObject({
    search: "missing",
  });
  expect(calls.view).toHaveBeenCalledTimes(before);
});
it("does not blame the filters for a board without items", async () => {
  localStorage.setItem("ardurbot:board-filters:owner:space", JSON.stringify({ search: "tea" }));
  calls.view.mockResolvedValue(view([]));
  const node = await render(<Board scope="owner:space" />);
  expect(node.querySelectorAll("[data-board-column]")).toHaveLength(5);
  expect(node.textContent).not.toContain("No results");
});
it("blames the filters only for what this view would show", async () => {
  const old = { ...item("old", "closed"), closedAt: "2000-01-01T00:00:00Z" };
  localStorage.setItem("ardurbot:board-filters:owner:space", JSON.stringify({ search: "old" }));
  calls.view.mockResolvedValue(view([item("ready"), old]));
  const node = await render(<Board scope="owner:space" />);
  // The columns leave out old closures; the dependency view draws them.
  expect(node.textContent).toContain("No results");
  const select = node.querySelector<HTMLSelectElement>('select[aria-label="View"]')!;
  await act(async () => {
    select.value = "graph";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(node.textContent).not.toContain("No results");
  calls.view.mockResolvedValue(view([old]));
  const onlyOld = await render(<Board scope="owner:space" />);
  expect(onlyOld.querySelectorAll("[data-board-column]")).toHaveLength(5);
  expect(onlyOld.textContent).not.toContain("No results");
});
it("says when remembered filters leave nothing to see, and clears them", async () => {
  localStorage.setItem(
    "ardurbot:board-filters:owner:space",
    JSON.stringify({ search: "missing", filter: { label: "tea" } }),
  );
  const node = await render(<Board scope="owner:space" />);
  const clear = [...node.querySelectorAll("button")].find((row) => row.textContent === "Clear")!;
  expect(node.textContent).toContain("No results");
  expect(node.querySelectorAll("[data-board-item]")).toHaveLength(0);
  await act(async () => clear.click());
  expect(node.textContent).not.toContain("No results");
  expect(node.querySelectorAll("[data-board-item]").length).toBeGreaterThan(0);
  expect(JSON.parse(localStorage.getItem("ardurbot:board-filters:owner:space")!)).toEqual({
    filter: {},
    search: "",
    botId: "",
  });
});
it.each([
  ["edit", "resolves"],
  ["create", "resolves"],
  ["edit", "fails"],
  ["create", "fails"],
] as const)("keeps a saved %s when the in-flight view %s", async (kind, stale) => {
  vi.useFakeTimers();
  const ready = item("ready");
  const saved = { ...item(kind === "edit" ? "ready" : "saved"), title: "Saved title" };
  let settle!: () => void;
  const initial = { ...view([ready]), selected: kind === "edit" ? ready : null };
  const fresh = {
    ...view([kind === "edit" ? saved : ready, ...(kind === "create" ? [saved] : [])]),
    selected: kind === "edit" ? saved : null,
  };
  if (kind === "create") {
    fresh.snapshot = {
      ...fresh.snapshot,
      items: [ready, saved],
      allItems: [ready, saved],
      readyIds: [ready.id, saved.id],
    };
  }
  calls.view.mockReset();
  calls.view
    .mockResolvedValueOnce(initial)
    .mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          settle = () =>
            stale === "resolves"
              ? resolve({ ...view([ready]), selected: kind === "edit" ? ready : null })
              : reject(new Error("stale view"));
        }),
    )
    .mockResolvedValue(fresh);
  try {
    const node = await render(
      <Board />,
      kind === "edit"
        ? "/app/board?workspace=workspace&item=ready"
        : "/app/board?workspace=workspace",
    );
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(calls.view).toHaveBeenCalledTimes(2);
    if (kind === "edit") {
      calls.update.mockResolvedValue(saved);
      await act(async () =>
        [...node.querySelectorAll("button")]
          .find((button) => button.textContent === "Edit")!
          .click(),
      );
    } else {
      calls.create.mockResolvedValue(saved);
      await act(async () =>
        [...node.querySelectorAll("button")]
          .find((button) => button.textContent === "New item")!
          .click(),
      );
    }
    input(node.querySelector<HTMLInputElement>('[role="dialog"] [name="title"]')!, "Saved title");
    await act(async () =>
      node
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    await act(async () => settle());
    await act(async () => undefined);
    if (kind === "edit") {
      expect(calls.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "ready",
          patch: expect.objectContaining({ title: "Saved title" }),
        }),
      );
    } else {
      expect(calls.create).toHaveBeenCalledWith(
        expect.objectContaining({
          item: expect.objectContaining({ title: "Saved title" }),
        }),
      );
    }
    expect(node.querySelector(`[data-board-item="${saved.id}"] span`)?.textContent).toBe(
      "Saved title",
    );
    if (kind === "edit")
      expect(node.querySelector('[role="dialog"] h2')?.textContent).toBe("Saved title");
    expect(node.textContent).not.toContain("Could not load Board");
  } finally {
    vi.useRealTimers();
  }
});
it("shows the selected item from the summary and toggles the per-user follow", async () => {
  calls.view.mockResolvedValue({ ...view(), selected: item("ready") });
  calls.follow.mockResolvedValue({ following: true });
  const node = await render(<Board />);
  await act(async () =>
    [...node.querySelectorAll("button")].find((button) => button.textContent === "Follow")!.click(),
  );
  expect(calls.follow).toHaveBeenCalledWith({
    workspaceId: "workspace",
    id: "ready",
    following: true,
  });
  expect(calls.show).not.toHaveBeenCalled();
  const status = node.querySelector<HTMLSelectElement>('[aria-label="Status"]')!;
  await act(async () => {
    status.value = "blocked";
    status.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(calls.update).toHaveBeenCalledWith({
    workspaceId: "workspace",
    id: "ready",
    patch: { status: "blocked", deferUntil: null },
  });
});
it("names linked items, and leaves out a heading with nothing under it", async () => {
  const other = { ...item("other"), title: "Boil water" };
  const selected: WorkItem = {
    ...item("ready"),
    dependencies: [
      { id: "other", type: "blocks", direction: "outgoing" },
      { id: "gone", type: "related", direction: "outgoing" },
      { id: "party", type: "parent-child", direction: "outgoing" },
      { id: "cup", type: "parent-child", direction: "incoming" },
    ],
  };
  calls.view.mockResolvedValue({
    ...view(),
    snapshot: { items: [selected, other], readyIds: ["ready", "other"], blockedIds: [] },
    selected,
  });
  const text = (await render(<Board />)).querySelector('[role="dialog"]')!.textContent;
  expect(text).toContain("Part ofpartyContainscupBlocked byBoil waterLinked itemsgone · related");
  expect(text).not.toContain("Blocks");
});
it("shows who an item is for, its days and its labels only when they are set", async () => {
  const selected: WorkItem = {
    ...item("ready"),
    assignee: "Mia",
    dueAt: "2027-01-02T00:00:00Z",
    deferUntil: null,
    labels: ["party", "tea"],
  };
  calls.view.mockResolvedValue({ ...view([selected]), selected });
  const list = (await render(<Board />)).querySelector('[role="dialog"] dl');
  expect(list?.textContent).toBe("AssigneeMiaDueJan 2, 2027Labelsparty, tea");
});
it("lays prerequisites before dependents and makes graph nodes keyboard accessible", async () => {
  const graph = { items: [item("a"), item("b")], edges: [{ from: "b", to: "a", type: "blocks" }] };
  const positions = graphPositions(graph);
  expect(positions.get("a")!.x).toBeLessThan(positions.get("b")!.x);
  const open = vi.fn();
  const node = await render(<DependencyGraph graph={graph} onOpen={open} />);
  await act(async () =>
    node
      .querySelector("g[role=button]")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  expect(open).toHaveBeenCalledWith("a");
  expect(node.querySelectorAll("svg")).toHaveLength(1);
});

it("reaches virtualized items with the keyboard", async () => {
  const items = Array.from({ length: 1000 }, (_, index) => item(`task-${index}`));
  const node = await render(
    <BoardColumns
      snapshot={{ items, readyIds: items.map((row) => row.id), blockedIds: [] }}
      onOpen={vi.fn()}
    />,
  );
  const first = node.querySelector<HTMLButtonElement>('[data-board-item="task-0"]')!;
  first.focus();
  await act(async () =>
    first.dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
    ),
  );
  expect(document.activeElement?.getAttribute("data-board-item")).toBe("task-999");
  expect(node.querySelectorAll("[data-board-item]").length).toBeLessThanOrEqual(12);
});
const boardErrors = {
  alert: (n: HTMLElement) =>
    [...n.querySelectorAll('[role="alert"]')].map((a) => a.textContent).join(" | "),
  tick: (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms)),
  drop: (n: HTMLElement, id = "ready") => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { getData: () => id } });
    return act(async () =>
      n.querySelector('[data-board-column="in_progress"]')!.dispatchEvent(event),
    );
  },
  click: (n: HTMLElement, text: string) =>
    act(async () =>
      [...n.querySelectorAll("button")].find((b) => b.textContent!.trim() === text)!.click(),
    ),
};
const MSG = "Could not update this item.";
it("clears an older action error after a successful New item save", async () => {
  vi.useFakeTimers();
  try {
    calls.update.mockRejectedValue(new Error("refused"));
    calls.create.mockResolvedValue(item("new"));
    const n = await render(<Board />);
    await boardErrors.drop(n);
    await boardErrors.click(n, "New item");
    const f = n.querySelector<HTMLFormElement>('[role="dialog"] form')!;
    f.querySelector<HTMLInputElement>('[name="title"]')!.value = "New";
    await act(async () =>
      f.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(calls.create).toHaveBeenCalledOnce();
    await boardErrors.tick(61_000);
    expect(boardErrors.alert(n)).toBe("");
  } finally {
    vi.useRealTimers();
  }
});
it("clears an older action error after a successful Edit save of the same item", async () => {
  vi.useFakeTimers();
  try {
    calls.view.mockImplementation(async ({ itemId }) => ({
      ...view(),
      selected: itemId ? item(itemId) : null,
    }));
    calls.update.mockRejectedValueOnce(new Error("refused")).mockResolvedValue(item("ready"));
    const n = await render(<Board />, "/app/board?workspace=workspace&item=ready");
    await boardErrors.drop(n);
    expect(boardErrors.alert(n)).toContain(MSG);
    await boardErrors.click(n, "Edit");
    await act(async () =>
      n
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(calls.update).toHaveBeenCalledTimes(2);
    await boardErrors.tick(61_000);
    expect(boardErrors.alert(n)).toBe("");
  } finally {
    vi.useRealTimers();
  }
});
it("does not show a late failure from the board just left", async () => {
  vi.useFakeTimers();
  try {
    const workspaces = [workspace, { ...workspace, id: "folder", name: "Folder" }];
    calls.view.mockImplementation(async ({ workspaceId }) => ({
      ...view([item(workspaceId === "folder" ? "folder-item" : "ready")]),
      workspaces,
      workspaceId: workspaceId ?? "workspace",
    }));
    let fail!: () => void;
    calls.update.mockImplementationOnce(
      () =>
        new Promise((_r, reject) => {
          fail = () => reject(new Error("refused"));
        }),
    );
    const n = await render(<Board />);
    await boardErrors.drop(n);
    await act(async () => {
      const s = n.querySelector<HTMLSelectElement>('select[aria-label="Board"]')!;
      s.value = "folder";
      s.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => fail());
    await boardErrors.tick(61_000);
    expect(n.querySelector('[data-board-item="folder-item"]')).not.toBeNull();
    expect(boardErrors.alert(n)).toBe("");
  } finally {
    vi.useRealTimers();
  }
});
it("offers Send only for bots that can reach the board, and says when none can", async () => {
  const bots = [
    { id: "host", name: "Host", canReachBoard: true },
    { id: "boxed", name: "Boxed", canReachBoard: false },
    { id: "older", name: "Older" },
  ];
  calls.view.mockResolvedValue({ ...view(), selected: item("ready"), bots });
  const node = await render(<Board />);
  const panel = node.querySelector('[role="dialog"]')!;
  const sendList = [...panel.querySelectorAll("select")].find((select) =>
    [...select.options].some((option) => option.value === "host"),
  )!;
  // A home that does not send the field is treated as before.
  expect([...sendList.options].map((option) => option.value)).toEqual(["host", "older"]);
  expect(panel.textContent).toContain("Send to Host");
  // The Bot filter still lists every bot.
  const filter = [...node.querySelectorAll("select")].find(
    (select) => !panel.contains(select) && [...select.options].some((o) => o.value === "boxed"),
  );
  expect(filter).toBeDefined();

  calls.view.mockResolvedValue({ ...view(), selected: item("ready"), bots: [bots[1]] });
  const none = await render(<Board />);
  const nonePanel = none.querySelector('[role="dialog"]')!;
  expect(nonePanel.textContent).not.toContain("Send to");
  expect(nonePanel.textContent).toContain("No bot here can reach this board's computer.");
});
it("tells the five new-item fields apart by their column", async () => {
  const node = await render(<Board />);
  const fields = [...node.querySelectorAll<HTMLInputElement>('input[placeholder="New item"]')];
  expect(fields).toHaveLength(5);
  const columns = fields.map(
    (field) => node.querySelector(`[id="${field.getAttribute("aria-describedby")}"]`)?.textContent,
  );
  expect(columns).toEqual(["Ready", "In progress", "Blocked", "Deferred", "Done"]);
});
it("offers a download when the home sends the export's text, and only the path when it does not", async () => {
  const file = "/data/board-exports/space/22222222-2222-4222-8222-222222222222.jsonl";
  const pressExport = (node: HTMLElement) =>
    act(async () =>
      [...node.querySelectorAll("button")]
        .find((button) => button.textContent === "Export")!
        .click(),
    );
  calls.export.mockResolvedValueOnce({ path: file, content: '{"id":"a"}\n' });
  const node = await render(<Board />);
  await pressExport(node);
  const output = node.querySelector("output")!;
  expect(output.textContent).toContain(file);
  // The test's translate stand-in keeps only the fixed words of a sentence.
  expect(output.querySelector("button")?.textContent).toContain("Download");
  const link = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: () => "blob:board",
      revokeObjectURL: () => undefined,
    }),
  );
  await act(async () => output.querySelector("button")!.click());
  // The file on the computer has a random name; the saved one is named after the board.
  expect((link.mock.contexts[0] as HTMLAnchorElement).download).toBe("Work.jsonl");
  link.mockRestore();
  vi.unstubAllGlobals();

  calls.export.mockResolvedValueOnce({ path: file });
  await pressExport(node);
  expect(node.querySelector("output")!.textContent).toContain(file);
  expect(node.querySelector("output button")).toBeNull();
});
it("names a late export after its own board", async () => {
  const workspaces = [workspace, { ...workspace, id: "folder", name: "Folder" }];
  calls.view.mockImplementation(async (input: { workspaceId?: string }) => ({
    ...view(),
    workspaces,
    workspaceId: input.workspaceId ?? workspace.id,
  }));
  let finish = (_: { path: string; content: string }) => {};
  calls.export.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const node = await render(<Board />);
  const press = (name: string) =>
    act(async () =>
      [...node.querySelectorAll("button")]
        .find((button) => button.textContent?.startsWith(name))!
        .click(),
    );
  await press("Export");
  const boards = node.querySelector<HTMLSelectElement>('select[aria-label="Board"]')!;
  await act(async () => {
    boards.value = "folder";
    boards.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(boards.value).toBe("folder");
  await act(async () => finish({ path: "/data/export.jsonl", content: "{}" }));
  const link = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: () => "blob:board",
      revokeObjectURL: () => undefined,
    }),
  );
  await press("Download");
  expect((link.mock.contexts[0] as HTMLAnchorElement).download).toBe("Work.jsonl");
  link.mockRestore();
  vi.unstubAllGlobals();
});
