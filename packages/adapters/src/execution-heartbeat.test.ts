import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTION_TICK_MS,
  LEASE_WITHOUT_RENEWAL_MS,
  startExecutionHeartbeat,
} from "./execution-heartbeat.js";

afterEach(() => vi.useRealTimers());
describe("execution heartbeat", () => {
  it("coalesces 61 old timer callbacks into 12 per active minute, retaining minute renewals", async () => {
    vi.useFakeTimers();
    const checkStop = vi.fn(async () => {});
    const renew = vi.fn(async () => {});
    const stop = startExecutionHeartbeat({ checkStop, renew, onFailure: vi.fn() });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checkStop).toHaveBeenCalledTimes(12);
    expect(renew).toHaveBeenCalledOnce();
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checkStop).toHaveBeenCalledTimes(12);
  });
  it("does not overlap slow checks and fails closed on database failure", async () => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    const checkStop = vi.fn(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
    );
    const onFailure = vi.fn();
    const stop = startExecutionHeartbeat({ checkStop, renew: vi.fn(async () => {}), onFailure });
    await vi.advanceTimersByTimeAsync(EXECUTION_TICK_MS * 4);
    expect(checkStop).toHaveBeenCalledOnce();
    reject(new Error("Unavailable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
  it("keeps a turn through a short outage and ends it before its hold runs out", async () => {
    vi.useFakeTimers();
    const away = Object.assign(new Error("Can't reach database server"), { code: "P1001" });
    let reachable = false;
    const query = async () => {
      if (!reachable) throw away;
    };
    const renew = vi.fn(query);
    const onFailure = vi.fn();
    const stop = startExecutionHeartbeat({ checkStop: query, renew, onFailure });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(onFailure).not.toHaveBeenCalled();
    reachable = true;
    await vi.advanceTimersByTimeAsync(EXECUTION_TICK_MS);
    expect(await renew.mock.results.at(-1)!.value).toBeUndefined();

    reachable = false;
    await vi.advanceTimersByTimeAsync(LEASE_WITHOUT_RENEWAL_MS - EXECUTION_TICK_MS);
    expect(onFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(EXECUTION_TICK_MS);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ databaseLost: true });
    stop();
  });
  it("ends a turn whose checks hang before its hold runs out", async () => {
    vi.useFakeTimers();
    const onFailure = vi.fn();
    const stop = startExecutionHeartbeat({
      checkStop: () => new Promise(() => {}),
      renew: vi.fn(async () => {}),
      onFailure,
    });
    await vi.advanceTimersByTimeAsync(LEASE_WITHOUT_RENEWAL_MS - EXECUTION_TICK_MS);
    expect(onFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(EXECUTION_TICK_MS * 3);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ databaseLost: true });
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
  it("checks cancellation within one tick and suppresses callbacks after cleanup", async () => {
    vi.useFakeTimers();
    const aborted = vi.fn();
    const stop = startExecutionHeartbeat({
      checkStop: async () => {
        aborted();
      },
      renew: async () => {},
      onFailure: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(EXECUTION_TICK_MS);
    expect(aborted).toHaveBeenCalledOnce();
    stop();
    await vi.advanceTimersByTimeAsync(EXECUTION_TICK_MS);
    expect(aborted).toHaveBeenCalledOnce();
  });
});
