// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DashboardAccountArea } from "./DashboardAccountArea";
import { useAccountMenu } from "./use-account-menu";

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
const showDashboard = vi.fn();
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let openOther: () => void;
let toggleMenu: (open: boolean) => void;

/** Opening another page takes this one away, together with everything it keeps itself. */
function Dashboard({ show }: { show: () => void }) {
  const menu = useAccountMenu(signOut, show);
  toggleMenu = menu.onMenuOpenChange;
  return (
    <DashboardAccountArea
      name="Test Owner"
      {...menu}
      onSettings={vi.fn()}
      onIntegrations={vi.fn()}
      onUsage={vi.fn()}
    />
  );
}
function App() {
  const [dashboard, setDashboard] = useState(true);
  openOther = () => setDashboard(false);
  showDashboard.mockImplementation(() => setDashboard(true));
  return dashboard ? <Dashboard show={showDashboard} /> : <p>Another page</p>;
}
const message = () => node.querySelector('[role="alert"]')?.textContent;
const button = (label: string) =>
  [...node.querySelectorAll("button")].find((entry) => entry.textContent === label);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  signOut.mockReset();
  showDashboard.mockReset();
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root.render(<App />));
  await act(async () => toggleMenu(true));
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
});

function signOutLater() {
  let fail = (_error: Error) => {};
  signOut.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  return () => fail(new Error("offline"));
}
const stillSignedIn = "You are still signed in. Check the connection and try again.";

it("shows that logging out is running and says when it failed", async () => {
  const fail = signOutLater();
  await act(async () => button("Log out")!.click());
  expect(button("Logging out…")!.disabled).toBe(true);
  expect(message()).toBeUndefined();

  await act(async () => toggleMenu(false));
  expect(node.querySelector('[role="menu"]')).toBeNull();
  await act(async () => fail());
  expect(message()).toBe(stillSignedIn);

  signOut.mockResolvedValueOnce();
  await act(async () => button("Log out")!.click());
  expect(signOut).toHaveBeenCalledTimes(2);
  expect(message()).toBeUndefined();
});

it("comes back to say that it failed after another page was opened", async () => {
  const fail = signOutLater();
  await act(async () => button("Log out")!.click());
  await act(async () => openOther());
  expect(node.textContent).toBe("Another page");
  await act(async () => fail());
  expect(showDashboard).toHaveBeenCalledOnce();
  expect(message()).toBe(stillSignedIn);

  // An old message is not shown again later.
  await act(async () => toggleMenu(false));
  await act(async () => toggleMenu(true));
  expect(message()).toBeUndefined();
});
