// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DashboardAccountArea } from "./DashboardAccountArea";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@ardurbot/ui-web", () => ({
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => (
    <button type="button">{children}</button>
  ),
  PopoverContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
  Button: ({ children, onClick, disabled }: ComponentProps<"button">) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
}));

const signOut = vi.fn<() => Promise<void>>();
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let closeMenu: () => void;

function Area() {
  const [open, setOpen] = useState(true);
  closeMenu = () => setOpen(false);
  return (
    <DashboardAccountArea
      name="Test Owner"
      menuOpen={open}
      onMenuOpenChange={setOpen}
      onSettings={vi.fn()}
      onIntegrations={vi.fn()}
      onUsage={vi.fn()}
      onSignOut={signOut}
    />
  );
}
const button = (label: string) =>
  [...node.querySelectorAll("button")].find((entry) => entry.textContent === label);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  signOut.mockReset();
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root.render(<Area />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
});

it("shows that logging out is running and says when it failed", async () => {
  let fail = (_error: Error) => {};
  signOut.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  await act(async () => button("Log out")!.click());
  expect(button("Logging out…")!.disabled).toBe(true);
  expect(node.querySelector('[role="alert"]')).toBeNull();

  await act(async () => closeMenu());
  expect(node.querySelector('[role="menu"]')).toBeNull();
  await act(async () => fail(new Error("offline")));
  expect(node.querySelector('[role="alert"]')?.textContent).toBe(
    "You are still signed in. Check the connection and try again.",
  );

  signOut.mockResolvedValueOnce();
  await act(async () => button("Log out")!.click());
  expect(signOut).toHaveBeenCalledTimes(2);
  expect(node.querySelector('[role="alert"]')).toBeNull();
});
