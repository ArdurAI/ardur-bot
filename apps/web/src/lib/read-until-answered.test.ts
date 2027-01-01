// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readUntilAnswered } from "./read-until-answered";

const lostConnection = () => new TypeError("Failed to fetch");
let visibility: DocumentVisibilityState;

beforeEach(() => {
  visibility = "visible";
  vi.useFakeTimers();
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("asks until an answer arrives, and then no more", async () => {
  const read = vi.fn().mockRejectedValueOnce(lostConnection()).mockResolvedValue("tea");
  const take = vi.fn();
  const lost = vi.fn();
  readUntilAnswered(read, take, lost);
  await vi.advanceTimersByTimeAsync(0);
  expect(lost).toHaveBeenCalledTimes(1);
  expect(take).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(take).toHaveBeenCalledWith("tea");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("waits while the page is hidden", async () => {
  const read = vi.fn().mockRejectedValueOnce(lostConnection()).mockResolvedValue("tea");
  readUntilAnswered(read, vi.fn());
  visibility = "hidden";
  await vi.advanceTimersByTimeAsync(20_000);
  expect(read).toHaveBeenCalledTimes(1);
  visibility = "visible";
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not ask again after a refusal or a stop", async () => {
  const refused = Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" });
  const read = vi.fn().mockRejectedValue(refused);
  readUntilAnswered(read, vi.fn());
  await vi.advanceTimersByTimeAsync(20_000);
  expect(read).toHaveBeenCalledTimes(1);

  const next = vi.fn().mockRejectedValue(lostConnection());
  const stop = readUntilAnswered(next, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  stop();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(next).toHaveBeenCalledTimes(1);
});
