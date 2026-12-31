// @vitest-environment jsdom
import type { Connection, ConnectionCatalogItem } from "@ardurbot/contracts";
import { appContract } from "@ardurbot/contracts/rpc";
import { ORPCError } from "@orpc/client";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OtherIntegrations } from "./OtherIntegrations";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  catalog: vi.fn(),
  begin: vi.fn(),
  complete: vi.fn(),
  rename: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock("../../../lib/rpc", () => ({ rpc: { connections: api } }));
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: parts }, ...values),
  msg: (parts: TemplateStringsArray) => ({ id: parts.join("") }),
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: parts }, ...values),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

const gmail: Connection = {
  id: "gmail-1",
  connectorId: "composio",
  provider: "gmail",
  displayName: "Work mail",
  status: "connected",
  capabilities: [],
  createdAt: "2026-12-31T00:00:00.000Z",
};
const app = (slug: string, name: string): ConnectionCatalogItem => ({
  connectorId: "composio",
  slug,
  name,
  logo: null,
  connected: false,
  noAuth: false,
});
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of Object.values(api)) mock.mockReset();
  api.list.mockResolvedValue([gmail]);
  api.catalog.mockResolvedValue([app("gmail", "Gmail"), app("trello", "Trello")]);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const open = () => act(async () => root.render(<OtherIntegrations />));
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((entry) => {
    const parts = entry.getAttribute("aria-labelledby")?.split(" ") ?? [];
    const label = parts.map((id) => document.getElementById(id)?.textContent).join(" ");
    return (label || entry.getAttribute("aria-label") || entry.textContent) === name;
  });
const press = (name: string) =>
  act(async () => {
    const target = button(name);
    if (!target) throw new Error(`No button ${name}: ${host.textContent}`);
    target.click();
  });
async function type(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const field = (selector: string) => {
  const found = host.querySelector<HTMLInputElement>(selector);
  if (!found) throw new Error(`No field ${selector}`);
  return found;
};
const accountName = () => field('input[aria-label="Account label"]');
const alert = () => host.querySelector('[role="alert"]')?.textContent;

it("shows nothing on a server without an app provider", async () => {
  api.list.mockResolvedValue([]);
  api.catalog.mockResolvedValue([]);
  await open();
  expect(host.textContent).toBe("");
});

it("removes a connected app after a second press", async () => {
  api.revoke.mockImplementation(async () => {
    api.list.mockResolvedValue([{ ...gmail, status: "revoked" }]);
    return { ok: true };
  });
  await open();
  expect(accountName().value).toBe("Work mail");
  await press("Delete Work mail");
  expect(api.revoke).not.toHaveBeenCalled();
  await press("Confirm delete Work mail");
  const [input] = api.revoke.mock.calls[0]!;
  expect(input).toEqual({ connectionId: "gmail-1" });
  expect(appContract.connections.revoke["~orpc"].inputSchema!.safeParse(input).success).toBe(true);
  expect(host.querySelector('input[aria-label="Account label"]')).toBeNull();
});

it("keeps the app and says why when it cannot be removed", async () => {
  api.revoke.mockRejectedValue(
    new ORPCError("BAD_REQUEST", { message: "Connector composio is not configured" }),
  );
  await open();
  await press("Delete Work mail");
  await press("Confirm delete Work mail");
  expect(alert()).toBe("Connector composio is not configured");
  expect(accountName().value).toBe("Work mail");
});

it("says so when the accounts cannot be read, and reads them again", async () => {
  api.list.mockRejectedValue(new TypeError("Failed to fetch"));
  await open();
  expect(alert()).toContain("Could not load integrations");
  expect(host.textContent).not.toContain("(0)");
  api.list.mockResolvedValue([gmail]);
  await press("Try again");
  expect(alert()).toBeUndefined();
  expect(accountName().value).toBe("Work mail");
});

it("saves a new name once and keeps the typed one when that fails", async () => {
  api.rename.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open();
  const input = accountName();
  await act(async () => input.focus());
  await type(input, " Home mail ");
  await act(async () => input.blur());
  expect(alert()).toBe("Could not rename connection");
  expect(input.value).toBe(" Home mail ");
  api.rename.mockResolvedValue({ ...gmail, displayName: "Home mail" });
  await act(async () => input.focus());
  await act(async () => input.blur());
  expect(alert()).toBeUndefined();
  expect(input.value).toBe("Home mail");
  const last = api.rename.mock.lastCall?.[0];
  expect(last).toEqual({ connectionId: "gmail-1", displayName: "Home mail" });
  expect(appContract.connections.rename["~orpc"].inputSchema!.safeParse(last).success).toBe(true);
  await act(async () => input.focus());
  await act(async () => input.blur());
  expect(api.rename).toHaveBeenCalledTimes(2);
});

it("opens the sign-in window right after the press and shows the new account", async () => {
  const popup = { location: { href: "" }, close: vi.fn() };
  const openWindow = vi.fn(() => popup);
  vi.stubGlobal("open", openWindow);
  let answer: (value: unknown) => void = () => undefined;
  api.begin.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await open();
  await type(field('input[type="search"]'), "gma");
  expect(button("Add Trello")).toBeUndefined();
  await press("Add Gmail");
  expect(openWindow).toHaveBeenCalledWith(
    "about:blank",
    "ardurbot-app-connect",
    expect.any(String),
  );
  expect(host.textContent).toContain("Waiting for sign-in in the other window.");
  const second = { ...gmail, id: "gmail-2", displayName: "Gmail 2" };
  api.complete.mockResolvedValue(second);
  api.list.mockResolvedValue([gmail, second]);
  await act(async () =>
    answer({ connectionId: "gmail-2", authorizationUrl: "https://auth.example.test/" }),
  );
  expect(popup.location.href).toBe("https://auth.example.test/");
  const [input] = api.begin.mock.calls[0]!;
  expect(input).toEqual({ connectorId: "composio", provider: "gmail", displayName: "Gmail 2" });
  expect(button("Delete Gmail 2")).toBeDefined();
  expect(host.textContent).not.toContain("Waiting for sign-in");
});

it("closes the window when the sign-in cannot start", async () => {
  const popup = { location: { href: "" }, close: vi.fn() };
  vi.stubGlobal(
    "open",
    vi.fn(() => popup),
  );
  api.begin.mockRejectedValue(new TypeError("Failed to fetch"));
  await open();
  await type(field('input[type="search"]'), "trello");
  await press("Add Trello");
  expect(popup.close).toHaveBeenCalled();
  expect(alert()).toBe("Could not connect");
});

it("lets a person stop waiting, and finish or remove the unfinished account", async () => {
  vi.stubGlobal(
    "open",
    vi.fn(() => ({ location: { href: "" }, close: vi.fn() })),
  );
  const started: Connection = {
    ...gmail,
    id: "trello-1",
    provider: "trello",
    displayName: "Trello",
    status: "pending",
  };
  api.begin.mockResolvedValue({
    connectionId: "trello-1",
    authorizationUrl: "https://auth.example.test/",
  });
  api.complete.mockResolvedValue(started);
  await open();
  api.list.mockResolvedValue([gmail, started]);
  await type(field('input[type="search"]'), "trello");
  await press("Add Trello");
  await press("Cancel sign-in");
  expect(host.textContent).toContain("Finish signing in in your browser.");
  api.complete.mockResolvedValue({ ...started, status: "connected" });
  api.list.mockResolvedValue([gmail, { ...started, status: "connected" }]);
  await press("Check");
  expect(api.complete).toHaveBeenLastCalledWith({ connectionId: "trello-1" });
  expect(host.textContent).not.toContain("Finish signing in");
  expect(button("Delete Trello")).toBeDefined();
});
