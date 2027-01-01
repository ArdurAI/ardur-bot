import type { BackgroundJobHandlers } from "@ardurbot/adapter-kit";
import { hermesInstallJob, historyCompactJob } from "@ardurbot/adapter-kit";
import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GraphileJobPublisher, GraphileJobWorkerHost } from "./wakeup.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

let pool: Pool | undefined;
function testPool(): Pool {
  pool ??= new Pool({ connectionString: databaseUrl, max: 4 });
  return pool;
}
afterEach(async () => {
  await pool?.end();
  pool = undefined;
});

function handlers(overrides: Partial<BackgroundJobHandlers> = {}): BackgroundJobHandlers {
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
    ...overrides,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(assertion: () => void, timeoutMs = 10_000): Promise<void> {
  await vi.waitFor(assertion, { timeout: timeoutMs, interval: 25 });
}

async function readKeyedJob(key: string) {
  // Graphile's public jobs view omits the payload. Ignore revision and updated_at,
  // which even unsafe_dedupe updates on a conflict.
  const { rows } = await testPool().query(
    `select id, payload, run_at, attempts, max_attempts, last_error, locked_at, locked_by
     from graphile_worker._private_jobs where key = $1`,
    [key],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

describePostgres("Graphile background jobs (PostgreSQL contract)", () => {
  it("inserts an absent key and preserves the pending payload and run_at on conflict", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const thread = `contract:pending:${Date.now()}`;
    const pending = historyCompactJob(thread, "newer");
    const key = pending.replaceKey!;
    const availableAt = new Date(Date.now() + 60_000);
    try {
      await publisher.enqueue({ ...pending, availableAt, ifAbsent: true });
      const before = await readKeyedJob(key);
      expect(before).toMatchObject({ payload: pending.payload, run_at: availableAt, attempts: 0 });

      await publisher.enqueue({ ...historyCompactJob(thread, "older"), ifAbsent: true });
      expect(await readKeyedJob(key)).toEqual(before);
    } finally {
      await publisher.cancel(key);
      await publisher.close();
    }
  });

  it.each([
    ["finished", undefined],
    ["failed", "intentional failure"],
  ])("records a %s job after the database was away at its end", async (end, failure) => {
    const publisher = new GraphileJobPublisher(testPool());
    const workerPool = new Pool({ connectionString: databaseUrl, max: 4 });
    const host = new GraphileJobWorkerHost(workerPool, { concurrency: 1, pollInterval: 25 });
    const entered = deferred();
    const release = deferred();
    const job = historyCompactJob(`contract:away:${end}:${Date.now()}`, "run");
    const key = job.replaceKey!;
    const connect = workerPool.connect.bind(workerPool);
    let refused = 0;
    let away = false;
    // The pool's own query() and the library's listener pass a callback.
    workerPool.connect = ((callback?: (error: Error) => void) => {
      if (!away) return callback ? connect(callback as never) : connect();
      refused += 1;
      const error = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      return callback ? callback(error) : Promise.reject(error);
    }) as Pool["connect"];

    try {
      await host.start(
        handlers({
          "history.compact": async () => {
            entered.resolve();
            await release.promise;
            if (failure) throw new Error(failure);
          },
        }),
      );
      await publisher.enqueue(job);
      await entered.promise;
      away = true;
      release.resolve();
      await waitFor(() => expect(refused).toBeGreaterThan(1));
      expect((await readKeyedJob(key)).locked_at).not.toBeNull();

      away = false;
      await vi.waitFor(
        async () => {
          const { rows } = await testPool().query(
            "select last_error, locked_at from graphile_worker._private_jobs where key = $1",
            [key],
          );
          expect(rows).toEqual(failure ? [{ last_error: failure, locked_at: null }] : []);
        },
        { timeout: 10_000, interval: 25 },
      );
    } finally {
      away = false;
      release.resolve();
      await host.stop();
      await publisher.cancel(key);
      await publisher.close();
      await workerPool.end();
    }
  });

  it.each(["history.compact", "hermes.install"] as const)(
    "leaves a running and then failed %s job intact with ifAbsent",
    async (name) => {
      const publisher = new GraphileJobPublisher(testPool());
      const host = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
      const entered = deferred();
      const release = deferred();
      // The install has only one attempt, so its failure also covers an exhausted key.
      const job =
        name === "history.compact" ? historyCompactJob("thread", "run") : hermesInstallJob();
      const key = job.replaceKey!;
      const retry = { ...job, availableAt: new Date(Date.now() + 60_000), ifAbsent: true };
      const fail = async () => {
        entered.resolve();
        await release.promise;
        throw new Error("intentional failure");
      };

      try {
        await host.start(handlers({ [name]: fail }));
        await publisher.enqueue(job);
        await entered.promise;
        const running = await readKeyedJob(key);
        expect(running.locked_at).not.toBeNull();
        await publisher.enqueue(retry);
        expect(await readKeyedJob(key)).toEqual(running);

        release.resolve();
        // Graphile records failures asynchronously. Observe the unlocked row before
        // stopping the worker so the retry cannot run during the comparison.
        const failed = await vi.waitFor(
          async () => {
            const row = await readKeyedJob(key);
            expect(row).toMatchObject({
              locked_at: null,
              attempts: 1,
              last_error: "intentional failure",
            });
            return row;
          },
          { timeout: 10_000, interval: 25 },
        );
        await host.stop();
        expect(failed.attempts === failed.max_attempts).toBe(name === "hermes.install");
        await publisher.enqueue(retry);
        expect(await readKeyedJob(key)).toEqual(failed);
      } finally {
        release.resolve();
        await host.stop();
        await publisher.cancel(key);
        await publisher.close();
      }
    },
  );

  it("lets the next worker take a job that the stopping one did not finish", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const first = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    const next = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    const entered = deferred();
    const release = deferred();
    const taken = deferred();
    const job = historyCompactJob(`contract:unfinished:${Date.now()}`, "run");
    const key = job.replaceKey!;
    const unfinished = async () => {
      entered.resolve();
      await release.promise;
    };
    try {
      await first.start(handlers({ "history.compact": unfinished }));
      await publisher.enqueue(job);
      await entered.promise;
      const stopped = first.stop();
      expect((await readKeyedJob(key)).locked_by).not.toBeNull();
      await first.releaseUnfinishedJobs();
      expect(await readKeyedJob(key)).toMatchObject({ locked_at: null, locked_by: null });
      await next.start(handlers({ "history.compact": async () => taken.resolve() }));
      await taken.promise;
      release.resolve();
      await stopped;
    } finally {
      release.resolve();
      await first.stop();
      await next.stop();
      await publisher.cancel(key);
      await publisher.close();
    }
  });

  it("waits for an active handler during graceful shutdown", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const host = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    const entered = deferred();
    const release = deferred();
    let completed = false;
    const target = handlers({
      "run.continue": async () => {
        entered.resolve();
        await release.promise;
        completed = true;
      },
    });

    try {
      await host.start(target);
      await publisher.enqueue({ name: "run.continue", payload: { runId: "graceful-stop" } });
      await entered.promise;

      let stopped = false;
      const stopping = host.stop().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stopped).toBe(false);

      release.resolve();
      await stopping;
      expect(completed).toBe(true);
    } finally {
      release.resolve();
      await host.stop();
      await publisher.close();
    }
  });

  it("replaces a keyed delayed job without running the old payload or schedule", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const host = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    const received: string[] = [];
    const target = handlers({
      "computer.sleep": async ({ computerId }) => {
        received.push(computerId);
      },
    });
    const key = `contract:replacement:${Date.now()}`;

    try {
      await host.start(target);
      await publisher.enqueue({
        name: "computer.sleep",
        payload: { computerId: "old" },
        availableAt: new Date(Date.now() + 300),
        replaceKey: key,
      });
      await publisher.enqueue({
        name: "computer.sleep",
        payload: { computerId: "replacement" },
        availableAt: new Date(Date.now() + 800),
        replaceKey: key,
      });

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(received).toEqual([]);
      await waitFor(() => expect(received).toEqual(["replacement"]));
    } finally {
      await host.stop();
      await publisher.cancel(key).catch(() => undefined);
      await publisher.close();
    }
  });

  it("removes a keyed delayed job before a worker can run it", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const host = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    const target = handlers();
    const key = `contract:cancellation:${Date.now()}`;

    try {
      await host.start(target);
      await publisher.enqueue({
        name: "computer.sleep",
        payload: { computerId: "cancelled" },
        availableAt: new Date(Date.now() + 300),
        replaceKey: key,
      });
      await publisher.cancel(key);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(target["computer.sleep"]).not.toHaveBeenCalled();
    } finally {
      await host.stop();
      await publisher.close();
    }
  });

  it("persists a handler failure and retries the job successfully", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const host = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    let attempts = 0;
    const target = handlers({
      "run.continue": async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("intentional contract-test failure");
      },
    });
    const key = `contract:retry:${Date.now()}`;

    try {
      await host.start(target);
      await publisher.enqueue({
        name: "run.continue",
        payload: { runId: "retry" },
        replaceKey: key,
      });
      await waitFor(() => expect(attempts).toBe(2), 15_000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(attempts).toBe(2);
    } finally {
      await host.stop();
      await publisher.cancel(key).catch(() => undefined);
      await publisher.close();
    }
  });
});
