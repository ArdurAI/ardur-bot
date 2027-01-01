// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  list: vi.fn(),
  catalog: vi.fn(),
  addMarketplace: vi.fn(),
  importSkills: vi.fn(),
  preview: vi.fn(),
  install: vi.fn(),
  servers: vi.fn(),
  bridge: undefined as unknown,
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
    i18n: { locale: "en" },
  }),
}));
vi.mock("../../lib/desktop", () => ({ desktopBridge: () => calls.bridge }));
vi.mock("../LearningInbox", () => ({ LearningInbox: () => null }));
vi.mock("../../lib/rpc", () => ({
  rpc: {
    plugins: {
      list: calls.list,
      addMarketplace: calls.addMarketplace,
      preview: calls.preview,
      install: calls.install,
    },
    mcp: { servers: { list: calls.servers } },
    bots: { list: async () => [] },
    customizationSkills: {
      list: async () => [],
      catalog: calls.catalog,
      import: calls.importSkills,
    },
  },
  selectedSpaceId: () => "space",
}));
vi.mock("../../components/integrations/catalog/McpToolReview", () => ({
  McpToolReview: ({ server, onClose }: { server: { name: string }; onClose(): void }) => (
    <button type="button" onClick={onClose}>
      Reviewing {server.name}
    </button>
  ),
}));
vi.mock("./CustomizeControls", async (original) => ({
  ...(await original<typeof import("./CustomizeControls")>()),
  CustomizeToolbar: ({
    add,
    onTab,
  }: {
    add: { label: string; action(): void }[];
    onTab(tab: string): void;
  }) => (
    <div>
      <button type="button" onClick={() => onTab("catalog")}>
        Catalog
      </button>
      {add.map((entry) => (
        <button key={entry.label} type="button" onClick={entry.action}>
          {entry.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("@ardurbot/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Badge: Container,
    Dialog: ({ children }: { children?: ReactNode }) => <div role="dialog">{children}</div>,
    DialogContent: Container,
    DialogHeader: Container,
    DialogTitle: Container,
    DialogFooter: Container,
    AlertDialog: () => null,
    AlertDialogAction: Container,
    AlertDialogCancel: Container,
    AlertDialogContent: Container,
    AlertDialogDescription: Container,
    AlertDialogFooter: Container,
    AlertDialogHeader: Container,
    AlertDialogTitle: Container,
    DropdownMenu: Container,
    DropdownMenuContent: Container,
    DropdownMenuItem: Container,
    DropdownMenuTrigger: Container,
    Field: Container,
    FieldLabel: Container,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  };
});

import PluginsPage from "./PluginsPage";
import SkillsPage from "./SkillsPage";

let element: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const press = (label: string) =>
  act(async () =>
    [...element.querySelectorAll("button")].find((button) => button.textContent === label)!.click(),
  );
const alerts = () => [...element.querySelectorAll("[role=alert]")].map((row) => row.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.list.mockResolvedValue({ installs: [], marketplaces: [] });
  calls.catalog.mockResolvedValue({ skills: [], plugins: [] });
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  calls.bridge = undefined;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("shows why a marketplace was refused inside the open dialog, and forgets it afterwards", async () => {
  const reason = "Choose a marketplace containing marketplace.json.";
  calls.addMarketplace.mockRejectedValue(new ORPCError("BAD_REQUEST", { message: reason }));
  await act(async () => root.render(<PluginsPage />));
  await press("Add marketplace");
  const submit = () =>
    act(async () => {
      element
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  await submit();
  expect(element.querySelector("[role=dialog]")!.textContent).toContain(reason);
  expect(alerts()).toEqual([reason]);

  calls.addMarketplace.mockRejectedValue(
    new ORPCError("INTERNAL_SERVER_ERROR", { message: "Internal server error" }),
  );
  await submit();
  expect(alerts()).toEqual(["Could not complete this action."]);

  await press("Cancel");
  expect(alerts()).toEqual([]);
  await press("Add marketplace");
  expect(alerts()).toEqual([]);
});

it("shows a marketplace that was added from a folder, and stays when none was chosen", async () => {
  const addMarketplace = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const recoverPlugins = vi.fn().mockResolvedValue(undefined);
  calls.bridge = { customization: { addMarketplace, recoverPlugins } };
  await act(async () => root.render(<PluginsPage />));
  await press("From folder");
  expect(addMarketplace).toHaveBeenCalledWith("space");
  expect(element.textContent).toContain("In this space");

  const marketplace = { id: "m1", name: "tea-shop", source: "local", plugins: [] };
  calls.list.mockResolvedValue({ installs: [], marketplaces: [marketplace] });
  await press("From folder");
  expect(element.textContent).toContain("tea-shop");
  expect(element.textContent).not.toContain("In this space");
});

it("still lists the plugins when this computer's storage is locked, and says why", async () => {
  const reason = "Unlock this computer's password store, then quit and reopen the app.";
  const recoverPlugins = vi
    .fn()
    .mockRejectedValueOnce(
      new Error(
        `Error invoking remote method 'desktop.customization.recoverPlugins': Error: ${reason}`,
      ),
    )
    .mockResolvedValue(undefined);
  calls.bridge = { customization: { recoverPlugins } };
  await act(async () => root.render(<PluginsPage />));
  expect(calls.list).toHaveBeenCalledOnce();
  expect(element.textContent).toContain("In this space");
  expect(element.querySelector("[role=alert]")!.textContent).toContain(reason);
  await press("Try again");
  expect(alerts()).toEqual([]);
});

it("names the marketplace a plugin came from", async () => {
  const plugin = { name: "teapot", description: "Tea help", author: null, categories: [] };
  calls.list.mockResolvedValue({
    installs: [
      {
        ...plugin,
        id: "install",
        servers: [],
        source: "marketplace",
        marketplaceId: "market",
        state: "installed",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    marketplaces: [{ id: "market", name: "tea-shop", source: "local", plugins: [plugin] }],
  });
  await act(async () => root.render(<PluginsPage />));
  expect(element.textContent).toContain("tea-shop · Tea help");
  expect(element.textContent).not.toContain("From the catalog · Tea help");
});

it("shows skills that were imported from a folder, and stays when none was chosen", async () => {
  const importSkills = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  calls.bridge = { customization: { importSkills } };
  await act(async () => root.render(<SkillsPage />));
  await press("Catalog");
  await press("From folder");
  expect(importSkills).toHaveBeenCalledWith("space");
  expect(element.textContent).not.toContain("Created by you");
  await press("From folder");
  expect(element.textContent).toContain("Created by you");
});

it("shows why a skills ZIP was refused", async () => {
  const reason = 'A skill with the name "Fold" already exists.';
  calls.importSkills.mockRejectedValue(new ORPCError("CONFLICT", { message: reason }));
  await act(async () => root.render(<SkillsPage />));
  const input = element.querySelector<HTMLInputElement>("input[type=file]")!;
  const choose = (file: object) =>
    act(async () => {
      Object.defineProperty(input, "files", { configurable: true, value: [file] });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  await choose({ size: 3, arrayBuffer: async () => new ArrayBuffer(3) });
  expect(element.querySelector("[role=alert]")!.textContent).toContain(reason);
  await choose({ size: 9_000_001 });
  expect(element.querySelector("[role=alert]")!.textContent).toContain("The ZIP is too large.");
  expect(calls.importSkills).toHaveBeenCalledTimes(1);
});

it.each([
  ["plugins", PluginsPage],
  ["skills", SkillsPage],
])(
  "does not call the %s empty before they are loaded, or when that failed",
  async (_name, Page) => {
    let answer = (_value: unknown) => {};
    calls.catalog.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await act(async () => root.render(<Page />));
    expect(element.textContent).toContain("Loading…");
    expect(element.textContent).not.toContain("No items found.");
    await act(async () => answer({ skills: [], plugins: [] }));
    expect(element.textContent).toContain("No items found.");
    expect(element.textContent).not.toContain("Loading…");

    await act(async () => root.unmount());
    root = createRoot(element);
    calls.catalog.mockRejectedValueOnce(new Error("offline"));
    await act(async () => root.render(<Page />));
    expect(alerts()).toEqual([expect.stringContaining("Could not")]);
    expect(element.textContent).not.toContain("No items found.");
    expect(element.textContent).not.toContain("Loading…");
  },
);

it("shows the tools of every tool server of a new plugin, one after the other", async () => {
  const plugin = (id: string, servers: string[]) => ({
    id,
    name: id,
    description: "",
    author: null,
    version: null,
    skills: [],
    commands: [],
    instructions: [],
    servers,
    state: "installed",
    source: "catalog",
    marketplaceId: null,
    createdAt: "2026-12-31T12:00:00.000Z",
    categories: [],
  });
  const entry = { id: "tea", name: "tea", description: "", author: null, categories: [] };
  calls.catalog.mockResolvedValue({ skills: [], plugins: [entry] });
  calls.list.mockResolvedValue({ installs: [plugin("old", [])], marketplaces: [] });
  calls.preview.mockResolvedValue({ id: "p", summary: plugin("tea", ["one", "two"]) });
  calls.install.mockImplementation(async () => {
    const installs = [
      plugin("old", []),
      { ...plugin("other", ["three"]), name: "coffee" },
      { ...plugin("new", ["one", "two"]), name: "tea" },
    ];
    calls.list.mockResolvedValue({ installs, marketplaces: [] });
  });
  const server = (managedId: string) => ({ id: managedId, name: managedId, managedBy: "plugin" });
  calls.servers.mockResolvedValue(
    ["new:one", "new:two", "newer:three"].map((id) => ({ ...server(id), managedId: id })),
  );
  await act(async () => root.render(<PluginsPage />));
  await press("Catalog");
  await press("Install");
  await act(async () =>
    [...element.querySelectorAll<HTMLButtonElement>("[role=dialog] button")]
      .find((button) => button.textContent === "Install")!
      .click(),
  );
  await press("Reviewing new:one");
  await press("Reviewing new:two");
  expect(element.textContent).not.toContain("Reviewing");
});
