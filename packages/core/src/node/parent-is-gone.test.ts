import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stopWhenParentIsGone } from "./parent-is-gone.js";

function child(connected?: boolean) {
  return Object.assign(new EventEmitter(), { connected, exit: vi.fn() });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("stops when the app is gone, and ends a stop that hangs", () => {
  const service = child(true);
  const stop = vi.fn();
  stopWhenParentIsGone(stop, service);
  vi.advanceTimersByTime(600_000);
  expect(stop).not.toHaveBeenCalled();

  service.emit("disconnect");
  expect(stop).toHaveBeenCalledOnce();
  // A clean stop may wait a minute for the command of a bot.
  vi.advanceTimersByTime(80_000);
  expect(service.exit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect(service.exit).toHaveBeenCalledWith(1);
});

it("stops at once when the app was gone before the service listened", () => {
  const stop = vi.fn();
  stopWhenParentIsGone(stop, child(false));
  expect(stop).toHaveBeenCalledOnce();
});

it("lets a service without an app run", () => {
  const stop = vi.fn();
  stopWhenParentIsGone(stop, child());
  vi.advanceTimersByTime(600_000);
  expect(stop).not.toHaveBeenCalled();
});
