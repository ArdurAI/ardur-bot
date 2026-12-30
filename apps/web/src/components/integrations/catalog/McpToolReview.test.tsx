// @vitest-environment jsdom
import type { Bot, BotMcpServer, McpServer, SpaceToolPolicies } from "@ardurbot/contracts";
import { ORPCError } from "@orpc/client";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { McpToolReview } from "./McpToolReview";

const api = vi.hoisted(() => ({
  tools: vi.fn(),
  list: vi.fn(),
  all: vi.fn(),
  permissions: vi.fn(),
  toolReview: vi.fn(),
}));
vi.mock("../../../lib/rpc", () => ({
  rpc: { mcp: { servers: api, assignments: { all: api.all } }, integrations: api },
}));
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, i) => text + part + (values[i] ?? ""), ""),
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, i) => text + part + (values[i] ?? ""), ""),
  }),
}));
vi.mock("@ardurbot/ui-web", () => {
  const box = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: box,
    DialogContent: box,
    DialogTitle: box,
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
    NativeSelectOption: (props: ComponentProps<"option">) => <option {...props} />,
    Checkbox: ({
      checked,
      onCheckedChange,
      ...props
    }: Omit<ComponentProps<"input">, "onChange"> & { onCheckedChange(value: boolean): void }) => (
      <input
        {...props}
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
    ),
  };
});
/** The server answers with the captured tools and the revision they belong to. */
function reviewed(revision: number, allowed: () => string[]) {
  api.toolReview.mockImplementation(async () => ({
    revision,
    manifest: await api.tools(),
    spaceAllowedTools: allowed(),
    canApproveSpace: true,
    spaceNeedsReview: false,
  }));
}
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("loads an existing MCP grant, saves Ask and Block without changing other servers, and reopens it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let policies: SpaceToolPolicies = { get_item: "allow" };
  let allowedTools = ["get_item", "update_item"];
  const server = {
    id: "server",
    spaceToolPolicies: policies,
    spaceAllowedTools: allowedTools,
  } as McpServer;
  const assignment = () =>
    ({
      botId: "bot",
      serverId: server.id,
      access: "custom",
      allowedTools,
      allowAllTools: false,
      needsReview: false,
    }) as BotMcpServer;
  api.tools.mockResolvedValue({
    tools: [
      { id: "get_item", description: "Read an item", inputSchemaDigest: "a".repeat(64) },
      { id: "update_item", description: "Update an item", inputSchemaDigest: "b".repeat(64) },
    ],
  });
  api.all.mockImplementation(async () => [
    assignment(),
    { ...assignment(), serverId: "other-server" },
  ]);
  api.list.mockImplementation(async () => [
    { ...server, spaceToolPolicies: policies, spaceAllowedTools: allowedTools },
  ]);
  reviewed(7, () => allowedTools);
  api.permissions.mockImplementation(async (input) => {
    policies = input.spaceToolPolicies;
    allowedTools = input.toolIds;
    return [];
  });
  const onClose = vi.fn();
  const onSaved = vi.fn(async () => undefined);
  const node = document.createElement("div");
  const root = createRoot(node);
  const render = (key: number) =>
    root.render(
      <McpToolReview
        key={key}
        server={server}
        bots={[{ id: "bot", name: "Helper" } as Bot]}
        assignments={{ bot: [assignment()] }}
        onClose={onClose}
        onSaved={onSaved}
      />,
    );
  await act(async () => render(1));
  const select = (id: string) =>
    node.querySelector<HTMLSelectElement>(`[aria-label="Permission for ${id}"]`)!;
  expect(select("get_item").value).toBe("allow");
  expect([...select("update_item").options].map((option) => option.value)).toEqual([
    "ask",
    "block",
  ]);
  await act(async () => {
    select("get_item").value = "ask";
    select("get_item").dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    select("update_item").value = "block";
    select("update_item").dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () =>
    [...node.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click(),
  );
  expect(api.permissions).toHaveBeenCalledExactlyOnceWith({
    serverId: "server",
    revision: 7,
    overrides: [],
    toolIds: ["get_item"],
    spaceToolPolicies: { get_item: "ask-first", update_item: "ask-first" },
  });
  expect(onClose).toHaveBeenCalledOnce();
  expect(onSaved).toHaveBeenCalledOnce();
  await act(async () => render(2));
  expect(select("get_item").value).toBe("ask");
  expect(select("update_item").value).toBe("block");
  await act(async () => root.unmount());
});

it.each(["connected", "needs-sign-in", "discovery-failed"] as const)(
  "shows per-bot pending status only for a connected custom server, not %s",
  async (connectionState) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const server = {
      id: "server",
      connectionState,
      enabled: true,
      needsReview: true,
      spaceAllowedTools: [],
      spaceToolPolicies: {},
    } as unknown as McpServer;
    api.all.mockResolvedValue([]);
    api.list.mockResolvedValue([server]);
    reviewed(1, () => []);
    if (connectionState === "connected") {
      api.tools.mockResolvedValue({
        tools: [{ id: "get_item", description: "Read an item", inputSchemaDigest: "a".repeat(64) }],
      });
    } else {
      api.tools.mockRejectedValue(new Error("Connection is not ready"));
    }
    const node = document.createElement("div");
    const root = createRoot(node);
    try {
      await act(async () =>
        root.render(
          <McpToolReview
            server={server}
            bots={[{ id: "bot", name: "Helper" } as Bot]}
            assignments={{}}
            onClose={vi.fn()}
            onSaved={vi.fn(async () => undefined)}
          />,
        ),
      );
      const botLabel = [...node.querySelectorAll("label")].find((label) =>
        label.textContent?.includes("Helper"),
      );
      expect(botLabel).toBeDefined();
      if (connectionState === "connected") {
        expect(botLabel!.textContent).toContain("Connected · tools need review");
      } else {
        expect(botLabel!.textContent).not.toContain("Connected");
      }
      expect(api.permissions).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it("shows the state the server has now, not the one from before it was connected", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const before = {
    id: "server",
    connectionState: "unknown",
    needsReview: false,
    spaceAllowedTools: [],
    spaceToolPolicies: {},
  } as unknown as McpServer;
  api.all.mockResolvedValue([]);
  api.list.mockResolvedValue([
    { ...before, connectionState: "connected", spaceAllowedTools: ["get_item"] },
  ]);
  api.tools.mockResolvedValue({
    tools: [{ id: "get_item", description: "Read an item", inputSchemaDigest: "a".repeat(64) }],
  });
  reviewed(1, () => ["get_item"]);
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      <McpToolReview
        server={before}
        bots={[{ id: "bot", name: "Helper" } as Bot]}
        assignments={{}}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => undefined)}
      />,
    ),
  );
  expect(node.querySelector("label")!.textContent).toBe("HelperConnected");
  expect([...node.querySelectorAll("button")].map((button) => button.textContent)).not.toContain(
    "Review tools",
  );
  await act(async () => root.unmount());
});

it.each([
  [
    "Could not reach this integration. Try again.",
    "Could not connect this server. Check its configuration and try again.",
  ],
  ["Needs sign-in (credential_rejected).", "token"],
])("says why the tools could not be loaded (%s)", async (lastError, sentence) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const server = {
    id: "server",
    connectionState: "discovery-failed",
    lastError,
    spaceAllowedTools: [],
    spaceToolPolicies: {},
  } as unknown as McpServer;
  api.list.mockResolvedValue([server]);
  api.tools.mockRejectedValue(
    new ORPCError("PRECONDITION_FAILED", {
      message: "Could not connect this server. Check its configuration and try again.",
    }),
  );
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      <McpToolReview
        server={server}
        bots={[]}
        assignments={{}}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => undefined)}
      />,
    ),
  );
  expect(node.querySelector('[role="alert"]')?.textContent ?? node.textContent).toContain(sentence);
  expect(node.textContent).not.toContain("Could not load or save tools.");
  await act(async () => root.unmount());
});
