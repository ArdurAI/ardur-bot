// @vitest-environment jsdom
import type { Connection } from "@ardurbot/contracts";
import { appContract } from "@ardurbot/contracts/rpc";
import { ORPCError } from "@orpc/client";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OtherIntegrations } from "./OtherIntegrations";

const api = vi.hoisted(() => ({
  list: vi.fn(),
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
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of Object.values(api)) mock.mockReset();
  api.list.mockResolvedValue([gmail]);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const open = () => act(async () => root.render(<OtherIntegrations />));
const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent) === name,
  );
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

it("shows nothing without a connected app", async () => {
  api.list.mockResolvedValue([]);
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
  api.list.mockResolvedValue([{ ...gmail, displayName: "Home mail" }]);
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

it("finishes a sign-in that was started in a chat", async () => {
  api.list.mockResolvedValue([{ ...gmail, status: "pending" }]);
  await open();
  expect(host.textContent).toContain("Finish signing in in your browser.");
  api.complete.mockImplementation(async () => {
    api.list.mockResolvedValue([gmail]);
    return gmail;
  });
  await press("Check");
  expect(api.complete).toHaveBeenCalledWith({ connectionId: "gmail-1" });
  expect(host.textContent).not.toContain("Finish signing in");
  expect(button("Check")).toBeUndefined();
});

it("keeps the reason when the last app is gone but its provider did not confirm", async () => {
  api.revoke.mockImplementation(async () => {
    api.list.mockResolvedValue([{ ...gmail, status: "revoked" }]);
    throw new ORPCError("BAD_REQUEST", { message: "The provider did not answer" });
  });
  await open();
  await press("Delete Work mail");
  await press("Confirm delete Work mail");
  expect(host.querySelector('input[aria-label="Account label"]')).toBeNull();
  expect(alert()).toBe("The provider did not answer");
});

it("keeps what was typed while an earlier name was being saved", async () => {
  let answer = (_: Connection) => {};
  api.rename.mockReturnValueOnce(new Promise<Connection>((resolve) => (answer = resolve)));
  await open();
  const input = accountName();
  await act(async () => input.focus());
  await type(input, "Home mail");
  await act(async () => input.blur());
  await act(async () => input.focus());
  await type(input, "Family mail");
  const saved = { ...gmail, displayName: "Home mail" };
  api.list.mockResolvedValue([saved]);
  await act(async () => answer(saved));
  expect(input.value).toBe("Family mail");
  api.rename.mockResolvedValue({ ...gmail, displayName: "Family mail" });
  await act(async () => input.blur());
  expect(api.rename).toHaveBeenLastCalledWith({
    connectionId: "gmail-1",
    displayName: "Family mail",
  });
});

it("does not lose a press on Delete that leaves a changed name", async () => {
  let answer = (_: Connection) => {};
  api.rename.mockReturnValueOnce(new Promise<Connection>((resolve) => (answer = resolve)));
  api.revoke.mockResolvedValue({ ok: true });
  await open();
  const input = accountName();
  await act(async () => input.focus());
  await type(input, "Home mail");
  await act(async () => input.blur());
  await press("Delete Work mail");
  await press("Confirm delete Work mail");
  // The name is on its way; the removal waits for it.
  expect(api.revoke).not.toHaveBeenCalled();
  await act(async () => answer({ ...gmail, displayName: "Home mail" }));
  expect(api.revoke).toHaveBeenCalledWith({ connectionId: "gmail-1" });
});

it.each([
  { typed: "Work mail", shown: "Work mail" },
  { typed: "", shown: "Home mail" },
])("follows the name on its way when the field is left with '$typed'", async ({ typed, shown }) => {
  let answer = (_: Connection) => {};
  api.rename.mockReturnValueOnce(new Promise<Connection>((resolve) => (answer = resolve)));
  await open();
  const input = accountName();
  await act(async () => input.focus());
  await type(input, "Home mail");
  await act(async () => input.blur());
  await act(async () => input.focus());
  await type(input, typed);
  api.rename.mockImplementation(async ({ displayName }) => ({ ...gmail, displayName }));
  await act(async () => input.blur());
  api.list.mockResolvedValue([{ ...gmail, displayName: shown }]);
  await act(async () => answer({ ...gmail, displayName: "Home mail" }));
  expect(input.value).toBe(shown);
  expect(api.rename.mock.lastCall?.[0].displayName).toBe(shown);
});

it("tells the open chat that its list of apps changed", async () => {
  const changed = vi.fn();
  window.addEventListener("connections:changed", changed);
  api.revoke.mockResolvedValue({ ok: true });
  await open();
  expect(changed).not.toHaveBeenCalled();
  await press("Delete Work mail");
  await press("Confirm delete Work mail");
  expect(changed).toHaveBeenCalledTimes(1);
  window.removeEventListener("connections:changed", changed);
});

it.each([
  { arrived: true, said: undefined },
  { arrived: false, said: "Could not remove" },
])("looks at the list when the answer to a removal is lost, arrived: $arrived", async (lost) => {
  api.revoke.mockImplementation(async () => {
    if (lost.arrived) api.list.mockResolvedValue([]);
    throw new TypeError("Failed to fetch");
  });
  await open();
  await press("Delete Work mail");
  await press("Confirm delete Work mail");
  expect(alert()).toBe(lost.said);
});

it("does not report a rename as failed when only its answer was lost", async () => {
  api.rename.mockImplementation(async () => {
    api.list.mockResolvedValue([{ ...gmail, displayName: "Home mail" }]);
    throw new TypeError("Failed to fetch");
  });
  await open();
  const input = accountName();
  await act(async () => input.focus());
  await type(input, "Home mail");
  await act(async () => input.blur());
  expect(alert()).toBeUndefined();
  expect(input.value).toBe("Home mail");
});
