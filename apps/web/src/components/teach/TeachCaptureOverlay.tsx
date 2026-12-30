import type { TaughtSkill } from "@ardurbot/contracts";
import { DEFAULT_COMPUTER_SCREEN, mapTeachPointer, teachCaptureKey } from "@ardurbot/core";
import type { RefObject } from "react";
import { useEffect, useRef } from "react";
import { rpc } from "../../lib/rpc";

/** Longest wait for a single input that is still on its way when a recording is stopped. */
const STUCK_INPUT_LIMIT_MS = 5_000;

/** Inputs of one recording, sent one after the other. */
export interface TeachInputQueue {
  recordingId: string | null;
  sent: Promise<void>;
  /** Called each time one more input is through. */
  onProgress?: () => void;
}

export function emptyTeachInputQueue(recordingId: string | null = null): TeachInputQueue {
  return { recordingId, sent: Promise.resolve() };
}

/**
 * Waits until every input made so far is recorded, so stopping does not lose the last ones. Only
 * an input that is stuck ends the wait early. What is left then is dropped, so it cannot hold up
 * or enter a later recording.
 */
export async function settleTeachInput(queueRef: RefObject<TeachInputQueue>): Promise<void> {
  const queue = queueRef.current;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = new Promise<void>((resolve) => {
    queue.onProgress = () => {
      clearTimeout(timer);
      timer = setTimeout(resolve, STUCK_INPUT_LIMIT_MS);
    };
    queue.onProgress();
  });
  await Promise.race([queue.sent, stuck]);
  queue.onProgress = undefined;
  clearTimeout(timer);
  // Another recording may have started in the meantime; its inputs stay.
  if (queueRef.current === queue) queueRef.current = emptyTeachInputQueue(queue.recordingId);
}

export function TeachCaptureOverlay({
  botId,
  skill,
  enabled,
  screenWidth,
  screenHeight,
  inputQueueRef,
  label,
  onLeave,
}: {
  botId: string;
  skill: TaughtSkill | null;
  enabled: boolean;
  screenWidth?: number;
  screenHeight?: number;
  /** Kept by the page, because the button that ends the recording waits for it. */
  inputQueueRef: RefObject<TeachInputQueue>;
  label?: string;
  /** Shift+Tab: every other key belongs to the demo, so this is the way out without a mouse. */
  onLeave?: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;
  // Every refresh of the chat brings a new skill object. Only a new recording may take the focus.
  const recordingId = enabled && skill?.status === "recording" ? skill.id : null;
  const width = screenWidth ?? DEFAULT_COMPUTER_SCREEN.width;
  const height = screenHeight ?? DEFAULT_COMPUTER_SCREEN.height;

  useEffect(() => {
    if (!recordingId) return;
    const overlay = rootRef.current;
    if (!overlay) return;
    const target: HTMLDivElement = overlay;
    if (inputQueueRef.current.recordingId !== recordingId) {
      inputQueueRef.current = emptyTeachInputQueue(recordingId);
    }

    // The focus would otherwise stay on a page control, often one hidden behind this window, and
    // typed keys would go there. The menu that started the recording gives the focus back while
    // it closes, so take it again once that is done.
    const takeFocus = () => target.focus({ preventScroll: true });
    takeFocus();
    const refocus = requestAnimationFrame(takeFocus);

    function enqueueInput(task: () => Promise<void>) {
      const queue = inputQueueRef.current;
      queue.sent = queue.sent
        .then(() => (inputQueueRef.current === queue ? task() : undefined))
        .catch(() => undefined)
        .then(() => queue.onProgress?.());
    }

    function pointerAt(event: PointerEvent) {
      return mapTeachPointer(event.clientX, event.clientY, target.getBoundingClientRect(), {
        width,
        height,
      });
    }

    async function sendPointer(
      type: "move" | "down" | "up" | "click",
      x: number,
      y: number,
      button: "left" | "right" = "left",
    ) {
      await rpc.computer.input({
        botId,
        kind: "pointer",
        payload: { x, y, button, type },
      });
    }

    async function sendKey(key: string) {
      await rpc.computer.input({ botId, kind: "key", payload: { key } });
    }

    async function sendScroll(direction: "up" | "down", amount: number) {
      await rpc.computer.input({
        botId,
        kind: "scroll",
        payload: { direction, amount },
      });
    }

    function buttonFor(event: PointerEvent): "left" | "right" {
      return event.button === 2 ? "right" : "left";
    }

    function onPointerDown(event: PointerEvent) {
      event.preventDefault();
      takeFocus();
      target.setPointerCapture(event.pointerId);
      const { x, y } = pointerAt(event);
      enqueueInput(() => sendPointer("down", x, y, buttonFor(event)));
    }

    // Each input is one request, one recording write and one sandbox action, so a raw pointer
    // stream would queue faster than it drains. Keep only the newest position and send it once
    // the previous one has landed.
    let pendingMove: { x: number; y: number; button: "left" | "right" } | null = null;
    let movingIn: TeachInputQueue | null = null;

    function pumpMove() {
      // A queue that was replaced never runs its waiting move, so it does not count.
      if (movingIn === inputQueueRef.current || !pendingMove) return;
      const move = pendingMove;
      pendingMove = null;
      movingIn = inputQueueRef.current;
      enqueueInput(async () => {
        try {
          await sendPointer("move", move.x, move.y, move.button);
        } finally {
          movingIn = null;
          pumpMove();
        }
      });
    }

    function onPointerMove(event: PointerEvent) {
      if (!event.buttons) return;
      event.preventDefault();
      const { x, y } = pointerAt(event);
      pendingMove = { x, y, button: event.buttons === 2 ? "right" : "left" };
      pumpMove();
    }

    function onPointerUp(event: PointerEvent) {
      event.preventDefault();
      if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
      const { x, y } = pointerAt(event);
      const button = buttonFor(event);
      const dragged = pendingMove !== null;
      pendingMove = null;
      // The final position has to reach the sandbox before the release; dropped intermediate
      // moves are fine, a release at a stale position is not.
      if (dragged) enqueueInput(() => sendPointer("move", x, y, button));
      enqueueInput(() => sendPointer("up", x, y, button));
    }

    function onWheel(event: WheelEvent) {
      event.preventDefault();
      const direction = event.deltaY < 0 ? "up" : "down";
      const amount = Math.min(20, Math.max(1, Math.round(Math.abs(event.deltaY) / 80) || 1));
      enqueueInput(() => sendScroll(direction, amount));
    }

    function onKeyDown(event: KeyboardEvent) {
      // Keys aimed at page controls (the Stop teaching button, dialogs) must keep working;
      // only keystrokes with no other target belong to the demo.
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("button, input, textarea, select, a, [contenteditable]")
      ) {
        return;
      }
      if (event.key === "Tab" && event.shiftKey && leaveRef.current) {
        event.preventDefault();
        cancelAnimationFrame(refocus);
        leaveRef.current();
        return;
      }
      const key = teachCaptureKey(event.key, event);
      if (!key) return;
      event.preventDefault();
      enqueueInput(() => sendKey(key));
    }

    function onContextMenu(event: Event) {
      event.preventDefault();
    }

    target.addEventListener("pointerdown", onPointerDown);
    target.addEventListener("pointermove", onPointerMove);
    target.addEventListener("pointerup", onPointerUp);
    target.addEventListener("pointercancel", onPointerUp);
    target.addEventListener("wheel", onWheel, { passive: false });
    target.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(refocus);
      target.removeEventListener("pointerdown", onPointerDown);
      target.removeEventListener("pointermove", onPointerMove);
      target.removeEventListener("pointerup", onPointerUp);
      target.removeEventListener("pointercancel", onPointerUp);
      target.removeEventListener("wheel", onWheel);
      target.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [botId, height, inputQueueRef, recordingId, width]);

  if (!recordingId) return null;

  return (
    <div
      ref={rootRef}
      data-testid="teach-capture-overlay"
      data-teach-capture
      role="application"
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: It takes the keys of the demo, and Tab has to lead back to it.
      tabIndex={0}
      className="absolute inset-0 z-10 cursor-crosshair bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    />
  );
}
