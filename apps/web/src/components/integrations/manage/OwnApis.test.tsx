// @vitest-environment jsdom
import type { CapabilityInstall } from "@ardurbot/contracts";
import { appContract } from "@ardurbot/contracts/rpc";
import { ORPCError } from "@orpc/client";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OwnApis } from "./OwnApis";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  install: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("../../../lib/rpc", () => ({ rpc: { capabilities: api } }));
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

const shop: CapabilityInstall = {
  id: "api-1",
  kind: "api",
  name: "Pet shop",
  source: "https://shop.example.test/api",
  version: "1.0.0",
  digest: null,
  secretConfigured: false,
  config: { operations: [{}, {}] },
  createdAt: "2026-12-31T00:00:00.000Z",
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of Object.values(api)) mock.mockReset();
  api.list.mockResolvedValue([shop]);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const open = () => act(async () => root.render(<OwnApis />));
const alert = () => host.querySelector('[role="alert"]')?.textContent;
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
const field = (label: string) => {
  const found = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`No field ${label}`);
  return found;
};
const submit = () =>
  act(async () => {
    host
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
/** A stand-in accepts anything, so the real server's rules check each call. */
const sent = () => {
  const input = api.install.mock.lastCall?.[0];
  expect(
    appContract.capabilities.install["~orpc"].inputSchema!.safeParse(input).error,
  ).toBeUndefined();
  return input;
};

it("lists added APIs and tool servers, but no skills or plugins", async () => {
  api.list.mockResolvedValue([
    shop,
    { ...shop, id: "mcp-1", kind: "mcp", name: "Kettle", config: {} },
    { ...shop, id: "skill-1", kind: "skill", name: "Tea skill" },
  ]);
  await open();
  expect(host.textContent).toContain("Your APIs (2)");
  expect(host.textContent).toContain("https://shop.example.test/api · Tools: 2");
  expect(host.textContent).toContain("Kettle");
  expect(host.textContent).not.toContain("Tea skill");
});

it("adds an API with a key in a header and names it after its address", async () => {
  api.list.mockResolvedValueOnce([]);
  api.install.mockResolvedValue(shop);
  await open();
  await press("Add OpenAPI");
  await type(field("Server URL"), " https://shop.example.test/openapi.json ");
  await act(async () => {
    const select = host.querySelector("select")!;
    select.value = "header";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await type(field("API key"), "placeholder-key");
  expect(host.textContent).toContain("to the server that its document names");
  await submit();
  expect(sent()).toEqual({
    kind: "api",
    name: "shop.example.test",
    source: "https://shop.example.test/openapi.json",
    credential: "placeholder-key",
    config: { openApi: true, auth: { type: "header", name: "x-api-key" } },
  });
  expect(host.querySelector("form")).toBeNull();
  expect(host.textContent).toContain("Pet shop");
});

it("adds an API with a key in the address", async () => {
  api.install.mockResolvedValue(shop);
  await open();
  await press("Add OpenAPI");
  await type(field("Server URL"), "https://shop.example.test/openapi.json");
  await act(async () => {
    const select = host.querySelector("select")!;
    select.value = "query";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await type(field("Parameter name"), "appid");
  await type(field("API key"), "placeholder-key");
  await submit();
  expect(sent().config.auth).toEqual({ type: "query", name: "appid" });
});

it("keeps what was typed when the server refuses the address", async () => {
  api.install.mockRejectedValue(
    new ORPCError("BAD_REQUEST", { message: "This address does not return a schema" }),
  );
  await open();
  await press("Add GraphQL");
  await type(field("Server URL"), "https://shop.example.test/graphql");
  await submit();
  expect(sent().config).toEqual({ auth: { type: "none" } });
  expect(alert()).toBe("This address does not return a schema");
  expect(field("Server URL").value).toBe("https://shop.example.test/graphql");
});

it.each([
  { arrived: true, left: 0 },
  { arrived: false, left: 1 },
])("looks at the list when an answer is lost, arrived: $arrived", async ({ arrived, left }) => {
  api.list.mockResolvedValue([]);
  api.install.mockImplementation(async () => {
    if (arrived) api.list.mockResolvedValue([{ ...shop, name: "shop.example.test" }]);
    throw new TypeError("Failed to fetch");
  });
  await open();
  await press("Add OpenAPI");
  await type(field("Server URL"), "https://shop.example.test/openapi.json");
  await submit();
  expect(host.querySelectorAll("form")).toHaveLength(left);
  expect(Boolean(alert())).toBe(!arrived);
});

it("does not take an older API for the new one when the list was not read before", async () => {
  api.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  api.list.mockResolvedValue([{ ...shop, name: "shop.example.test" }]);
  api.install.mockRejectedValue(new TypeError("Failed to fetch"));
  await open();
  await press("Add OpenAPI");
  await type(field("Server URL"), "https://shop.example.test/openapi.json");
  await submit();
  expect(field("Server URL").value).toBe("https://shop.example.test/openapi.json");
  expect(alert()).toBeTruthy();
});

it("tells the settings while an API is being added, so they stay open", async () => {
  const onBusyChange = vi.fn();
  let answer: (row: CapabilityInstall) => void = () => {};
  api.install.mockReturnValue(
    new Promise<CapabilityInstall>((resolve) => {
      answer = resolve;
    }),
  );
  await act(async () => root.render(<OwnApis onBusyChange={onBusyChange} />));
  await press("Add OpenAPI");
  await type(field("Server URL"), "https://shop.example.test/openapi.json");
  await submit();
  expect(onBusyChange).toHaveBeenLastCalledWith(true);
  await act(async () => answer(shop));
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
});

it("removes an API only after a second press", async () => {
  api.remove.mockResolvedValue({ ok: true });
  await open();
  await press("Delete Pet shop");
  expect(api.remove).not.toHaveBeenCalled();
  api.list.mockResolvedValue([]);
  await press("Confirm delete Pet shop");
  expect(api.remove).toHaveBeenCalledWith({ id: "api-1" });
  expect(host.textContent).not.toContain("Pet shop");
});

it("offers to read the list again", async () => {
  api.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open();
  expect(alert()).toContain("Could not load integrations");
  await press("Try again");
  expect(host.textContent).toContain("Pet shop");
});
