import type { BackgroundJobHandlers } from "@ardurbot/adapter-kit";
import type { Runner } from "graphile-worker";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn());
const makeWorkerUtils = vi.hoisted(() => vi.fn());

vi.mock("graphile-worker", () => ({
  run: (...args: unknown[]) => run(...args),
  makeWorkerUtils,
}));

import {
  databaseCapacityBackoffMs,
  GraphileJobPublisher,
  GraphileJobWorkerHost,
} from "./wakeup.js";

it("puts all revisions and generations of one document in the same Graphile queue", async () => {
  const addJob = vi.fn();
  makeWorkerUtils.mockResolvedValueOnce({ addJob, release: vi.fn() });
  const publisher = new GraphileJobPublisher({} as Pool);
  for (const generation of [1, 2])
    await publisher.enqueue({
      name: "memory.deliver",
      payload: {
        spaceId: "space",
        userId: "user",
        documentId: "doc",
        revision: generation,
        generation,
      },
    });
  expect(addJob).toHaveBeenCalledTimes(2);
  for (const call of addJob.mock.calls)
    expect(call[2]).toMatchObject({ queueName: "memory.document:space:doc" });
  await publisher.close();
});

it("queues jobs again after the first connection failed", async () => {
  const addJob = vi.fn();
  makeWorkerUtils.mockReset();
  makeWorkerUtils
    .mockRejectedValueOnce(new Error("database is away"))
    .mockResolvedValueOnce({ addJob, release: vi.fn() });
  const publisher = new GraphileJobPublisher({} as Pool);
  const job = { name: "run.continue" as const, payload: { runId: "run" } };

  await expect(publisher.enqueue(job)).rejects.toThrow("database is away");
  await publisher.enqueue(job);
  await publisher.enqueue(job);

  expect(addJob).toHaveBeenCalledTimes(2);
  expect(makeWorkerUtils).toHaveBeenCalledTimes(2);
  await publisher.close();
});

it("replaces waiting Git pushes per space and serializes their execution", async () => {
  const addJob = vi.fn(async () => undefined);
  makeWorkerUtils.mockResolvedValueOnce({ addJob, release: vi.fn() });
  const publisher = new GraphileJobPublisher({} as Pool);
  await publisher.enqueue({
    name: "memory.git-push",
    payload: { spaceId: "space", userId: "member", generation: 3 },
    replaceKey: "memory.git-push:space",
  });
  expect(addJob).toHaveBeenCalledWith(
    "memory.git-push",
    expect.anything(),
    expect.objectContaining({
      jobKey: "memory.git-push:space",
      jobKeyMode: "replace",
      queueName: "memory.git:space",
    }),
  );
  await publisher.close();
});

it("debounces insight passes by keeping a pending job's run time", async () => {
  const addJob = vi.fn(async () => undefined);
  makeWorkerUtils.mockResolvedValueOnce({ addJob, release: vi.fn() });
  const publisher = new GraphileJobPublisher({} as Pool);
  const runAt = new Date(Date.now() + 900_000);
  await publisher.enqueue({
    name: "learning.insights",
    payload: { spaceId: "space", userId: "user" },
    replaceKey: "learning.insights:space:user",
    preserveRunAt: true,
    availableAt: runAt,
  });
  expect(addJob).toHaveBeenCalledWith(
    "learning.insights",
    expect.anything(),
    expect.objectContaining({
      jobKey: "learning.insights:space:user",
      jobKeyMode: "preserve_run_at",
      runAt,
    }),
  );
  await publisher.close();
});

it("uses atomic deduplication only with a key, even when preserving the run time", async () => {
  const addJob = vi.fn();
  makeWorkerUtils.mockResolvedValueOnce({ addJob, release: vi.fn() });
  const publisher = new GraphileJobPublisher({} as Pool);
  const job = {
    name: "history.compact" as const,
    payload: { threadId: "thread", sourceRunId: "run" },
    preserveRunAt: true,
    ifAbsent: true,
  };
  await publisher.enqueue({ ...job, replaceKey: "history.compact:thread" });
  await publisher.enqueue(job);
  expect(addJob.mock.calls[0]![2]).toMatchObject({
    jobKey: "history.compact:thread",
    jobKeyMode: "unsafe_dedupe",
  });
  expect(addJob.mock.calls[1]![2]).not.toHaveProperty("jobKeyMode");
  await publisher.close();
});

it("runs an import request once because its answer has already been delivered", async () => {
  const addJob = vi.fn(async () => undefined);
  makeWorkerUtils.mockResolvedValueOnce({ addJob, release: vi.fn() });
  const publisher = new GraphileJobPublisher({} as Pool);
  await publisher.enqueue({
    name: "local-import.run",
    payload: {
      requestId: "00000000-0000-4000-8000-00000000aaaa",
      spaceId: "space",
      userId: "owner",
      action: { action: "scan" },
    },
    replaceKey: "local-import:request",
  });
  expect(addJob).toHaveBeenCalledWith(
    "local-import.run",
    expect.anything(),
    expect.objectContaining({ jobKey: "local-import:request", maxAttempts: 1 }),
  );
  await publisher.close();
});

it("runs a Hermes install once and replaces a waiting one", async () => {
  const addJob = vi.fn(async () => undefined);
  makeWorkerUtils.mockResolvedValueOnce({ addJob, release: vi.fn() });
  const publisher = new GraphileJobPublisher({} as Pool);
  await publisher.enqueue({
    name: "hermes.install",
    payload: {},
    replaceKey: "hermes.install",
  });
  expect(addJob).toHaveBeenCalledWith(
    "hermes.install",
    expect.anything(),
    expect.objectContaining({
      jobKey: "hermes.install",
      jobKeyMode: "replace",
      maxAttempts: 1,
    }),
  );
  await publisher.close();
});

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

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function mockRunner() {
  const life = deferred();
  // Keep a rejection handler so Node does not treat the mock lifecycle as an
  // unexpected unhandledRejection before the host attaches supervise().
  life.promise.catch(() => undefined);
  const runner = {
    promise: life.promise,
    stop: vi.fn(async () => {
      life.resolve();
    }),
    kill: vi.fn(async () => undefined),
    addJob: vi.fn(),
    events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
  } as unknown as Runner;
  return {
    runner,
    rejectLife: (error: unknown) => life.reject(error),
  };
}

const tooMany = Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
const away = Object.assign(new Error("getaddrinfo ENOTFOUND postgres"), { code: "ENOTFOUND" });

describe("databaseCapacityBackoffMs", () => {
  it("matches the worker startup backoff curve", () => {
    expect(databaseCapacityBackoffMs(0)).toBe(200);
    expect(databaseCapacityBackoffMs(3)).toBe(1_600);
    expect(databaseCapacityBackoffMs(8)).toBe(30_000);
    expect(databaseCapacityBackoffMs(20)).toBe(30_000);
  });
});

describe("GraphileJobWorkerHost runner lifecycle", () => {
  afterEach(() => {
    run.mockReset();
  });

  it("keeps import, brief and learning schedules together and strips cron metadata from imports", async () => {
    const first = mockRunner();
    run.mockResolvedValueOnce(first.runner);
    const refresh = vi.fn(async () => undefined);
    const host = new GraphileJobWorkerHost({} as Pool, { sleep: async () => undefined });
    try {
      await host.start({ ...handlers(), "local-import.refresh": refresh });
      const { taskList, crontab } = run.mock.calls[0]![0] as {
        taskList: Record<string, (payload: unknown) => Promise<void>>;
        crontab: string;
      };
      expect(crontab.split("\n")).toEqual([
        "0 3 * * 1 learning_curate ?id=learningCurator&fill=1w",
        "30 4 * * * learning_insights ?id=learningInsights&fill=1d",
        "0 * * * * local_import_refresh ?id=localImport&fill=1h",
        "*/10 * * * * briefs_maintain ?id=briefMaintenance",
      ]);
      await taskList.local_import_refresh!({
        _cron: { ts: "2026-09-25T12:00:00.000Z", backfilled: false },
      });
      expect(refresh.mock.calls).toEqual([[{}]]);
      await expect(taskList.local_import_refresh!({ spaceId: "space" })).rejects.toThrow(/spaceId/);
    } finally {
      await host.stop();
    }
  });

  it("leaves the stop signal to the worker", async () => {
    run.mockResolvedValueOnce(mockRunner().runner);
    const host = new GraphileJobWorkerHost({} as Pool, { sleep: async () => undefined });
    await host.start(handlers());
    expect(run.mock.calls[0]![0]).toMatchObject({ noHandleSignals: true });
    await host.stop();
  });

  it("strips Graphile's cron marker before strict payload validation", async () => {
    const first = mockRunner();
    run.mockResolvedValueOnce(first.runner);
    const maintain = vi.fn(async () => undefined);
    const host = new GraphileJobWorkerHost({} as Pool, { sleep: async () => undefined });
    await host.start({ ...handlers(), "briefs.maintain": maintain });
    const { taskList } = run.mock.calls[0]![0] as {
      taskList: Record<string, (payload: unknown) => Promise<void>>;
    };
    await taskList.briefs_maintain!({
      _cron: { ts: "2026-09-25T02:30:00.000Z", backfilled: false },
    });
    await taskList.briefs_maintain!({ runId: "run-1", _cron: { ts: "2026-09-25T02:40:00.000Z" } });
    expect(maintain.mock.calls).toEqual([[{}], [{ runId: "run-1" }]]);
    await expect(
      taskList["briefs.maintain"]!({ runId: "run-1", spaceId: "space" }),
    ).rejects.toThrow(/spaceId/);
    await host.stop();
  });

  it("backs off then restarts when runner.promise rejects with 53300", async () => {
    const first = mockRunner();
    const second = mockRunner();
    run.mockResolvedValueOnce(first.runner).mockResolvedValueOnce(second.runner);
    const sleeps: number[] = [];
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await host.start(handlers());
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({
        crontab:
          "0 3 * * 1 learning_curate ?id=learningCurator&fill=1w\n30 4 * * * learning_insights ?id=learningInsights&fill=1d\n*/10 * * * * briefs_maintain ?id=briefMaintenance",
        taskList: expect.objectContaining({ learning_curate: expect.any(Function) }),
      }),
    );
    expect(run).toHaveBeenCalledTimes(1);

    first.rejectLife(tooMany);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(sleeps).toEqual([200]);

    await host.stop();
    expect(second.runner.stop).toHaveBeenCalled();
  });

  it("retries launch with escalating backoff when restart start hits 53300", async () => {
    const first = mockRunner();
    const recovered = mockRunner();
    run
      .mockResolvedValueOnce(first.runner)
      .mockRejectedValueOnce(tooMany)
      .mockResolvedValueOnce(recovered.runner);
    const sleeps: number[] = [];
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await host.start(handlers());
    first.rejectLife(tooMany);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    expect(sleeps).toEqual([200, 400]);

    await host.stop();
    expect(recovered.runner.stop).toHaveBeenCalled();
  });

  it("starts the runner again when the database was away", async () => {
    const first = mockRunner();
    const recovered = mockRunner();
    run
      .mockResolvedValueOnce(first.runner)
      .mockRejectedValueOnce(away)
      .mockResolvedValueOnce(recovered.runner);
    const host = new GraphileJobWorkerHost({} as Pool, { sleep: async () => undefined });

    await host.start(handlers());
    first.rejectLife(away);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));

    await host.stop();
    expect(recovered.runner.stop).toHaveBeenCalled();
  });

  /** The pool as the library gets it. */
  async function runnerPool(pool: object, sleep: (ms: number) => Promise<void>) {
    run.mockResolvedValueOnce(mockRunner().runner);
    const host = new GraphileJobWorkerHost(pool as Pool, { sleep });
    await host.start(handlers());
    return { host, pool: (run.mock.calls[0]![0] as { pgPool: Pool }).pgPool };
  }

  it("hands the library a connection once the database is back", async () => {
    const client = {};
    const connect = vi
      .fn()
      .mockRejectedValueOnce(away)
      .mockRejectedValueOnce(Object.assign(new Error("starting up"), { code: "57P03" }))
      .mockResolvedValueOnce(client);
    const sleeps: number[] = [];
    const { host, pool } = await runnerPool({ connect }, async (ms) => {
      sleeps.push(ms);
    });

    expect(await pool.connect()).toBe(client);
    expect(sleeps).toEqual([200, 400]);
    await host.stop();
  });

  it("passes other connection failures and the library's own listener through", async () => {
    const connect = vi.fn(async () => {
      throw tooMany;
    });
    const sleep = vi.fn(async () => undefined);
    const query = vi.fn(function (this: unknown) {
      return this;
    });
    const original = { connect, query };
    const { host, pool } = await runnerPool(original, sleep);

    await expect(pool.connect()).rejects.toBe(tooMany);
    expect(sleep).not.toHaveBeenCalled();
    expect(pool.query("select 1")).toBe(original);

    const listener = vi.fn();
    connect.mockResolvedValueOnce(undefined as never);
    pool.connect(listener);
    expect(connect).toHaveBeenLastCalledWith(listener);
    await host.stop();
  });

  it("gives up every wait for the database when the worker stops", async () => {
    const connect = vi.fn(async () => {
      throw away;
    });
    const sleep = vi.fn(() => new Promise<void>(() => undefined));
    const { host, pool } = await runnerPool({ connect }, sleep);
    const waits = [pool.connect(), pool.connect()];
    const ends = Promise.allSettled(waits);
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(2));

    await host.stop();
    expect((await ends).map((end) => end.status)).toEqual(["rejected", "rejected"]);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("does not restart when runner.promise rejects for a non-53300 error", async () => {
    const first = mockRunner();
    run.mockResolvedValueOnce(first.runner);
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: async () => undefined,
    });
    await host.start(handlers());
    const superviseTask = (host as unknown as { superviseTask: Promise<void> }).superviseTask;

    first.rejectLife(new Error("runner exploded"));
    await expect(superviseTask).rejects.toThrow("runner exploded");
    expect(run).toHaveBeenCalledTimes(1);

    await host.stop();
  });

  it("wakes a pending restart delay when stop is called", async () => {
    const first = mockRunner();
    run.mockResolvedValueOnce(first.runner);
    const sleepStarted = deferred();
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: () => {
        sleepStarted.resolve();
        return new Promise(() => undefined);
      },
    });
    await host.start(handlers());
    first.rejectLife(tooMany);
    await sleepStarted.promise;

    await host.stop();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

it("closes Graphile admission while draining and reopens it when the restart is cancelled", async () => {
  let finish!: () => void;
  const job = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const handler = vi.fn(() => job);
  let stopped!: () => void;
  const runner = {
    promise: new Promise<void>((resolve) => {
      stopped = resolve;
    }),
    stop: vi.fn(async () => {
      stopped();
    }),
  };
  run.mockResolvedValueOnce(runner);
  const host = new GraphileJobWorkerHost({} as Pool);
  await host.start({ "run.continue": handler } as unknown as BackgroundJobHandlers);
  const task = run.mock.calls.at(-1)![0].taskList["run.continue"];
  const active = task({ runId: "active" });
  expect(await host.drain(1)).toBe(false);
  await expect(task({ runId: "new" })).rejects.toThrow("draining");
  expect(handler).toHaveBeenCalledOnce();
  host.resume();
  finish();
  await active;
  await task({ runId: "new" });
  expect(handler).toHaveBeenCalledTimes(2);
  await host.stop();
});
