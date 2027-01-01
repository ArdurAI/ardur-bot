// @vitest-environment jsdom
import { boardContract } from "@ardurbot/contracts/board";
import { act, cloneElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.mocked(rpc.board.snapshot).mockResolvedValue({
    items: [],
    readyIds: [],
    blockedIds: [],
    workspaces: [],
  } as any);
});

import { rpc } from "../lib/rpc";
import { ScratchpadSection } from "./ScratchpadSection";

vi.mock("@lingui/react/macro", () => {
  const translate = (parts: TemplateStringsArray) => parts.join("");
  return {
    Trans: ({ children }: { children: any }) => children,
    useLingui: () => ({ t: translate }),
    t: translate,
  };
});

vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, render, nativeButton: _native, ...props }: any) =>
    render ? cloneElement(render, props) : <button {...props} />,
  Input: (props: any) => <input {...props} />,
  Checkbox: ({ onCheckedChange, ...props }: any) => (
    <input type="checkbox" onChange={(e) => onCheckedChange?.(e.target.checked)} {...props} />
  ),
  NativeSelect: (props: any) => <select {...props} />,
  Textarea: (props: any) => <textarea {...props} />,
  Dialog: ({ open, children }: any) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: any) => <div role="dialog">{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
}));

vi.mock("../lib/rpc", () => ({
  rpc: {
    scratchpad: {
      list: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      linkBoardItems: vi.fn(),
    },
    board: {
      view: vi.fn(),
      snapshot: vi.fn(),
      create: vi.fn(),
    },
  },
}));

describe("ScratchpadSection", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.resetAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  const text = (node: Element) => node.textContent || "";

  it("keeps the buttons in place when an empty list arrives", async () => {
    let answer!: (items: never[]) => void;
    vi.mocked(rpc.scratchpad.list).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    vi.mocked(rpc.board.view).mockResolvedValue({ bots: [], workspaces: [] } as any);
    await act(async () => root.render(<ScratchpadSection botId="bot1" />));
    const line = container.querySelector("form")!.previousElementSibling!;
    expect(line.textContent).toBe("\u00a0");
    await act(async () => answer([]));
    expect(container.querySelector("form")!.previousElementSibling).toBe(line);
    expect(line.textContent).toBe("None yet");
  });

  it("lists only allowed boards, searches, and multi-select adds items", async () => {
    vi.mocked(rpc.scratchpad.list).mockResolvedValue([
      { id: "1", title: "Free text", status: "open", botId: "bot1", createdAt: "", updatedAt: "" },
      {
        id: "2",
        title: "Linked",
        status: "open",
        botId: "bot1",
        boardWorkspaceId: "ws1",
        boardItemId: "item1",
        createdAt: "",
        updatedAt: "",
      },
    ] as any);
    vi.mocked(rpc.board.view).mockResolvedValue({
      bots: [{ id: "bot1", name: "Bot" }],
      workspaces: [
        {
          id: "ws1",
          name: "Allowed Board",
          enabled: true,
          allowAllBots: false,
          allowedBotIds: ["bot1"],
        },
        {
          id: "ws2",
          name: "Denied Board",
          enabled: true,
          allowAllBots: false,
          allowedBotIds: ["other"],
        },
        {
          id: "ws3",
          name: "Disabled Board",
          enabled: false,
          allowAllBots: true,
          allowedBotIds: [],
        },
      ],
    } as any);

    vi.mocked(rpc.board.snapshot).mockResolvedValue({
      items: [],
      readyIds: [],
      blockedIds: [],
      workspaces: [],
    } as any);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ScratchpadSection botId="bot1" />
        </MemoryRouter>,
      );
      await new Promise((r) => setTimeout(r, 0));
    });

    const btns = Array.from(document.querySelectorAll("button"));
    const addFromBoardBtn = btns.find((b) => text(b) === "Add from board");
    if (!addFromBoardBtn) console.log(document.body.innerHTML);
    expect(addFromBoardBtn).toBeTruthy();

    vi.mocked(rpc.board.snapshot).mockResolvedValue({
      items: [
        { id: "item1", title: "Already linked", status: "open", type: "task" },
        { id: "item2", title: "To link", status: "open", type: "task" },
        { id: "item3", title: "Waits", status: "open", type: "task" },
        { id: "item4", title: "Pinned", status: "pinned", type: "task" },
      ],
      readyIds: ["item1", "item2"],
      blockedIds: [],
      workspaces: [],
    } as any);

    await act(async () => {
      addFromBoardBtn!.click();
    });

    // Check boards in the picker
    const select = document.querySelector("select");
    expect(select).toBeTruthy();
    const options = Array.from(select!.querySelectorAll("option"));
    expect(options.map((o) => text(o))).toEqual(["Allowed Board"]);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 250)); // wait for debounce
    });

    const labels = Array.from(document.querySelectorAll("label"));
    console.log(
      "LABELS:",
      labels.map((l) => text(l)),
    );
    expect(labels.some((l) => text(l).includes("Already linked"))).toBe(true);
    // The same words as on the board: an item that waits for another one is blocked there.
    expect(labels.map(text).filter((l) => l.includes("task"))).toEqual([
      "Already linkedtaskReady",
      "To linktaskReady",
      "WaitstaskBlocked",
      "PinnedtaskDeferred",
    ]);

    const checkboxes = Array.from(
      document.querySelectorAll("input[type=checkbox]"),
    ) as HTMLInputElement[];
    const item1Checkbox = checkboxes.find((c) =>
      c.closest("label")?.textContent?.includes("Already linked"),
    );
    expect(item1Checkbox?.disabled).toBe(true);

    const item2Checkbox = checkboxes.find((c) =>
      c.closest("label")?.textContent?.includes("To link"),
    );
    await act(async () => {
      item2Checkbox!.click();
    });

    vi.mocked(rpc.scratchpad.linkBoardItems).mockResolvedValue([] as any);

    const dialogBtns = Array.from(
      document.querySelector("[role=dialog]")!.querySelectorAll("button"),
    );
    const dialogAdd = dialogBtns.find((b) => text(b) === "Add");

    await act(async () => {
      dialogAdd!.click();
    });

    expect(rpc.scratchpad.linkBoardItems).toHaveBeenCalledWith({
      botId: "bot1",
      boardWorkspaceId: "ws1",
      boardItemIds: ["item2"],
    });
  });

  it("New work item creates on chosen board and links it", async () => {
    vi.mocked(rpc.scratchpad.list).mockResolvedValue([]);
    vi.mocked(rpc.board.view).mockResolvedValue({
      bots: [{ id: "bot1", name: "Bot" }],
      workspaces: [
        { id: "ws1", name: "Allowed Board", enabled: true, allowAllBots: true, allowedBotIds: [] },
      ],
    } as any);

    vi.mocked(rpc.board.snapshot).mockResolvedValue({
      items: [],
      readyIds: [],
      blockedIds: [],
      workspaces: [],
    } as any);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ScratchpadSection botId="bot1" />
        </MemoryRouter>,
      );
      await new Promise((r) => setTimeout(r, 0));
    });

    const draft = document.querySelector<HTMLInputElement>('input[placeholder="Add item"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        draft,
        "half typed",
      );
      draft.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(draft.value).toBe("half typed");

    const btns = Array.from(document.querySelectorAll("button"));
    const newWorkItemBtn = btns.find((b) => text(b) === "New work item");

    await act(async () => {
      newWorkItemBtn!.click();
    });

    const dialog = document.querySelector("[role=dialog]");
    expect(dialog).toBeTruthy();

    const titleInput = dialog!.querySelector("input[name=title]") as HTMLInputElement;
    await act(async () => {
      titleInput.value = "New ticket";
      titleInput.dispatchEvent(new Event("change", { bubbles: true }));
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    vi.mocked(rpc.board.create).mockResolvedValue({ id: "new-item1" } as any);
    vi.mocked(rpc.scratchpad.linkBoardItems).mockResolvedValue([] as any);

    const dialogBtns = Array.from(dialog!.querySelectorAll("button"));
    const submitBtn = dialogBtns.find((b) => text(b) === "New item" || text(b) === "Save");

    await act(async () => {
      submitBtn!.click();
    });

    // The mock takes anything, so the call is checked against what the server accepts.
    const [created] = vi.mocked(rpc.board.create).mock.calls[0]!;
    expect(boardContract.create["~orpc"].inputSchema!.safeParse(created).success).toBe(true);
    expect(created).toMatchObject({ workspaceId: "ws1", item: { title: "New ticket" } });
    // The text in the field behind the dialog is not added with it.
    expect(rpc.scratchpad.create).not.toHaveBeenCalled();
    expect(rpc.scratchpad.linkBoardItems).toHaveBeenCalledWith({
      botId: "bot1",
      boardWorkspaceId: "ws1",
      boardItemIds: ["new-item1"],
    });
  });

  it("says what failed when an item cannot be added to the list", async () => {
    vi.mocked(rpc.scratchpad.list).mockResolvedValue([]);
    vi.mocked(rpc.board.view).mockResolvedValue({
      bots: [],
      workspaces: [
        { id: "ws1", name: "Allowed Board", enabled: true, allowAllBots: true, allowedBotIds: [] },
      ],
    } as any);
    vi.mocked(rpc.board.snapshot).mockResolvedValue({
      items: [{ id: "item1", title: "Tea", type: "task", status: "open" }],
      readyIds: [],
      blockedIds: [],
    } as any);
    vi.mocked(rpc.board.create).mockResolvedValue({ id: "new-item1" } as any);
    vi.mocked(rpc.scratchpad.linkBoardItems).mockRejectedValue(new TypeError("Failed to fetch"));
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ScratchpadSection botId="bot1" />
        </MemoryRouter>,
      );
    });
    const press = (name: string, within: ParentNode = document) =>
      act(async () =>
        [...within.querySelectorAll("button")].find((b) => text(b) === name)!.click(),
      );
    const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(text);

    await press("New work item");
    document.querySelector<HTMLInputElement>("input[name=title]")!.value = "Cup";
    await press("New item");
    expect(rpc.board.create).toHaveBeenCalledOnce();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(alerts()).toEqual([expect.stringContaining("The item is on the board")]);

    await press("Add from board");
    const dialog = document.querySelector("[role=dialog]")!;
    await act(async () => dialog.querySelector<HTMLInputElement>("#board-item-item1")!.click());
    await press("Add", dialog);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Could not add");
    // Now the items are added, and only the answer is lost.
    vi.mocked(rpc.scratchpad.list).mockResolvedValue([
      { id: "s1", title: "Tea", status: "open", boardWorkspaceId: "ws1", boardItemId: "item1" },
    ] as any);
    await press("Add", dialog);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(alerts()).toEqual([]);
    expect(container.textContent).toContain("Tea");

    vi.mocked(rpc.board.snapshot).mockRejectedValue(new TypeError("Failed to fetch"));
    await press("Add from board");
    expect(alerts()).toEqual(["Could not load"]);
  });

  it("names each status in the board's words", async () => {
    const names = {
      open: "Ready",
      ready: "Ready",
      in_progress: "In progress",
      blocked: "Blocked",
      deferred: "Deferred",
      parked: "Parked",
      done: "Done",
      closed: "Done",
    };
    vi.mocked(rpc.scratchpad.list).mockResolvedValue(
      Object.keys(names).map((status) => ({ id: status, title: `Tea ${status}`, status })) as any,
    );
    vi.mocked(rpc.board.view).mockResolvedValue({ bots: [], workspaces: [] } as any);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ScratchpadSection botId="bot1" />
        </MemoryRouter>,
      );
      await new Promise((r) => setTimeout(r, 0));
    });
    const shown = [...container.querySelectorAll("span")].map(text);
    for (const [status, name] of Object.entries(names)) {
      expect(shown).toContain(name);
      expect(shown).not.toContain(status);
    }
  });

  it("shows an item that was added although the answer was lost, with a link to its board", async () => {
    vi.mocked(rpc.scratchpad.list).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.mocked(rpc.board.view).mockResolvedValue({
      bots: [],
      workspaces: [
        { id: "ws1", name: "Allowed Board", enabled: true, allowAllBots: true, allowedBotIds: [] },
      ],
    } as any);
    vi.mocked(rpc.board.snapshot).mockResolvedValue({
      items: [],
      readyIds: [],
      blockedIds: [],
    } as any);
    vi.mocked(rpc.board.create).mockResolvedValue({ id: "tea/1" } as any);
    vi.mocked(rpc.scratchpad.linkBoardItems).mockRejectedValue(new TypeError("Failed to fetch"));
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ScratchpadSection botId="bot1" />
        </MemoryRouter>,
      );
    });
    // A list that could not be read is not an empty list.
    expect(container.textContent).not.toContain("None yet");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not load");

    vi.mocked(rpc.scratchpad.list).mockResolvedValue([
      { id: "s1", title: "Cup", status: "open", boardWorkspaceId: "ws1", boardItemId: "tea/1" },
    ] as any);
    const press = (name: string) =>
      act(async () =>
        [...document.querySelectorAll("button")].find((b) => text(b) === name)!.click(),
      );
    await press("New work item");
    document.querySelector<HTMLInputElement>("input[name=title]")!.value = "Cup";
    await press("New item");
    expect(container.textContent).toContain("Cup");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[aria-label="Open in board"]')?.getAttribute("href")).toBe(
      "/app/board?workspace=ws1&item=tea%2F1",
    );
  });
});
