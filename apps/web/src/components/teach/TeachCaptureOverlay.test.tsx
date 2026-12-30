// @vitest-environment jsdom
import type { TaughtSkill } from "@ardurbot/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeachCaptureOverlay } from "./TeachCaptureOverlay";

const input = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock("../../lib/rpc", () => ({ rpc: { computer: { input } } }));

let container: HTMLDivElement;
let menu: HTMLButtonElement;
let root: Root;
beforeEach(() => {
  input.mockClear();
  menu = document.createElement("button");
  container = document.createElement("div");
  document.body.append(menu, container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  menu.remove();
});

const keys = () =>
  (input.mock.calls as unknown as [{ kind: string; payload: { key?: string } }][])
    .filter(([call]) => call.kind === "key")
    .map(([call]) => call.payload.key);
const press = (key: string) =>
  act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });

it("records typed keys although a page button had the focus", async () => {
  menu.focus();
  await act(async () =>
    root.render(
      <TeachCaptureOverlay
        botId="bot"
        skill={{ id: "skill", status: "recording" } as TaughtSkill}
        enabled
      />,
    ),
  );
  await press("a");

  // A closing menu gives the focus back to its button; a click on the screen takes it again.
  menu.focus();
  await press("x");
  const overlay = container.querySelector<HTMLElement>('[data-testid="teach-capture-overlay"]')!;
  overlay.setPointerCapture = vi.fn();
  await act(async () => {
    overlay.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
  });
  await press("b");

  expect(keys()).toEqual(["a", "b"]);
});
