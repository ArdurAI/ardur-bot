import type { JobPublisher } from "@ardurbot/adapter-kit";
import { getLogger } from "@ardurbot/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueLearningInsights } from "./learning-queue.js";

const identity = { spaceId: "space", userId: "user" };
const insights = {
  name: "learning.insights",
  payload: identity,
  replaceKey: "learning.insights:space:user",
};

function fixture() {
  const jobs = {
    enqueue: vi.fn<JobPublisher["enqueue"]>().mockResolvedValue(undefined),
    cancel: vi.fn<JobPublisher["cancel"]>(),
    close: vi.fn<JobPublisher["close"]>(),
  };
  const logged = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
  const job = { ...insights, preserveRunAt: true, availableAt: new Date(Date.now() + 15 * 60_000) };
  return { jobs, logged, job };
}

describe("enqueueLearningInsights", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("leaves no retry behind when the first publish succeeds", async () => {
    const { jobs, job } = fixture();
    await expect(enqueueLearningInsights({ jobs }, identity)).resolves.toBeUndefined();
    expect(jobs.enqueue).toHaveBeenCalledExactlyOnceWith(job);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects immediately and retries at 250 ms without restarting the debounce", async () => {
    const { jobs, logged, job } = fixture();
    const error = new Error("publish failed");
    jobs.enqueue.mockRejectedValueOnce(error);

    await expect(enqueueLearningInsights({ jobs }, identity)).rejects.toBe(error);
    expect(jobs.enqueue).toHaveBeenCalledExactlyOnceWith(job);
    await vi.advanceTimersByTimeAsync(249);
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(jobs.enqueue.mock.calls).toEqual([[job], [job]]);
    expect(logged).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops after two retries and logs only the last failure", async () => {
    const { jobs, logged, job } = fixture();
    const first = new Error("initial failure");
    const last = new Error("still unavailable");
    jobs.enqueue.mockRejectedValueOnce(first).mockRejectedValue(last);

    await expect(enqueueLearningInsights({ jobs }, identity)).rejects.toBe(first);
    await vi.advanceTimersByTimeAsync(250);
    expect(jobs.enqueue).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(jobs.enqueue).toHaveBeenCalledTimes(2);
    expect(logged).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(jobs.enqueue.mock.calls).toEqual([[job], [job], [job]]);
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      "learning.insights enqueue retries exhausted",
      last,
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries an immediate pass as immediate so a clear is not left behind a pending debounce", async () => {
    const { jobs } = fixture();
    const error = new Error("publish failed");
    jobs.enqueue.mockRejectedValueOnce(error);

    await expect(enqueueLearningInsights({ jobs }, identity, { immediate: true })).rejects.toBe(
      error,
    );
    expect(jobs.enqueue).toHaveBeenCalledExactlyOnceWith(insights);
    await vi.advanceTimersByTimeAsync(250);
    expect(jobs.enqueue.mock.calls).toEqual([[insights], [insights]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
