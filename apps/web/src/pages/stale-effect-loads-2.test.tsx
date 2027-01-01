// @vitest-environment jsdom
import type { Bot, McpServer } from "@ardurbot/contracts";
import { act, StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { changeInput, renderSettings } from "../test/settings-ui";

const rpc = vi.hoisted(() => ({
  approvalRules: { list: vi.fn() },
  autoReview: { get: vi.fn() },
  bots: { list: vi.fn() },
  mcp: {
    servers: { tools: vi.fn(), list: vi.fn(), permissions: vi.fn() },
    assignments: { all: vi.fn(), set: vi.fn() },
  },
  integrations: { resourceTools: vi.fn(), searchResources: vi.fn(), toolReview: vi.fn() },
  integrationSetup: { get: vi.fn() },
  capabilities: { settings: vi.fn(), configure: vi.fn(), network: vi.fn() },
  artifacts: { uploaded: vi.fn() },
}));
vi.mock("../lib/rpc", () => ({ rpc, selectedSpaceId: () => "space" }));

import { ApprovalRulesSettings } from "../components/ApprovalRulesSettings";
import { McpToolReview } from "../components/integrations/catalog/McpToolReview";
import { ResourcePicker } from "../components/integrations/catalog/ResourcePicker";
import { IntegrationSetup } from "../components/integrations/IntegrationSetup";
import CapabilitiesSettings from "./capabilities/CapabilitiesSettings";
import { McpServersOverlay } from "./McpServersOverlay";
import { UploadedFiles } from "./settings/UploadedFiles";

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function button(container: HTMLElement, label: string) {
  const match = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === label,
  );
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

it("keeps approval presets disabled until the current rules finish loading", async () => {
  const settings = { enabled: false, checkerAvailable: true };
  const current = deferred<typeof settings>();
  rpc.approvalRules.list.mockResolvedValue([]);
  rpc.bots.list.mockResolvedValue([]);
  rpc.autoReview.get
    .mockResolvedValueOnce({ ...settings, enabled: true })
    .mockReturnValueOnce(current.promise);
  const { container } = await renderSettings(
    <StrictMode>
      <ApprovalRulesSettings />
    </StrictMode>,
  );
  const preset = button(container, "Ask before purchases");
  expect.soft(preset.disabled).toBe(true);
  expect
    .soft(container.querySelector('[role="switch"]')?.getAttribute("aria-checked"))
    .toBe("false");
  await act(async () => current.resolve(settings));
  expect(preset.disabled).toBe(false);
  expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});

it.each(["assignments", "servers"])(
  "saves the edited permissions for the new server when old %s arrive last",
  async (pending) => {
    const servers = ["old", "current"].map(
      (id) => ({ id, spaceAllowedTools: [`get_${id}`] }) as McpServer,
    );
    const assignments = [
      { serverId: "old", botId: "bot", access: "none", allowedTools: [] },
      { serverId: "current", botId: "bot", access: "custom", allowedTools: ["get_current"] },
    ];
    rpc.mcp.servers.tools.mockImplementation(async ({ serverId }) => ({
      tools: [{ id: `get_${serverId}`, description: "Read item" }],
    }));
    rpc.integrations.toolReview.mockImplementation(async ({ connectionId }) => ({
      revision: 3,
      manifest: { tools: [{ id: `get_${connectionId}`, description: "Read item" }] },
      spaceAllowedTools: [`get_${connectionId}`],
    }));
    rpc.mcp.assignments.all.mockResolvedValue(assignments);
    rpc.mcp.servers.list.mockResolvedValue(servers);
    const old = deferred<void>();
    if (pending === "assignments") {
      rpc.mcp.assignments.all.mockReturnValueOnce(old.promise.then(() => assignments));
    } else {
      rpc.mcp.servers.list.mockReturnValueOnce(old.promise.then(() => servers));
    }
    const review = (server: McpServer) => (
      <McpToolReview
        server={server}
        bots={[{ id: "bot", name: "Helper" } as Bot]}
        assignments={{}}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    const { container, root } = await renderSettings(review(servers[0]!));
    await act(async () => root.render(review(servers[1]!)));
    const permission = container.querySelector<HTMLSelectElement>(
      '[aria-label="Permission for get_current"]',
    )!;
    await act(async () => {
      permission.value = "allow";
      permission.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => old.resolve());
    await act(async () => button(container, "Save").click());
    expect(rpc.mcp.servers.permissions).toHaveBeenCalledExactlyOnceWith({
      serverId: "current",
      revision: 3,
      toolIds: ["get_current"],
      overrides: [],
      spaceToolPolicies: { get_current: "allow" },
    });
  },
);

function picker(connectionId: string) {
  return <ResourcePicker connectionId={connectionId} kind="jira" onSelect={vi.fn()} />;
}

it("searches the current connection with its own resource tool even if the old one arrives last", async () => {
  const tool = { id: "search_current", fields: [], description: "Find projects" };
  const old = deferred<(typeof tool)[]>();
  rpc.integrations.resourceTools.mockReturnValueOnce(old.promise).mockResolvedValueOnce([tool]);
  rpc.integrations.searchResources.mockResolvedValue([]);
  const { container, root } = await renderSettings(picker("old"));
  await act(async () => root.render(picker("current")));
  await act(async () => old.resolve([{ ...tool, id: "search_old" }]));
  await act(async () => button(container, "Search").click());
  expect(rpc.integrations.searchResources).toHaveBeenCalledExactlyOnceWith({
    connectionId: "current",
    kind: "jira",
    toolId: "search_current",
    args: {},
  });
});

it("does not offer an old destination or reuse its query after changing connections", async () => {
  const tool = {
    id: "search",
    description: "Find projects",
    fields: [{ name: "query", required: false }],
  };
  const choice = { id: "OLD", label: "Old project", kind: "jira" };
  const old = deferred<(typeof choice)[]>();
  rpc.integrations.resourceTools.mockResolvedValue([tool]);
  rpc.integrations.searchResources.mockReturnValueOnce(old.promise);
  const { container, root } = await renderSettings(picker("old"));
  await changeInput(container.querySelector("input")!, "old query");
  await act(async () => button(container, "Search").click());
  await act(async () => root.render(picker("current")));
  await act(async () => old.resolve([choice]));
  expect.soft(container.textContent).not.toContain("Old project");
  expect(container.querySelector("input")?.value).toBe("");
  expect(button(container, "Search").disabled).toBe(false);
});

it("does not reopen integration setup with an obsolete configuration grant", async () => {
  const setup = { canConfigure: false, providers: [] };
  const old = deferred<typeof setup>();
  rpc.integrationSetup.get.mockReturnValueOnce(old.promise).mockResolvedValueOnce(setup);
  const { container } = await renderSettings(
    <StrictMode>
      <IntegrationSetup serverSetup managedOnly />
    </StrictMode>,
  );
  expect(rpc.integrationSetup.get).toHaveBeenCalledTimes(2);
  await act(async () => old.resolve({ ...setup, canConfigure: true }));
  expect(container.querySelector("fieldset")).toBeNull();
});

it("ignores a failed setup request after the current integration options load", async () => {
  rpc.integrationSetup.get.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({
    canConfigure: true,
    providers: [],
  });
  const { container } = await renderSettings(
    <StrictMode>
      <IntegrationSetup serverSetup managedOnly />
    </StrictMode>,
  );
  expect(container.querySelector("fieldset")).not.toBeNull();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("sends only the switched server when toggling access after an abandoned refresh", async () => {
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      close() {}
    },
  );
  const server = { id: "reports", name: "Reports", transport: "host-cli", oauthStatus: "none" };
  const restricted = { botId: "bot", serverId: "other", access: "none", allowedTools: [] };
  const old = deferred<(typeof restricted)[]>();
  rpc.bots.list.mockResolvedValue([{ id: "bot", name: "Helper" }]);
  rpc.mcp.servers.list.mockResolvedValue([server]);
  rpc.mcp.assignments.all
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce([restricted, { ...restricted, serverId: server.id }]);
  rpc.mcp.assignments.set.mockResolvedValue([restricted]);
  const { container } = await renderSettings(
    <StrictMode>
      <McpServersOverlay embedded onClose={vi.fn()} />
    </StrictMode>,
  );
  expect(button(container, "Helper").getAttribute("aria-pressed")).toBe("false");
  await act(async () => old.resolve([]));
  await act(async () => button(container, "Helper").click());
  expect(rpc.mcp.assignments.set).toHaveBeenCalledExactlyOnceWith({
    botId: "bot",
    serverId: "reports",
    enabled: true,
  });
});

it("does not call a changed computer unchanged when reading it back fails", async () => {
  const data = {
    settings: { toolAccessMode: "when-needed", connectorSearch: false, inlineVisualizations: true },
    canConfigure: true,
    computers: [{ id: "computer", name: "Computer", networkEgress: true, supported: true }],
    unsupportedRuntimes: [],
  };
  rpc.capabilities.settings.mockResolvedValueOnce(data);
  rpc.capabilities.network.mockResolvedValue({ ok: true });
  const { container } = await renderSettings(
    <CapabilitiesSettings
      name="Owner"
      avatarStyle="robot"
      onAvatarStyleChange={vi.fn()}
      memoryConfig={null}
      onMemoryConfigChange={vi.fn()}
      onClose={vi.fn()}
      onBusyChange={vi.fn()}
      navigate={vi.fn()}
    />,
  );
  const toggle = container.querySelector<HTMLButtonElement>(
    '[aria-label="Internet access for Computer"]',
  )!;
  await act(async () => toggle.click());
  rpc.capabilities.settings.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await act(async () => button(container, "Continue").click());
  expect(rpc.capabilities.network).toHaveBeenCalledOnce();
  expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  expect(container.textContent).not.toContain("Could not change the computer");
  expect(container.textContent).toContain("Could not load capabilities.");
  const changed = { ...data.computers[0], networkEgress: false };
  rpc.capabilities.settings.mockResolvedValueOnce({ ...data, computers: [changed] });
  await act(async () => button(container, "Retry").click());
  expect(container.textContent).not.toContain("Could not load capabilities.");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
});

it("keeps a saved capability when a pending computer poll returns the previous setting", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const data = {
    settings: { toolAccessMode: "when-needed", connectorSearch: false, inlineVisualizations: true },
    canConfigure: true,
    computers: [{ id: "computer", name: "Computer", pending: true, supported: true }],
    unsupportedRuntimes: [],
  };
  const poll = deferred<typeof data>();
  rpc.capabilities.settings.mockResolvedValueOnce(data).mockReturnValueOnce(poll.promise);
  rpc.capabilities.configure.mockResolvedValue({ ...data.settings, connectorSearch: true });
  const { container } = await renderSettings(
    <CapabilitiesSettings
      name="Owner"
      avatarStyle="robot"
      onAvatarStyleChange={vi.fn()}
      memoryConfig={null}
      onMemoryConfigChange={vi.fn()}
      onClose={vi.fn()}
      onBusyChange={vi.fn()}
      navigate={vi.fn()}
    />,
  );
  await act(async () => {
    vi.advanceTimersByTime(5000);
  });
  expect(rpc.capabilities.settings).toHaveBeenCalledTimes(2);
  const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Connector search"]')!;
  await act(async () => toggle.click());
  expect(rpc.capabilities.configure).toHaveBeenCalledExactlyOnceWith(
    { connectorSearch: true },
    { context: { spaceId: "space" } },
  );
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => poll.resolve(data));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

it("keeps uploaded files busy and deletion unavailable until the current page arrives", async () => {
  const file = { id: "file", name: "notes.txt", size: 42, createdAt: "2026-09-24T00:00:00Z" };
  const page = { items: [file], cursor: null };
  const current = deferred<typeof page>();
  rpc.artifacts.uploaded
    .mockResolvedValueOnce({
      items: [{ ...file, id: "old", name: "old.txt" }],
      cursor: "old-cursor",
    })
    .mockReturnValueOnce(current.promise);
  const { container } = await renderSettings(
    <StrictMode>
      <UploadedFiles />
    </StrictMode>,
  );
  expect.soft(container.querySelector("[aria-busy]")?.getAttribute("aria-busy")).toBe("true");
  expect.soft(container.querySelector("button")).toBeNull();
  await act(async () => current.resolve(page));
  expect(button(container, "Delete").disabled).toBe(false);
  expect(container.textContent).toContain("notes.txt");
});
