import { EventEmitter } from "node:events";
import {
  type BackgroundJob,
  type BackgroundJobHandlers,
  dispatchBackgroundJob,
  type JobPublisher,
  type JobWorkerHost,
} from "@ardurbot/adapter-kit";
import { isDatabaseUnreachable, isTooManyDatabaseConnections } from "@ardurbot/db";
import { runCorrelatedJob, unwrapJobPayload, wrapJobPayload } from "@ardurbot/logging";
import type { WorkerEvents } from "graphile-worker";
import { makeWorkerUtils, type Runner, run, type WorkerUtils } from "graphile-worker";
import type { Pool, PoolClient } from "pg";
import { tracePoint } from "./scoreboard-trace.js";

function memoryDeliveryQueue(job: BackgroundJob): string | undefined {
  if (job.name === "memory.git-push") return `memory.git:${job.payload.spaceId}`;
  return job.name === "memory.deliver"
    ? `memory.document:${job.payload.spaceId}:${job.payload.documentId}`
    : undefined;
}

// Share the caller's pg.Pool instead of opening a separate connectionString-based
// pool per graphile-worker component: three independent pools per worker process
// (Prisma + publisher + runner) triples the connection footprint against Postgres'
// max_connections for no benefit, since they never need isolation from each other.
export class GraphileJobPublisher implements JobPublisher {
  private utils: Promise<WorkerUtils> | undefined;
  private closed = false;

  constructor(private readonly pgPool: Pool) {}

  async enqueue(job: BackgroundJob): Promise<void> {
    const utils = await this.getUtils();
    if (job.name === "run.continue")
      tracePoint(job.payload.runId, "job.submitted", {
        scheduledMs: Math.max(0, (job.availableAt?.getTime() ?? Date.now()) - Date.now()),
      });
    await utils.addJob(job.name, wrapJobPayload(job.payload), {
      runAt: job.availableAt,
      jobKey: job.replaceKey,
      ...(job.name === "memory.git-push" ? { jobKeyMode: "replace" as const } : {}),
      ...(job.preserveRunAt && job.replaceKey ? { jobKeyMode: "preserve_run_at" as const } : {}),
      // An import request is answered once; a retry would repeat the whole import unseen.
      ...(job.name === "local-import.run" ? { maxAttempts: 1 } : {}),
      // A second click replaces a waiting install. A running one is refused by the lock.
      ...(job.name === "hermes.install" ? { maxAttempts: 1, jobKeyMode: "replace" as const } : {}),
      ...(job.ifAbsent && job.replaceKey ? { jobKeyMode: "unsafe_dedupe" as const } : {}),
      ...(["memory.deliver", "memory.git-push"].includes(job.name)
        ? { queueName: memoryDeliveryQueue(job) }
        : {}),
    });
    if (job.name === "run.continue") tracePoint(job.payload.runId, "job.enqueued");
  }

  async cancel(key: string): Promise<void> {
    const utils = await this.getUtils();
    await utils.withPgClient(async (client) => {
      await client.query("select graphile_worker.remove_job($1::text)", [key]);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.utils) await (await this.utils).release();
  }

  private getUtils(): Promise<WorkerUtils> {
    if (this.closed) throw new Error("Background job publisher is closed");
    if (!this.utils) {
      const utils = makeWorkerUtils({ pgPool: this.pgPool });
      this.utils = utils;
      // It connects at once. A failure must not stay, or no job could be queued ever again.
      utils.catch(() => {
        if (this.utils === utils) this.utils = undefined;
      });
    }
    return this.utils;
  }
}

/** Same bounded backoff the worker uses around jobHost.start for 53300. */
export function databaseCapacityBackoffMs(attempt: number): number {
  return Math.min(30_000, 200 * 2 ** Math.min(attempt, 8));
}

/** The database is full or away. Both pass without a change to this process. */
function canRestartRunner(error: unknown): boolean {
  return isTooManyDatabaseConnections(error) || isDatabaseUnreachable(error);
}

export class GraphileJobWorkerHost implements JobWorkerHost {
  private admissionClosed = false;
  private readonly activeJobs = new Set<Promise<void>>();
  /** The names under which this host locks its jobs. */
  private readonly poolIds = new Set<string>();
  private runner: Runner | undefined;
  private handlers: BackgroundJobHandlers | undefined;
  private stopping = false;
  private superviseTask: Promise<void> | undefined;
  private readonly sleepers = new Set<() => void>();

  constructor(
    private readonly pgPool: Pool,
    private readonly options: {
      concurrency?: number;
      pollInterval?: number;
      /**
       * On by default. The library's own handler ends the process as soon as the last job returns,
       * while the worker is still saving, and makes the worker's `stop()` fail.
       */
      noHandleSignals?: boolean;
      /** Test seam: delay between attempts to restart the runner or to reach the database. */
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {}

  async drain(timeoutMs: number): Promise<boolean> {
    this.admissionClosed = true;
    return waitForJobs(this.activeJobs, timeoutMs);
  }

  resume(): void {
    this.admissionClosed = false;
  }

  async start(handlers: BackgroundJobHandlers): Promise<void> {
    this.admissionClosed = false;
    if (this.runner || this.superviseTask) return;
    this.stopping = false;
    this.handlers = handlers;
    await this.launchRunner();
    // run() resolves once the runner is up; runner.promise can still reject later
    // (e.g. Postgres 53300, or a database that is away). Observe it so a dead runner cannot
    // leave the worker process idle forever while unhandledRejection swallows that same error.
    this.superviseTask = this.supervise();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const wake of this.sleepers) wake();
    try {
      await this.runner?.stop();
    } finally {
      await this.superviseTask?.catch(() => undefined);
      this.runner = undefined;
      this.superviseTask = undefined;
      this.handlers = undefined;
    }
  }

  /**
   * A job keeps its lock for four hours when its worker ends without releasing it. Call this only
   * right before the process ends: the unfinished jobs still run here, and another worker can take
   * them at once.
   */
  async releaseUnfinishedJobs(): Promise<void> {
    await this.pgPool.query("select graphile_worker.force_unlock_workers($1::text[])", [
      [...this.poolIds],
    ]);
  }

  private async launchRunner(): Promise<void> {
    const handlers = this.handlers;
    if (!handlers) throw new Error("Background job worker has no handlers");
    const taskList = Object.fromEntries(
      Object.keys(handlers).map((name) => [
        name,
        async (payload: unknown) => {
          if (this.admissionClosed)
            throw new Error("Background worker is draining; retry after restart.");
          const unpacked = unwrapJobPayload(withoutCronMarker(payload));
          if (
            name === "run.continue" &&
            unpacked.payload &&
            typeof unpacked.payload === "object" &&
            "runId" in unpacked.payload &&
            typeof unpacked.payload.runId === "string"
          )
            tracePoint(unpacked.payload.runId, "job.dequeued");
          const active = runCorrelatedJob({
            name,
            payload: unpacked.payload,
            correlation: unpacked.correlation,
            run: () => dispatchBackgroundJob(handlers, name, unpacked.payload),
          });
          this.activeJobs.add(active);
          try {
            await active;
          } finally {
            this.activeJobs.delete(active);
          }
        },
      ]),
    );
    if (handlers["learning.curate"]) taskList.learning_curate = taskList["learning.curate"]!;
    if (handlers["learning.insights"]) taskList.learning_insights = taskList["learning.insights"]!;
    if (handlers["local-import.refresh"])
      taskList.local_import_refresh = taskList["local-import.refresh"]!;
    if (handlers["briefs.maintain"]) taskList.briefs_maintain = taskList["briefs.maintain"]!;
    const events: WorkerEvents = new EventEmitter();
    events.on("pool:create", ({ workerPool }) => this.poolIds.add(workerPool.id));
    const runner = await run({
      pgPool: this.waitingPool(),
      events,
      concurrency: this.options.concurrency ?? 4,
      pollInterval: this.options.pollInterval ?? 500,
      noHandleSignals: this.options.noHandleSignals ?? true,
      taskList,
      crontab:
        [
          handlers["learning.curate"]
            ? "0 3 * * 1 learning_curate ?id=learningCurator&fill=1w"
            : null,
          handlers["learning.insights"]
            ? "30 4 * * * learning_insights ?id=learningInsights&fill=1d"
            : null,
          handlers["local-import.refresh"]
            ? "0 * * * * local_import_refresh ?id=localImport&fill=1h"
            : null,
          handlers["briefs.maintain"] ? "*/10 * * * * briefs_maintain ?id=briefMaintenance" : null,
        ]
          .filter(Boolean)
          .join("\n") || undefined,
    });
    if (this.stopping) {
      await runner.stop().catch(() => undefined);
      return;
    }
    this.runner = runner;
  }

  /**
   * The library records a finished job once and drops the promise. Without a database that record
   * is lost: the job keeps its lock for four hours, and the rejection reaches nobody. This pool
   * hands out a connection as soon as the database is back.
   */
  private waitingPool(): Pool {
    const connect = async (): Promise<PoolClient> => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await this.pgPool.connect();
        } catch (error) {
          if (this.stopping || !isDatabaseUnreachable(error)) throw error;
          await this.delay(Math.min(5_000, databaseCapacityBackoffMs(attempt)));
          if (this.stopping) throw error;
        }
      }
    };
    return new Proxy(this.pgPool, {
      get: (pool, key) => {
        const value = Reflect.get(pool, key, pool);
        if (key === "connect")
          // The library's listener for new jobs passes a callback and repeats by itself.
          return (callback?: Parameters<Pool["connect"]>[0]) =>
            callback ? pool.connect(callback) : connect();
        return typeof value === "function" ? value.bind(pool) : value;
      },
    });
  }

  private delay(ms: number): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const sleep =
      this.options.sleep ??
      ((wait: number) => new Promise<void>((resolve) => setTimeout(resolve, wait)));
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.sleepers.delete(finish);
        resolve();
      };
      this.sleepers.add(finish);
      void Promise.resolve(sleep(ms)).then(finish, finish);
    });
  }

  private async supervise(): Promise<void> {
    for (;;) {
      const runner = this.runner;
      if (!runner || this.stopping) return;
      try {
        await runner.promise;
        return;
      } catch (error) {
        if (this.stopping) return;
        if (this.runner === runner) this.runner = undefined;
        if (!canRestartRunner(error)) throw error;
        // Back off after every lifecycle failure (runner death or failed relaunch),
        // not only when launchRunner rejects — otherwise a runner that starts then
        // dies again under saturation or without a database reconnects with no delay.
        for (let attempt = 0; ; attempt += 1) {
          if (this.stopping) return;
          await this.delay(databaseCapacityBackoffMs(attempt));
          if (this.stopping) return;
          try {
            await this.launchRunner();
            if (this.stopping || !this.runner) return;
            break;
          } catch (startError) {
            if (!canRestartRunner(startError)) throw startError;
          }
        }
      }
    }
  }
}

interface QueuedJob {
  name: BackgroundJob["name"];
  payload: unknown;
  availableAt?: Date;
  replaceKey?: string;
  queueName?: string;
}

function toQueuedJob(job: BackgroundJob): QueuedJob {
  return {
    name: job.name,
    payload: wrapJobPayload(job.payload),
    availableAt: job.availableAt,
    replaceKey: job.replaceKey,
    queueName: memoryDeliveryQueue(job),
  };
}

export class InMemoryJobQueue implements JobPublisher, JobWorkerHost {
  private admissionClosed = false;
  private readonly pausedJobs: QueuedJob[] = [];
  private handlers: BackgroundJobHandlers | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly scheduled = new Map<ReturnType<typeof setTimeout>, QueuedJob>();
  private readonly keyed = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dispatched = new Map<string, QueuedJob>();
  private readonly active = new Set<Promise<void>>();
  private readonly serial = new Map<string, Promise<void>>();
  private readonly closingJobs: QueuedJob[] = [];
  private draining: Promise<void> | undefined;
  private closed = false;
  private stopped = false;
  private closing = false;
  private acceptingClosingJobs = false;
  private closeRequested = false;

  async enqueue(job: BackgroundJob): Promise<void> {
    if (this.closed) throw new Error("Background job publisher is closed");
    if (this.stopped) throw new Error("Background job publisher is stopped");
    const key = job.replaceKey;
    if (
      key &&
      job.ifAbsent &&
      (this.keyed.has(key) ||
        this.dispatched.has(key) ||
        this.pausedJobs.some((queued) => queued.replaceKey === key) ||
        this.closingJobs.some((queued) => queued.replaceKey === key))
    )
      return;
    const stored = toQueuedJob(job);
    if (this.closing) {
      this.enqueueWhileClosing(stored);
      return;
    }
    // An ifAbsent publish must go from checking the key to setting it without yielding.
    if (key && !job.ifAbsent) {
      if (job.preserveRunAt && this.keyed.has(key)) return;
      await this.cancel(key);
      if (this.closed) throw new Error("Background job publisher is closed");
      if (this.stopped) throw new Error("Background job publisher is stopped");
      if (this.closing) {
        this.enqueueWhileClosing(stored);
        return;
      }
      // A publish that started in the same tick may have scheduled this key meanwhile.
      if (job.preserveRunAt && this.keyed.has(key)) return;
      // A retry could have filled the gap while we awaited cancellation.
      this.cancelTimer(key);
    }
    const delay = stored.availableAt ? Math.max(0, stored.availableAt.getTime() - Date.now()) : 0;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.scheduled.delete(timer);
      if (key && this.keyed.get(key) === timer) this.keyed.delete(key);
      const handlers = this.handlers;
      if (!handlers) return;
      this.dispatch(handlers, [stored]);
    }, delay);
    this.timers.add(timer);
    this.scheduled.set(timer, stored);
    if (key) this.keyed.set(key, timer);
  }

  async cancel(replaceKey: string): Promise<void> {
    const closing = this.closingJobs.findIndex((job) => job.replaceKey === replaceKey);
    if (closing >= 0) this.closingJobs.splice(closing, 1);
    this.dispatched.delete(replaceKey);
    this.cancelTimer(replaceKey);
  }

  private cancelTimer(replaceKey: string): void {
    const timer = this.keyed.get(replaceKey);
    if (!timer) return;
    clearTimeout(timer);
    this.keyed.delete(replaceKey);
    this.timers.delete(timer);
    this.scheduled.delete(timer);
  }

  async start(handlers: BackgroundJobHandlers): Promise<void> {
    this.handlers = handlers;
    this.stopped = false;
  }

  async drain(timeoutMs: number): Promise<boolean> {
    this.admissionClosed = true;
    return waitForJobs(this.active, timeoutMs);
  }

  resume(): void {
    this.admissionClosed = false;
    const handlers = this.handlers;
    if (handlers) this.dispatch(handlers, this.pausedJobs.splice(0));
  }

  async stop(): Promise<void> {
    await this.flushClosing();
  }

  private dispatch(handlers: BackgroundJobHandlers, jobs: QueuedJob[]): void {
    // A handler can synchronously enqueue for another key in the same drain or resume batch.
    for (const job of jobs) {
      if (job.replaceKey) this.dispatched.set(job.replaceKey, job);
    }
    for (const job of jobs) {
      if (this.admissionClosed) this.pausedJobs.push(job);
      else this.startJob(handlers, job);
    }
  }

  private startJob(handlers: BackgroundJobHandlers, job: QueuedJob): void {
    const unpacked = unwrapJobPayload(job.payload);
    const runJob = () =>
      runCorrelatedJob({
        name: job.name,
        payload: unpacked.payload,
        correlation: unpacked.correlation,
        run: () => dispatchBackgroundJob(handlers, job.name, unpacked.payload),
      }).catch(() => undefined);
    const previous = job.queueName ? this.serial.get(job.queueName) : undefined;
    const active = previous ? previous.then(runJob) : runJob();
    if (job.queueName) this.serial.set(job.queueName, active);
    this.active.add(active);
    void active.finally(() => {
      this.active.delete(active);
      if (job.replaceKey && this.dispatched.get(job.replaceKey) === job)
        this.dispatched.delete(job.replaceKey);
      if (job.queueName && this.serial.get(job.queueName) === active)
        this.serial.delete(job.queueName);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closeRequested = true;
    await this.flushClosing();
  }

  private enqueueWhileClosing(job: QueuedJob): void {
    if (job.replaceKey) {
      const existing = this.closingJobs.findIndex((queued) => queued.replaceKey === job.replaceKey);
      if (existing >= 0) this.closingJobs.splice(existing, 1);
    }
    if (job.availableAt && job.availableAt.getTime() > Date.now()) {
      // Delayed in-memory jobs are intentionally discarded on shutdown; durable
      // schedulers reconcile them after restart. Never run them early.
      return;
    }
    if (!this.acceptingClosingJobs) throw new Error("Background job publisher is closing");
    this.closingJobs.push(job);
  }

  private async flushClosing(): Promise<void> {
    if (this.draining) return this.draining;
    const draining = this.performDrain();
    this.draining = draining;
    try {
      await draining;
    } finally {
      if (this.draining === draining) this.draining = undefined;
    }
  }

  private async performDrain(): Promise<void> {
    this.closing = true;
    this.acceptingClosingJobs = true;
    for (const timer of this.timers) {
      clearTimeout(timer);
      const job = this.scheduled.get(timer);
      if (job) this.enqueueWhileClosing(job);
    }
    this.timers.clear();
    this.scheduled.clear();
    this.keyed.clear();
    await Promise.all(this.active);
    this.acceptingClosingJobs = false;
    const handlers = this.handlers;
    const closingJobs = this.closingJobs.splice(0);
    if (!handlers && closingJobs.length > 0) {
      throw new Error("Background job publisher is closing");
    }
    if (handlers) this.dispatch(handlers, closingJobs);
    await Promise.all(this.active);
    this.handlers = undefined;
    this.closed = this.closeRequested;
    this.stopped = !this.closeRequested;
    this.closing = false;
  }
}

/** Graphile Worker adds `_cron` to scheduled jobs; it is transport metadata, never job input. */
function withoutCronMarker(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("_cron" in payload))
    return payload;
  const input = { ...(payload as Record<string, unknown>) };
  delete input._cron;
  return input;
}

async function waitForJobs(
  active: ReadonlySet<Promise<void>>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.allSettled([...active]).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
