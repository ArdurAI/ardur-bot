// @vitest-environment jsdom
import type { IntegrationDescriptor, IntegrationGrant } from "@ardurbot/contracts";
import { act, StrictMode } from "react";
import { createPortal } from "react-dom";
import { afterAll, expect, it, vi } from "vitest";
import { changeInput, renderSettings } from "../test/settings-ui";

const rpc = vi.hoisted(() => ({
  board: { view: vi.fn(), snapshot: vi.fn() },
  bots: { list: vi.fn(async () => [{ id: "bot", name: "Helper" }]) },
  channelPairing: { installations: vi.fn() },
  integrations: { grants: vi.fn() },
  mcp: { servers: { list: vi.fn(async () => []) } },
  scratchpad: { list: vi.fn().mockResolvedValue([]) },
  voice: {
    catalog: vi.fn(),
    credentials: vi.fn(async () => []),
    status: vi.fn(async () => ({ ready: false })),
  },
  workspace: { tasks: vi.fn() },
}));
vi.mock("../lib/rpc", () => ({ rpc }));

import * as ui from "@ardurbot/ui-web";
import { IntegrationManage } from "../components/integrations/catalog/IntegrationManage";
import { ServerOwnerContext } from "../lib/server-owner";
import { ChannelPairingSettings } from "./ChannelPairingSettings";
import { ScratchpadSection } from "./ScratchpadSection";
import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";
import { WorkspaceTasks } from "./workspace/WorkspaceTasks";

// The item editor is a form, so keep it outside the scratchpad's own form.
const dialog = vi
  .spyOn(ui, "Dialog")
  .mockImplementation(({ open, children }) =>
    createPortal(open && typeof children !== "function" ? children : null, document.body),
  );
afterAll(() => dialog.mockRestore());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const boards = {
  bots: [],
  workspaces: ["first", "second"].map((id) => ({
    id,
    name: id,
    enabled: true,
    allowAllBots: true,
  })),
};

it("ignores a previous bot's available boards while the new bot loads", async () => {
  const first = deferred<typeof boards>();
  const second = deferred<typeof boards>();
  rpc.board.view.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { root, container } = await renderSettings(<ScratchpadSection botId="one" />);
  await act(async () => root.render(<ScratchpadSection botId="two" />));
  await act(async () => first.resolve(boards));
  expect(container.textContent).not.toContain("Add from board");
  await act(async () => second.resolve(boards));
  expect(container.textContent).toContain("Add from board");
});

it("asks for the boards only when the person owns the server", async () => {
  rpc.board.view.mockReset().mockResolvedValue(boards);
  const section = (owner: boolean) => (
    <ServerOwnerContext value={owner}>
      <ScratchpadSection botId="bot" />
    </ServerOwnerContext>
  );
  const { root, container } = await renderSettings(section(false));
  expect(rpc.board.view).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Add from board");
  await act(async () => root.render(section(true)));
  expect(container.textContent).toContain("Add from board");
});

it.each([
  ["Add from board", "add-item-board-select"],
  ["New work item", "new-item-board-select"],
])("ignores the previous board's items in %s", async (title, selectId) => {
  rpc.board.view.mockResolvedValue(boards);
  const first = deferred<void>();
  const second = deferred<void>();
  rpc.board.snapshot.mockImplementation(async ({ workspaceId }) => {
    await (workspaceId === "first" ? first.promise : second.promise);
    return {
      items: [{ id: workspaceId, title: `Task on ${workspaceId}`, status: "open" }],
      readyIds: [workspaceId],
      blockedIds: [],
    };
  });
  const { container } = await renderSettings(<ScratchpadSection botId="bot" />);
  const open = [...container.querySelectorAll("button")].find((b) => b.textContent === title)!;
  await act(async () => open.click());
  const select = document.querySelector<HTMLSelectElement>(`#${selectId}`)!;
  await act(async () => {
    select.value = "second";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => first.resolve());
  expect(document.body.textContent).not.toContain("Task on first");
  await act(async () => second.resolve());
  expect(document.body.textContent).toContain("Task on second");
});

it("keeps current search results and linked items after an earlier search settles late", async () => {
  const snapshot = deferred<void>();
  const links = deferred<unknown[]>();
  rpc.board.view.mockResolvedValue(boards);
  rpc.board.snapshot.mockReturnValueOnce(snapshot.promise).mockResolvedValueOnce({
    items: [{ id: "linked", title: "Linked task", status: "open" }],
    readyIds: ["linked"],
    blockedIds: [],
  });
  const { container } = await renderSettings(<ScratchpadSection botId="bot" />);
  rpc.scratchpad.list
    .mockReturnValueOnce(links.promise)
    .mockResolvedValueOnce([{ boardWorkspaceId: "first", boardItemId: "linked" }]);
  const open = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Add from board",
  )!;
  await act(async () => open.click());
  await changeInput(
    document.querySelector<HTMLInputElement>('input[placeholder="Search"]')!,
    "linked",
  );
  const linked = () => document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked");
  expect(linked()).toBe("true");
  await act(async () => links.resolve([]));
  expect(linked()).toBe("true");
  await act(async () => snapshot.reject(new Error("old search")));
  expect(document.body.textContent).toContain("Linked task");
});

it.each(["success", "failure"])(
  "ignores a hidden task poll's %s after reopening",
  async (outcome) => {
    const empty = { runs: [], delegations: [], routines: [] };
    const first = deferred<typeof empty>();
    const second = deferred<typeof empty>();
    rpc.workspace.tasks.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const tasks = (visible: boolean) => (
      <WorkspaceTasks botId="bot" visible={visible} onOpenRun={vi.fn()} />
    );
    const { container, root } = await renderSettings(tasks(true));
    await act(async () => root.render(tasks(false)));
    await act(async () => root.render(tasks(true)));
    await act(async () => {
      if (outcome === "success") first.resolve(empty);
      else first.reject(new Error("old poll"));
    });
    expect(container.textContent).toContain("Loading tasks");
    await act(async () => second.resolve(empty));
    expect(container.textContent).toContain("Nothing running or queued");
  },
);

it.each(["success", "failure"])("ignores a closed pairing form's %s on reopen", async (outcome) => {
  const row = { id: "chat", botId: "bot", workspaceId: "current", provider: "telegram" };
  const first = deferred<(typeof row)[]>();
  const second = deferred<(typeof row)[]>();
  rpc.channelPairing.installations
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const { container } = await renderSettings(<ChannelPairingSettings />);
  const toggle = container.querySelector("button")!;
  await act(async () => toggle.click());
  await act(async () => toggle.click());
  await act(async () => toggle.click());
  await act(async () => {
    if (outcome === "success") first.resolve([{ ...row, workspaceId: "previous" }]);
    else first.reject(new Error("old form"));
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[aria-label="Chat bot"]')).toBeNull();
  await act(async () => second.resolve([row]));
  expect(container.querySelector('[aria-label="Chat bot"]')?.textContent).toContain("current");
});

it.each(["success", "failure"])("keeps voice loading after a discarded %s", async (outcome) => {
  const provider = { id: "voice", name: "Current provider", transcribe: false };
  const first = deferred<(typeof provider)[]>();
  const second = deferred<(typeof provider)[]>();
  rpc.voice.catalog.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { container } = await renderSettings(
    <StrictMode>
      <VoiceSettingsOverlay embedded onClose={vi.fn()} />
    </StrictMode>,
  );
  await act(async () => {
    if (outcome === "success") first.resolve([{ ...provider, name: "Old provider" }]);
    else first.reject(new Error("Old provider"));
  });
  expect(container.textContent).not.toContain("Old provider");
  expect(container.textContent).toContain("Loading voice providers");
  await act(async () => second.resolve([provider]));
  expect(container.textContent).toContain("Current provider");
  expect(container.textContent).not.toContain("Loading voice providers");
});

it.each(["success", "failure"])(
  "keeps access unavailable after the previous connection's %s",
  async (outcome) => {
    const first = deferred<IntegrationGrant[]>();
    const second = deferred<IntegrationGrant[]>();
    rpc.integrations.grants.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const manage = (id: string) => (
      <IntegrationManage
        connection={{
          id,
          catalogId: "test",
          state: "connected",
          revision: 1,
          needsReview: false,
          spaceToolPolicies: {},
          manifest: null,
        }}
        descriptor={{ id: "test", name: "Test" } as IntegrationDescriptor}
        onBack={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    const { root, container } = await renderSettings(manage("one"));
    await act(async () => root.render(manage("two")));
    await act(async () => {
      if (outcome === "success") first.resolve([]);
      else first.reject(new Error("old connection"));
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("Loading your tools");
    expect(container.textContent).not.toContain("Save");
    await act(async () => second.resolve([]));
    expect(container.textContent).toContain("Helper");
    expect(container.textContent).toContain("Save");
  },
);
