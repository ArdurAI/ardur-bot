import type { BackgroundJobHandlers } from "@ardurbot/adapter-kit";
import { historyCompactJob } from "@ardurbot/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryJobQueue } from "./wakeup.js";

function handlers(): BackgroundJobHandlers {
  return {
    "board.run": vi.fn(async () => undefined),
    "briefs.maintain": async () => undefined,
    "learning.curate": async () => undefined,
    "learning.insights": async () => undefined,
    "learning.review": async () => undefined,
    "memory.git-push": async () => undefined,
    "memory.deliver": async () => undefined,
    "run.continue": vi.fn(async () => undefined),
    "evidence.seal": vi.fn(async () => undefined),
    "routine.wakeup": vi.fn(async () => undefined),
    "computer.update": vi.fn(async () => undefined),
    "computer.sleep": vi.fn(async () => undefined),
    "computer.control-expire": vi.fn(async () => undefined),
    "skill.teaching-expire": vi.fn(async () => undefined),
    "history.compact": vi.fn(async () => undefined),
    "messaging.deliver": vi.fn(async () => undefined),
    "cloud_agent.poll": vi.fn(async () => undefined),
    "hermes.install": vi.fn(async () => undefined),
  };
}

describe("InMemoryJobQueue", () => {
  afterEach(() => vi.useRealTimers());

  it("serializes memory revisions across generations without blocking other documents", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: string[] = [];
    target["memory.deliver"] = async (job) => {
      seen.push(`${job.documentId}:${job.revision}`);
      if (job.documentId === "first" && job.revision === 1) await blocked;
    };
    await queue.start(target);
    for (const [documentId, revision, generation] of [
      ["first", 1, 1],
      ["first", 2, 2],
      ["second", 1, 1],
    ] as const) {
      await queue.enqueue({
        name: "memory.deliver",
        payload: {
          spaceId: "space",
          userId: "user",
          documentId,
          revision,
          generation,
        },
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["first:1", "second:1"]);
    release();
    await queue.close();
    expect(seen).toEqual(["first:1", "second:1", "first:2"]);
  });

  it("delivers delayed jobs", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "run-1" },
      availableAt: new Date(Date.now() + 1_000),
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(target["run.continue"]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(target["run.continue"]).toHaveBeenCalledWith({ runId: "run-1" });
    await queue.close();
  });

  it("replaces and cancels keyed jobs", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "old" },
      availableAt: new Date(Date.now() + 1_000),
      replaceKey: "computer.sleep:1",
    });
    await queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "new" },
      availableAt: new Date(Date.now() + 1_000),
      replaceKey: "computer.sleep:1",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["computer.sleep"]).toHaveBeenCalledTimes(1);
    expect(target["computer.sleep"]).toHaveBeenCalledWith({ computerId: "new" });

    await queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "cancelled" },
      availableAt: new Date(Date.now() + 1_000),
      replaceKey: "computer.sleep:2",
    });
    await queue.cancel("computer.sleep:2");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(target["computer.sleep"]).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it("fills an absent key once without changing its payload or deadline", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const pending = historyCompactJob("thread", "newer");
    const retry = historyCompactJob("thread", "older");
    await Promise.all([
      queue.enqueue({ ...pending, ifAbsent: true, availableAt: new Date(Date.now() + 1_000) }),
      queue.enqueue({ ...retry, ifAbsent: true }),
    ]);

    await vi.advanceTimersByTimeAsync(999);
    expect(target["history.compact"]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(target["history.compact"]).toHaveBeenCalledExactlyOnceWith(pending.payload);
    await queue.close();
  });

  it("keeps only the normal publish when a retry races its cancellation", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    const newer = historyCompactJob("thread", "newer");
    await Promise.all([
      queue.enqueue(newer),
      queue.enqueue({ ...historyCompactJob("thread", "older"), ifAbsent: true }),
    ]);

    await vi.runAllTimersAsync();
    expect(target["history.compact"]).toHaveBeenCalledExactlyOnceWith(newer.payload);
    await queue.close();
  });

  it("skips a retry while running but accepts a normal follow-up", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const job = historyCompactJob("thread", "newer");
    const retry = { ...historyCompactJob("thread", "older"), ifAbsent: true };
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const compact = vi
      .fn<BackgroundJobHandlers["history.compact"]>()
      .mockResolvedValue(undefined)
      .mockReturnValueOnce(running);
    await queue.start({ ...handlers(), "history.compact": compact });

    await queue.enqueue(job);
    await vi.advanceTimersByTimeAsync(0);
    expect(compact).toHaveBeenCalledOnce();
    await queue.enqueue(retry);
    expect(vi.getTimerCount()).toBe(0);
    await queue.enqueue(job);
    finish();
    await vi.runAllTimersAsync();
    expect(compact.mock.calls).toEqual([[job.payload], [job.payload]]);
    await queue.close();
  });

  it("releases the key after failure because memory has no retry queue", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const compact = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("failed"));
    await queue.start({ ...handlers(), "history.compact": compact });
    const job = historyCompactJob("thread", "newer");
    const retry = historyCompactJob("thread", "older");
    await queue.enqueue(job);
    await vi.runAllTimersAsync();
    await queue.enqueue({ ...retry, ifAbsent: true });
    await vi.runAllTimersAsync();
    expect(compact.mock.calls).toEqual([[job.payload], [retry.payload]]);
    await queue.close();
  });

  it.each(["paused", "closing"])("keeps a %s job's key through batch dispatch", async (state) => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const target = handlers();
    const retry = { ...historyCompactJob("thread", "older"), ifAbsent: true };
    const publishFromHandler = vi.fn(() => queue.enqueue(retry));
    target["run.continue"] = publishFromHandler;
    await queue.start(target);
    const pending = historyCompactJob("thread", "newer");
    await queue.enqueue({ name: "run.continue", payload: { runId: "first" } });
    await queue.enqueue(pending);
    if (state === "paused") {
      await queue.drain(100);
      await vi.advanceTimersByTimeAsync(0);
    }
    const closing = state === "closing" ? queue.close() : undefined;
    await queue.enqueue(retry);
    if (state === "paused") queue.resume();
    await (closing ?? queue.close());
    expect(publishFromHandler).toHaveResolvedTimes(1);
    expect(target["history.compact"]).toHaveBeenCalledExactlyOnceWith(pending.payload);
  });

  it("lets a later trigger join a pending debounced job instead of delaying it", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const insights = vi.fn(async () => undefined);
    await queue.start({ ...handlers(), "learning.insights": insights });
    const job = (payload: { spaceId: string; userId: string }) => ({
      name: "learning.insights" as const,
      payload,
      replaceKey: "learning.insights:space:user",
      preserveRunAt: true,
      availableAt: new Date(Date.now() + 1_000),
    });
    await queue.enqueue(job({ spaceId: "space", userId: "user" }));
    await vi.advanceTimersByTimeAsync(600);
    await queue.enqueue(job({ spaceId: "space", userId: "user" }));
    await vi.advanceTimersByTimeAsync(400);
    expect(insights).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(insights).toHaveBeenCalledTimes(1);
    await queue.enqueue(job({ spaceId: "space", userId: "user" }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(insights).toHaveBeenCalledTimes(2);
    await queue.close();
  });

  it("keeps an immediate job when a debounced one for the same key starts in the same tick", async () => {
    vi.useFakeTimers();
    const queue = new InMemoryJobQueue();
    const insights = vi.fn(async () => undefined);
    await queue.start({ ...handlers(), "learning.insights": insights });
    const immediate = {
      name: "learning.insights" as const,
      payload: { spaceId: "space", userId: "user" },
      replaceKey: "learning.insights:space:user",
    };
    await Promise.all([
      queue.enqueue(immediate),
      queue.enqueue({
        ...immediate,
        preserveRunAt: true,
        availableAt: new Date(Date.now() + 900_000),
      }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(insights).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it.each([
    ["stop", "stop"],
    ["close", "close"],
    ["stop", "close"],
    ["close", "stop"],
  ] as const)("waits for an active handler before %s/%s", async (first, second) => {
    const queue = new InMemoryJobQueue();
    let releaseHandler: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    let nestedEnqueueFailed = false;
    let delayedEnqueueFailed = false;
    let chainedEnqueueFailed = false;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const target = handlers();
    target["computer.sleep"] = vi.fn(async () => {
      try {
        await queue.enqueue({ name: "run.continue", payload: { runId: "chained-run" } });
      } catch {
        chainedEnqueueFailed = true;
      }
    });
    target["run.continue"] = vi.fn(async () => {
      markStarted();
      await new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      try {
        await queue.enqueue({
          name: "computer.sleep",
          payload: { computerId: "computer-1" },
          replaceKey: "keep-during-close",
        });
        await queue.enqueue({
          name: "computer.sleep",
          payload: { computerId: "cancelled-computer" },
          replaceKey: "cancel-during-close",
        });
        await queue.cancel("cancel-during-close");
      } catch {
        nestedEnqueueFailed = true;
      }
      try {
        await queue.enqueue({
          name: "routine.wakeup",
          payload: { routineId: "routine-1", scheduledFor: "2099-01-01T00:00:00.000Z" },
          availableAt: new Date("2099-01-01T00:00:00.000Z"),
        });
      } catch {
        delayedEnqueueFailed = true;
      }
    });
    await queue.start(target);
    await queue.enqueue({ name: "run.continue", payload: { runId: "run-1" } });
    await started;

    const closing = Promise.all([queue[first](), queue[second]()] as const);
    const closeState = await Promise.race([
      closing.then(() => "closed" as const),
      new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 5)),
    ]);
    releaseHandler();
    await closing;
    expect(closeState).toBe("waiting");
    expect(nestedEnqueueFailed).toBe(false);
    expect(delayedEnqueueFailed).toBe(false);
    expect(chainedEnqueueFailed).toBe(true);
    expect(target["computer.sleep"]).toHaveBeenCalledTimes(1);
    expect(target["run.continue"]).toHaveBeenCalledTimes(1);
    expect(target["routine.wakeup"]).not.toHaveBeenCalled();
    await queue.close();
  });

  it("rejects a keyed enqueue that resumes after close", async () => {
    const queue = new InMemoryJobQueue();
    let releaseCancel: () => void = () => undefined;
    let markCancelling: () => void = () => undefined;
    const cancelling = new Promise<void>((resolve) => {
      markCancelling = resolve;
    });
    vi.spyOn(queue, "cancel").mockImplementationOnce(async () => {
      markCancelling();
      await new Promise<void>((resolve) => {
        releaseCancel = resolve;
      });
    });

    const enqueue = queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "computer-1" },
      replaceKey: "computer:computer-1",
    });
    await cancelling;
    await queue.close();
    releaseCancel();

    await expect(enqueue).rejects.toThrow("Background job publisher is closed");
  });

  it("rejects a keyed enqueue that resumes after stop", async () => {
    const queue = new InMemoryJobQueue();
    await queue.start(handlers());
    let releaseCancel: () => void = () => undefined;
    let markCancelling: () => void = () => undefined;
    const cancelling = new Promise<void>((resolve) => {
      markCancelling = resolve;
    });
    vi.spyOn(queue, "cancel").mockImplementationOnce(async () => {
      markCancelling();
      await new Promise<void>((resolve) => {
        releaseCancel = resolve;
      });
    });

    const enqueue = queue.enqueue({
      name: "computer.sleep",
      payload: { computerId: "computer-1" },
      replaceKey: "computer:computer-1",
    });
    await cancelling;
    await queue.stop();
    releaseCancel();

    await expect(enqueue).rejects.toThrow("Background job publisher is stopped");
  });

  it("drains an accepted immediate timer during close", async () => {
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);

    await queue.enqueue({ name: "computer.sleep", payload: { computerId: "computer-1" } });
    await queue.close();

    expect(target["computer.sleep"]).toHaveBeenCalledOnce();
  });

  it("rejects jobs after stop until the worker restarts", async () => {
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await queue.stop();

    await expect(
      queue.enqueue({ name: "computer.sleep", payload: { computerId: "computer-1" } }),
    ).rejects.toThrow("Background job publisher is stopped");

    await queue.start(target);
    await queue.enqueue({ name: "computer.sleep", payload: { computerId: "computer-1" } });
    await queue.close();
    expect(target["computer.sleep"]).toHaveBeenCalledOnce();
  });

  it("unwraps correlation envelopes and restores request traces", async () => {
    const { createLogger, createTestSink, installLogger, runWithLogContext } = await import(
      "@ardurbot/logging"
    );
    const sink = createTestSink();
    installLogger(createLogger({ service: "ardurbot-worker", sinks: [sink] }));
    const queue = new InMemoryJobQueue();
    const target = handlers();
    await queue.start(target);
    await runWithLogContext(
      { "trace.id": "a".repeat(32), "span.id": "b".repeat(16), "request.id": "req-1" },
      async () => {
        await queue.enqueue({ name: "run.continue", payload: { runId: "run-traced" } });
      },
    );
    await queue.close();
    expect(target["run.continue"]).toHaveBeenCalledWith({ runId: "run-traced" });
    expect(sink.events.some((event) => event.message === "job.completed")).toBe(true);
    expect(
      sink.events.some(
        (event) => event["trace.id"] === "a".repeat(32) && event["run.id"] === "run-traced",
      ),
    ).toBe(true);
  });

  it("keeps wrapped payloads readable by workers that do not unwrap envelopes", async () => {
    const { wrapJobPayload } = await import("@ardurbot/logging");
    const { parseBackgroundJob } = await import("@ardurbot/adapter-kit");
    const wrapped = wrapJobPayload(
      { runId: "run-rollback" },
      { jobId: "job-1", traceId: "a".repeat(32) },
    );
    expect(parseBackgroundJob("run.continue", wrapped)).toEqual({
      name: "run.continue",
      payload: { runId: "run-rollback" },
    });
  });
});

it("bounds an in-memory drain and keeps new work waiting until admission reopens", async () => {
  const queue = new InMemoryJobQueue();
  let finish!: () => void;
  const active = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const handler = vi.fn(async ({ runId }: { runId: string }) => {
    if (runId === "active") await active;
  });
  await queue.start({ "run.continue": handler } as unknown as BackgroundJobHandlers);
  await queue.enqueue({ name: "run.continue", payload: { runId: "active" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(await queue.drain(1)).toBe(false);
  await queue.enqueue({ name: "run.continue", payload: { runId: "new" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(handler).toHaveBeenCalledOnce();
  queue.resume();
  finish();
  await queue.close();
  expect(handler).toHaveBeenCalledTimes(2);
});
