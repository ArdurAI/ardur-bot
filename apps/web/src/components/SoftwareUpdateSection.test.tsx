// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: (strings: TemplateStringsArray) => strings.join("") }),
}));
vi.mock("@lingui/core/macro", () => ({ t: (strings: TemplateStringsArray) => strings.join("") }));
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
}));
const updaterStatus = vi.hoisted(() => vi.fn());
vi.mock("../lib/rpc", () => ({ rpc: { updater: { status: updaterStatus } } }));

import { SoftwareUpdatePanel, SoftwareUpdateSection, updateFailure } from "./SoftwareUpdateSection";

it("says that it is loading instead of leaving the page blank", async () => {
  updaterStatus.mockReturnValue(new Promise(() => {}));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SoftwareUpdateSection isDeploymentOwner />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Loading…");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("says whether the server still works after a failed update", () => {
  expect(
    updateFailure({ error: "Download the new images failed.", restart: "not-required" }),
  ).toContain("still runs the version it had");
  expect(updateFailure({ error: "Recreate the services failed.", restart: "manual" })).toContain(
    "may need repair",
  );
  const paused = "Update paused because a bot is still working. Try again.";
  expect(updateFailure({ error: paused, restart: "not-required" })).toBe(paused);
});

it("shows the continuation sentence only while applying an update", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = { check: null, error: null, done: null, onCheck: () => {}, onApply: () => {} };
  try {
    await act(async () => root.render(<SoftwareUpdatePanel {...props} busy="apply" />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Updating — your bots will continue after the update",
    );
    await act(async () => root.render(<SoftwareUpdatePanel {...props} busy={null} />));
    expect(host.querySelector('[role="status"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
