// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

const open = vi.hoisted(() => vi.fn());
vi.mock("../lib/rpc", () => ({ rpc: { commands: { open } } }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray) => parts.join(""),
  }),
}));

import { SharedCommandPage } from "./SharedCommand";

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
});
async function show() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/commands/run/command?space=space"]}>
        <Routes>
          <Route path="/commands/:runId/:commandId" element={<SharedCommandPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  return container;
}

it("shows the output of a shared command at once, ready to run again", async () => {
  open.mockResolvedValue({
    commandId: "command",
    runId: "run",
    command: "ls",
    cwd: "/home",
    computer: null,
    startedAt: null,
    durationMs: 1,
    exitCode: 0,
    outcome: "completed",
    stdout: "marker.txt",
    stderr: "",
    error: null,
    rerunDisabledReason: null,
  });
  const container = await show();
  expect(container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(container.querySelector("pre")?.textContent).toContain("marker.txt");
  const rerun = [...container.querySelectorAll("button")].find((b) => b.textContent === "Rerun");
  expect(rerun?.disabled).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(container.querySelector("a")?.getAttribute("href")).toBe("/app");
});

it("offers a way into the app when the command is not available", async () => {
  open.mockRejectedValue(new ORPCError("NOT_FOUND"));
  const container = await show();
  expect(container.textContent).toContain("This command is not available to this account.");
  expect(container.querySelector("a")?.getAttribute("href")).toBe("/app");
});

it("does not take a lost connection for a missing permission", async () => {
  open.mockReset().mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const container = await show();
  expect(container.querySelector("[role=status]")?.textContent).toBe("Could not load data");
  expect(container.textContent).not.toContain("not available to this account");
  open.mockRejectedValueOnce(new ORPCError("NOT_FOUND"));
  await act(async () => container.querySelector("button")!.click());
  expect(open).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("This command is not available to this account.");
  expect(container.querySelector("button")).toBeNull();
});
