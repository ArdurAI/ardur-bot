import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForDatabase } from "./database-wait.js";

describe("waiting for the database", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const database = (...answers: boolean[]) => ({
    $queryRaw: vi.fn(async () => {
      if (answers.shift() === false) throw new Error("away");
      return [];
    }),
  });
  const started = (prisma: ReturnType<typeof database>, signal?: AbortSignal) => {
    const state = { done: false };
    void waitForDatabase(prisma as never, { timeoutMs: 10_000, signal }).then(() => {
      state.done = true;
    });
    return state;
  };

  it("returns at the first answer", async () => {
    const prisma = database(false, false, true);
    const wait = started(prisma);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wait.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wait.done).toBe(true);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
  });

  it("gives up when the time is over", async () => {
    const wait = started(database(...Array<boolean>(20).fill(false)));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(wait.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wait.done).toBe(true);
  });

  it("gives up at once when the worker stops", async () => {
    const stop = new AbortController();
    const wait = started(database(...Array<boolean>(20).fill(false)), stop.signal);
    await vi.advanceTimersByTimeAsync(500);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
