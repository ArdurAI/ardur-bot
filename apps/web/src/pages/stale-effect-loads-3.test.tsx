// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changeInput, renderSettings } from "../test/settings-ui";
import BoardsSettings from "./board/BoardsSettings";
import { ComputerProfilesSettings } from "./ComputerProfilesSettings";
import ExtensionsPage from "./customize/ExtensionsPage";
import PluginsPage from "./customize/PluginsPage";
import SkillsPage from "./customize/SkillsPage";
import LearningInsights from "./LearningInsights";
import { MessagingSettingsOverlay } from "./MessagingSettingsOverlay";
import { MemoryPage } from "./memory/MemoryPage";

const rpc = vi.hoisted(() => ({
  board: { workspaces: vi.fn(), upkeep: async () => ({ enabled: true }), configure: vi.fn() },
  bots: { list: async () => [] },
  computer: {
    list: vi.fn(),
    connections: vi.fn(),
    engine: async () => ({ name: "docker" }),
    configure: vi.fn(),
  },
  host: { status: async () => ({ connected: false }) },
  me: async () => ({ sandboxProvider: "docker" }),
  models: { list: async () => [], credentials: async () => [] },
  runtimes: { availability: async () => null },
  learning: {
    settings: vi.fn(),
    configure: vi.fn(),
    list: async () => ({ proposals: [] }),
    insights: vi.fn(),
    dismissInsight: vi.fn(),
  },
  memory: { list: vi.fn() },
  messaging: {
    status: async () => ({ identities: [], providers: [] }),
    channels: { list: vi.fn(), respond: vi.fn() },
    connections: { list: async () => [] },
  },
  spaces: { list: async () => ({ current: { externalConversations: [] } }) },
  plugins: { list: vi.fn() },
  customizationSkills: { list: vi.fn(), catalog: async () => ({ skills: [], plugins: [] }) },
}));
vi.mock("../lib/rpc", () => ({ rpc, selectedSpaceId: () => "space" }));

afterEach(() => {
  vi.resetAllMocks();
});

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function button(container: HTMLElement, label: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function renderBoards() {
  return renderSettings(
    <StrictMode>
      <BoardsSettings
        name="Owner"
        avatarStyle="robot"
        onAvatarStyleChange={vi.fn()}
        memoryConfig={null}
        onMemoryConfigChange={vi.fn()}
        onClose={vi.fn()}
        onBusyChange={vi.fn()}
        navigate={vi.fn()}
      />
    </StrictMode>,
  );
}

it("saves the edited name on the selected board after a late workspace list", async () => {
  const first = deferred();
  const board = { id: "one", name: "First", enabled: true, initialized: true, allowAllBots: true };
  rpc.board.workspaces.mockReturnValueOnce(first.promise).mockResolvedValue({
    workspaces: [board, { ...board, id: "two", name: "Second" }],
  });
  rpc.learning.settings.mockResolvedValue({ canConfigure: false });
  const { container } = await renderBoards();
  await choose(container.querySelector<HTMLSelectElement>('[aria-label="Board"]')!, "two");
  await changeInput(container.querySelector<HTMLInputElement>('input[name="name"]')!, "Edited");
  await act(async () => first.resolve({ workspaces: [board] }));
  await act(async () => button(container, "Save").click());
  expect(rpc.board.configure).toHaveBeenCalledWith({
    workspaceId: "two",
    patch: { name: "Edited" },
  });
});

it("sends the current reviewer when enabling learning after a late settings read", async () => {
  const first = deferred();
  const reviewerPin = {
    runtimeKind: "pi",
    provider: "test",
    modelId: "current",
    credentialId: "key",
  };
  const settings = { canConfigure: true, enabled: false, reviewerPin };
  rpc.board.workspaces.mockResolvedValue({ workspaces: [] });
  rpc.learning.settings.mockReturnValueOnce(first.promise).mockResolvedValue(settings);
  rpc.learning.configure.mockResolvedValue({ ...settings, enabled: true });
  const { container } = await renderBoards();
  await act(async () =>
    first.resolve({ ...settings, reviewerPin: { ...reviewerPin, modelId: "previous" } }),
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Learning review"]')!.click(),
  );
  expect(rpc.learning.configure).toHaveBeenCalledWith(
    expect.objectContaining({ enabled: true, reviewerPin }),
  );
});

it.each(["mount replay", "fleet change"])(
  "keeps the chosen computer destination through confirmation after %s",
  async (trigger) => {
    const first = deferred();
    const status = { computerId: "computer", kind: "docker", state: "stopped", connectionId: null };
    const computer = { botId: "bot", name: "Builder", status };
    rpc.computer.list.mockReturnValueOnce(first.promise).mockResolvedValue([computer]);
    rpc.computer.connections.mockResolvedValue([
      { id: "old", name: "Old", settings: { engine: "docker" } },
      { id: "chosen", name: "Chosen", settings: { engine: "docker" } },
    ]);
    const page = <ComputerProfilesSettings />;
    const { container } = await renderSettings(
      trigger === "mount replay" ? <StrictMode>{page}</StrictMode> : page,
    );
    if (trigger === "fleet change") {
      await act(async () => {
        window.dispatchEvent(new Event("fleet:changed"));
      });
    }
    await choose(container.querySelector<HTMLSelectElement>("#connection-bot")!, "chosen");
    await choose(container.querySelector<HTMLSelectElement>("#profile-bot")!, "developer");
    await act(async () => button(container, "Apply").click());
    await act(async () =>
      first.resolve([{ ...computer, status: { ...status, connectionId: "old" } }]),
    );
    await act(async () => button(container, "Continue").click());
    expect(rpc.computer.configure).toHaveBeenCalledExactlyOnceWith({
      botId: "bot",
      connectionId: "chosen",
      imageProfile: "developer",
      confirmed: true,
    });
  },
);

it("approves the current channel invitation after a late messaging load", async () => {
  const first = deferred();
  const invite = {
    id: "current",
    provider: "slack",
    name: "Team",
    status: "invited",
    memberCount: 2,
  };
  rpc.messaging.channels.list.mockReturnValueOnce(first.promise).mockResolvedValue([invite]);
  const { container } = await renderSettings(
    <StrictMode>
      <MessagingSettingsOverlay onClose={vi.fn()} />
    </StrictMode>,
  );
  await act(async () => first.resolve([{ ...invite, id: "previous" }]));
  await act(async () => button(container, "Approve").click());
  expect(rpc.messaging.channels.respond).toHaveBeenCalledWith({
    membershipId: "current",
    accept: true,
  });
});

const insight = (id: string) => ({
  id,
  evidence: { kind: "routine", botName: id, count: 3, days: 5, prompt: id },
  action: { kind: "routine", botId: id, prompt: id },
});

it("hides actions for the previous bot while the next bot's insights are loading", async () => {
  const next = deferred();
  rpc.learning.insights
    .mockResolvedValueOnce({ insights: [insight("first")] })
    .mockReturnValueOnce(next.promise);
  const { container, root } = await renderSettings(<LearningInsights botId="first" />);
  expect(button(container, "Dismiss")).toBeDefined();
  await act(async () => root.render(<LearningInsights botId="second" />));
  expect(container.querySelector("article")).toBeNull();
  await act(async () => next.resolve({ insights: [insight("second")] }));
  expect(button(container, "Dismiss")).toBeDefined();
});

it("dismisses the current bot's insight when the previous bot's request finishes last", async () => {
  const first = deferred();
  rpc.learning.insights.mockReturnValueOnce(first.promise).mockResolvedValue({
    insights: [insight("second")],
  });
  const { container, root } = await renderSettings(<LearningInsights botId="first" />);
  await act(async () => root.render(<LearningInsights botId="second" />));
  await act(async () => first.resolve({ insights: [insight("first")] }));
  await act(async () => button(container, "Dismiss").click());
  expect(rpc.learning.dismissInsight).toHaveBeenCalledWith({ insightId: "second" });
});

it("does not load the previous bot again when its dismissal finishes after a switch", async () => {
  const dismissal = deferred();
  const refresh = deferred();
  rpc.learning.insights
    .mockResolvedValueOnce({ insights: [insight("first")] })
    .mockResolvedValueOnce({ insights: [insight("second")] })
    .mockImplementation(({ botId }) =>
      botId === "second" ? refresh.promise : Promise.resolve({ insights: [] }),
    );
  rpc.learning.dismissInsight.mockReturnValueOnce(dismissal.promise);
  const { container, root } = await renderSettings(<LearningInsights botId="first" />);
  await act(async () => button(container, "Dismiss").click());
  await act(async () => root.render(<LearningInsights botId="second" />));
  expect(button(container, "Dismiss")).toBeDefined();
  await act(async () => dismissal.resolve({ ok: true }));
  expect(button(container, "Dismiss")).toBeDefined();
  await act(async () => refresh.resolve({ insights: [insight("second")] }));
});

const extensions = vi.fn();
describe.each([
  { kind: "extensions", Page: ExtensionsPage, list: extensions },
  { kind: "plugins", Page: PluginsPage, list: rpc.plugins.list },
  { kind: "skills", Page: SkillsPage, list: rpc.customizationSkills.list },
])("$kind", ({ kind, Page, list }) => {
  it.each(["resolves empty", "rejects"])(
    "keeps installed items when an abandoned list %s",
    async (outcome) => {
      const first = deferred();
      const item = {
        id: "tool",
        name: "Current tool",
        description: "Tool",
        state: "installed",
        createdAt: "2026-01-01",
        categories: [],
        servers: [],
        source: "space",
        kind: "file",
        enabled: true,
      };
      if (kind === "extensions") {
        vi.stubGlobal("ardurbotDesktop", { customization: { list: extensions } });
      }
      const result = (rows: (typeof item)[]) =>
        kind === "plugins" ? { installs: rows, marketplaces: [] } : rows;
      list.mockReturnValueOnce(first.promise).mockResolvedValue(result([item]));
      const { container } = await renderSettings(
        <StrictMode>
          <Page />
        </StrictMode>,
      );
      expect(container.textContent).toContain(item.name);
      await act(async () => {
        if (outcome === "rejects") first.reject(new Error("old read"));
        else first.resolve(result([]));
      });
      expect(container.textContent).toContain(item.name);
      expect(container.querySelector('[role="alert"]')).toBeNull();
    },
  );
});

it("does not show a memory error when the abandoned list rejects after success", async () => {
  const first = deferred();
  rpc.memory.list
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ items: [], nextCursor: null });
  rpc.learning.settings.mockResolvedValue({ canConfigure: false });
  const { container } = await renderSettings(
    <StrictMode>
      <MemoryPage proposeImport={vi.fn()} proposeEdit={vi.fn()} />
    </StrictMode>,
  );
  expect(container.textContent).toContain("No topics saved.");
  await act(async () => first.reject(new Error("old read")));
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
