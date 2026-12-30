// @vitest-environment jsdom
import type { TaughtSkill } from "@ardurbot/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TeachInputQueue } from "./TeachCaptureOverlay";
import { emptyTeachInputQueue, settleTeachInput, TeachCaptureOverlay } from "./TeachCaptureOverlay";

const input = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock("../../lib/rpc", () => ({ rpc: { computer: { input } } }));

let container: HTMLDivElement;
let menu: HTMLButtonElement;
let root: Root;
let inputQueueRef: { current: TeachInputQueue };
beforeEach(() => {
  input.mockClear();
  inputQueueRef = { current: emptyTeachInputQueue() };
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
          inputQueueRef={inputQueueRef}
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
        inputQueueRef={inputQueueRef}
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
        inputQueueRef={inputQueueRef}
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
  const stop = settleTeachInput(inputQueueRef).then(() => {
    settled = true;
  });
  await act(async () => {});
  expect(keys()).toEqual(["a"]);
  expect(settled).toBe(false);

  arrive();
  await stop;
  expect(keys()).toEqual(["a", "b"]);
});

it("does not carry an input that never arrives into the next recording", async () => {
  const show = (id: string) =>
    act(async () =>
      root.render(
        <TeachCaptureOverlay
          botId="bot"
          skill={{ id, status: "recording" } as TaughtSkill}
          enabled
          inputQueueRef={inputQueueRef}
        />,
      ),
    );
  let arrive = () => {};
  vi.useFakeTimers();
  try {
    await show("first");
    input.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          arrive = () => resolve({ ok: true });
        }),
    );
    await press("a");
    await press("b");
    const stop = settleTeachInput(inputQueueRef);
    await vi.advanceTimersByTimeAsync(5_000);
    await stop;
  } finally {
    vi.useRealTimers();
  }

  await show("second");
  await press("c");
  await act(async () => arrive());
  expect(keys()).toEqual(["a", "c"]);
});

it("keeps waiting while inputs arrive slowly, and leaves a newer recording alone", async () => {
  vi.useFakeTimers();
  try {
    const slow = emptyTeachInputQueue("first");
    inputQueueRef.current = slow;
    for (let n = 0; n < 4; n++) {
      slow.sent = slow.sent
        .then(() => new Promise<void>((resolve) => setTimeout(resolve, 3_000)))
        .then(() => slow.onProgress?.());
    }
    let settled = false;
    const stop = settleTeachInput(inputQueueRef).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(settled).toBe(false);

    const newer = emptyTeachInputQueue("second");
    inputQueueRef.current = newer;
    await vi.advanceTimersByTimeAsync(1_000);
    await stop;
    expect(inputQueueRef.current).toBe(newer);
  } finally {
    vi.useRealTimers();
  }
});
