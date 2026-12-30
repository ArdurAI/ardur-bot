// @vitest-environment jsdom
import type { TaughtSkill } from "@ardurbot/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { settlePendingInput, TeachCaptureOverlay } from "./TeachCaptureOverlay";

const input = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock("../../lib/rpc", () => ({ rpc: { computer: { input } } }));

let container: HTMLDivElement;
let menu: HTMLButtonElement;
let root: Root;
let pendingInputRef: { current: Promise<void> };
beforeEach(() => {
  input.mockClear();
  pendingInputRef = { current: Promise.resolve() };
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

it("leaves the focus alone when the chat refreshes, and Shift+Tab leaves the demo", async () => {
  const onLeave = vi.fn(() => menu.focus());
  const show = () =>
    act(async () =>
      root.render(
        <TeachCaptureOverlay
          botId="bot"
          skill={{ id: "skill", status: "recording" } as TaughtSkill}
          enabled
          pendingInputRef={pendingInputRef}
          onLeave={onLeave}
        />,
      ),
    );
  await show();
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
  });
  expect(onLeave).toHaveBeenCalledOnce();

  // The same recording arrives as a new object.
  await show();
  expect(document.activeElement).toBe(menu);
  expect(keys()).toEqual([]);
});

it("records typed keys although a page button had the focus", async () => {
  menu.focus();
  await act(async () =>
    root.render(
      <TeachCaptureOverlay
        botId="bot"
        skill={{ id: "skill", status: "recording" } as TaughtSkill}
        enabled
        pendingInputRef={pendingInputRef}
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

it("lets a stop wait for the keys that are still on their way", async () => {
  await act(async () =>
    root.render(
      <TeachCaptureOverlay
        botId="bot"
        skill={{ id: "skill", status: "recording" } as TaughtSkill}
        enabled
        pendingInputRef={pendingInputRef}
      />,
    ),
  );
  let arrive = () => {};
  input.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        arrive = () => resolve({ ok: true });
      }),
  );
  await press("a");
  await press("b");

  let settled = false;
  const stop = settlePendingInput(pendingInputRef.current).then(() => {
    settled = true;
  });
  await act(async () => {});
  expect(keys()).toEqual(["a"]);
  expect(settled).toBe(false);

  arrive();
  await stop;
  expect(keys()).toEqual(["a", "b"]);
});

it("stops after a few seconds when an input never arrives", async () => {
  vi.useFakeTimers();
  try {
    const stop = settlePendingInput(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(5_000);
    await stop;
  } finally {
    vi.useRealTimers();
  }
});
