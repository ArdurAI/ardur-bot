// @vitest-environment jsdom
import type { MemorySyncState } from "@ardurbot/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ syncState: vi.fn(), retrySync: vi.fn() }));
vi.mock("../lib/rpc", () => ({ rpc: { memory: api } }));
const translate = (parts: TemplateStringsArray, ...values: unknown[]) =>
  parts.reduce((text, part, i) => text + part + (values[i] ?? ""), "");
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: translate }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
}));

import { GitMemoryStatus } from "./GitMemorySettings";

const sentence = "Could not load sync status. Retry.";
const sync = (status: MemorySyncState["status"]): MemorySyncState => ({
  host: "git.example.test",
  status,
  branch: "main",
  proposalBranch: null,
});
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
const poll = () => act(async () => vi.advanceTimersByTimeAsync(5000));

it("forgets a failed load once the sync status can be read again", async () => {
  api.syncState.mockRejectedValueOnce(new Error("offline"));
  api.syncState.mockResolvedValue(sync("ready"));
  await act(async () => root.render(<GitMemoryStatus />));
  expect(container.textContent).toContain(sentence);
  await poll();
  expect(container.textContent).toBe("");
});

it("keeps saying that a retry failed when only the status can be read", async () => {
  api.syncState.mockResolvedValue(sync("failed"));
  api.retrySync.mockRejectedValue(new Error("offline"));
  await act(async () => root.render(<GitMemoryStatus />));
  await act(async () => container.querySelector("button")!.click());
  expect(container.textContent).toContain(sentence);
  await poll();
  expect(container.textContent).toContain(sentence);
});
