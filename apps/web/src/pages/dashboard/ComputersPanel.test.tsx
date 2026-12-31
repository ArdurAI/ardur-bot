// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ServerOwnerContext } from "../../lib/server-owner";
import ComputersPanel from "./ComputersPanel";

vi.mock("../../lib/rpc", () => ({ rpc: {} }));
vi.mock("../../lib/computer-state-labels", () => ({
  useComputerStateLabels: () => ({ Ready: "Ready" }),
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const data = {
  host: { configured: false, connected: false, roots: [] },
  computers: [
    {
      botId: "bot",
      name: "Milk Bot",
      status: { computerId: "one", mode: "dedicated", state: "running" },
    },
  ],
  engines: [],
} as unknown as Parameters<typeof ComputersPanel>[0]["data"];

it.each([
  [true, 2],
  [false, 0],
])("opens the computer settings for the owner only (%s)", async (owner, buttons) => {
  const openSettings = vi.fn();
  const actions = { openSettings } as unknown as Parameters<typeof ComputersPanel>[0];
  await act(async () =>
    root.render(
      <ServerOwnerContext value={owner}>
        <ComputersPanel {...actions} data={data} />
      </ServerOwnerContext>,
    ),
  );
  expect(container.textContent).toContain("Milk Bot");
  expect(container.textContent?.includes("This computer")).toBe(owner);
  const rows = [...container.querySelectorAll("button")];
  expect(rows).toHaveLength(buttons);
  await act(async () => rows[1]?.click());
  expect(openSettings).toHaveBeenCalledTimes(owner ? 1 : 0);
});
