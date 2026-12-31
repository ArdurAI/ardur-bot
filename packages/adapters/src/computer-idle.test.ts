import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  CommandRequest,
  ComputerRef,
  JobPublisher,
  SandboxProvider,
} from "@ardurbot/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@ardurbot/db";
import { getLogger } from "@ardurbot/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MissingComputerProviderError } from "./computer-connections.js";
import {
  BACKGROUND_WORK_LAUNCH,
  BACKGROUND_WORK_PROBE,
  backgroundShellArgv,
  CANCEL_COMPUTER_RUN_WORK,
  CANCEL_PRIMARY_BROWSER_WORK,
  DEFAULT_SANDBOX_IDLE_MS,
  endHostComputerWork,
  sandboxIdleMs,
  scheduleComputerSleep,
  sleepComputerIfIdle,
} from "./computer-idle.js";
import { acquireComputerExecutionLease, ComputerBusyError } from "./computer-lifecycle.js";
import { e2bCreateOptions } from "./e2b-sandbox.js";
import { LocalAgentHomeStore } from "./home.js";

afterEach(() => vi.useRealTimers());

describe("sandbox idle", () => {
  it("sleeps a host with a large workspace without exporting or committing it", async () => {
    const harness = idleHarness({ exportError: new Error("large workspace must not be copied") });
    harness.computer.kind = "desktop";
    await sleepComputerIfIdle(harness.deps, harness.computer.id);
    expect(harness.sandbox.exportWorkspace).not.toHaveBeenCalled();
    expect(harness.home.commit).not.toHaveBeenCalled();
    expect(harness.computer.homeRevision).toBe("rev-before");
    expect(harness.computer.state).toBe("suspended");
    expect(harness.sandbox.stop).toHaveBeenCalledOnce();
  });

  it.each(["remote-docker", "docker", "desktop"])(
    "still checkpoints a container stored as %s",
    async (kind) => {
      const harness = idleHarness();
      harness.computer.kind = kind;
      Object.assign(harness.computer, { connectionId: "container-engine" });
      await sleepComputerIfIdle(harness.deps, harness.computer.id);
      expect(harness.sandbox.exportWorkspace).toHaveBeenCalledOnce();
      expect(harness.home.commit).toHaveBeenCalledOnce();
      expect(harness.computer.state).toBe("suspended");
    },
  );

  it.each([false, true])(
    "queues arriving Team runs after a long idle save (transient renewal failure: %s)",
    async (transientFailure) => {
      const harness = idleHarness();
      Object.assign(harness.computer, { scope: "team" });
      let finish!: () => void;
      const barrier = new Promise<void>((resolve) => {
        finish = resolve;
      });
      harness.home.commit.mockImplementationOnce(async () => {
        await barrier;
        return "rev-checkpoint";
      });
      vi.useFakeTimers();
      const sleep = sleepComputerIfIdle(harness.deps, harness.computer.id);
      await vi.waitFor(() => expect(harness.home.commit).toHaveBeenCalled());
      if (transientFailure)
        harness.prisma.computer.updateMany.mockRejectedValueOnce(new Error("temporary failure"));
      await vi.advanceTimersByTimeAsync(357_000);
      expect(Date.now() - harness.computer.updatedAt.getTime()).toBeLessThan(30_000);
      const admissionPrisma = {
        computer: { findUniqueOrThrow: async () => ({ ...harness.computer }) },
        computerExecutionLease: {
          updateManyAndReturn: vi.fn(async () => []),
          create: vi.fn(async () => ({ fence: 1 })),
        },
      } as unknown as PrismaClient;
      await expect(
        acquireComputerExecutionLease(admissionPrisma, {
          computerId: harness.computer.id,
          runId: "incoming",
          botId: "bot",
        }),
      ).rejects.toBeInstanceOf(ComputerBusyError);
      harness.prisma.run.findFirst.mockResolvedValue({ id: "incoming" });
      harness.prisma.run.findMany.mockResolvedValue([{ id: "incoming" }, { id: "peer" }]);
      finish();
      await sleep;
      expect(harness.computer.state).toBe("running");
      expect(harness.sandbox.stop).not.toHaveBeenCalled();
      expect(harness.jobs.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "run.continue",
          payload: { runId: "incoming" },
          replaceKey: "run:incoming",
        }),
      );
      expect(harness.jobs.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "run.continue",
          payload: { runId: "peer" },
          replaceKey: "run:peer",
        }),
      );
      const continuations = harness.jobs.enqueue.mock.calls
        .map(([job]) => job)
        .filter((job) => job.name === "run.continue");
      expect(continuations.every((job) => job.availableAt === undefined)).toBe(true);
      await expect(
        acquireComputerExecutionLease(admissionPrisma, {
          computerId: harness.computer.id,
          runId: "incoming",
          botId: "bot",
        }),
      ).resolves.toMatchObject({ runId: "incoming", fence: 1 });
    },
  );
  it("aborts and settles an export when renewal loses the claim, without stopping a newer owner", async () => {
    vi.useFakeTimers();
    const harness = idleHarness();
    harness.sandbox.exportWorkspace.mockImplementationOnce(async function* (_computer, context) {
      await new Promise<void>((_resolve, reject) => {
        context.signal.addEventListener("abort", () => reject(context.signal.reason), {
          once: true,
        });
      });
      yield { path: "unreachable", content: new Uint8Array() };
    });
    const sleep = sleepComputerIfIdle(harness.deps, harness.computer.id);
    await vi.waitFor(() => expect(harness.sandbox.exportWorkspace).toHaveBeenCalled());
    harness.computer.updatedAt = new Date(harness.computer.updatedAt.getTime() + 1);
    const rejected = expect(sleep).rejects.toThrow("lost its lifecycle claim");
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(harness.sandbox.stop).not.toHaveBeenCalled();
    expect(harness.home.commit).not.toHaveBeenCalled();
    expect(harness.computer.state).toBe("suspending");
  });

  it("wakes queued work that arrives after the activity check while stop is finishing", async () => {
    const harness = idleHarness();
    harness.sandbox.stop.mockImplementationOnce(async () => {
      harness.prisma.run.findMany.mockResolvedValue([{ id: "incoming" }]);
    });
    await sleepComputerIfIdle(harness.deps, harness.computer.id);
    expect(harness.computer.state).toBe("suspended");
    expect(harness.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "run.continue",
        payload: { runId: "incoming" },
        replaceKey: "run:incoming",
      }),
    );
    expect(harness.jobs.enqueue.mock.calls[0]![0].availableAt).toBeUndefined();
  });

  it("defaults to ten minutes when SANDBOX_IDLE_MS is unset", () => {
    const previous = process.env.SANDBOX_IDLE_MS;
    delete process.env.SANDBOX_IDLE_MS;
    try {
      expect(sandboxIdleMs()).toBe(DEFAULT_SANDBOX_IDLE_MS);
      expect(DEFAULT_SANDBOX_IDLE_MS).toBe(10 * 60 * 1000);
    } finally {
      if (previous === undefined) delete process.env.SANDBOX_IDLE_MS;
      else process.env.SANDBOX_IDLE_MS = previous;
    }
  });

  it("does not suspend a computer while a run is active", async () => {
    const harness = idleHarness();
    harness.prisma.run.findFirst.mockResolvedValueOnce({ id: "run" });

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.home.commit).not.toHaveBeenCalled();
    expect(harness.sandbox.stop).not.toHaveBeenCalled();
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it("does not suspend a computer while bot-launched background work is active", async () => {
    const harness = idleHarness({ backgroundWorkProbeCode: 0 });

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.home.commit).not.toHaveBeenCalled();
    expect(harness.sandbox.stop).not.toHaveBeenCalled();
    expect(harness.sandbox.keepAlive).toHaveBeenCalledOnce();
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it("probes background work with the database computer id, not providerRef", async () => {
    const harness = idleHarness({ backgroundWorkProbeCode: 0 });

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.sandbox.execute).toHaveBeenCalledWith(
      expect.objectContaining({ id: harness.computer.providerRef }),
      expect.objectContaining({
        argv: [
          "bash",
          "-c",
          BACKGROUND_WORK_PROBE,
          "ardurbot-background-probe",
          harness.computer.id,
        ],
      }),
      expect.anything(),
    );
    expect(harness.computer.id).not.toBe(harness.computer.providerRef);
  });

  it("fails closed when the provider cannot inspect background work", async () => {
    const harness = idleHarness({ backgroundWorkProbeCode: 2 });

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.sandbox.stop).not.toHaveBeenCalled();
    expect(harness.sandbox.keepAlive).toHaveBeenCalledOnce();
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it("fails closed when the provider reports a command failure as exit one", async () => {
    const harness = idleHarness({ backgroundWorkProbeFailed: true });

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.sandbox.stop).not.toHaveBeenCalled();
    expect(harness.sandbox.keepAlive).toHaveBeenCalledOnce();
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it.each([
    [false, "suspended"],
    [true, "running"],
    [null, "running"],
  ] as const)(
    "a failed probe on a computer whose running state is %s ends %s",
    async (running, state) => {
      const harness = idleHarness({ backgroundWorkProbeFailed: true });
      Object.assign(harness.sandbox, { isRunning: vi.fn(async () => running) });

      await sleepComputerIfIdle(harness.deps, harness.computer.id);

      // Stopped from outside, for example by a restart of the machine: there is nothing to copy.
      expect(harness.computer.state).toBe(state);
      expect(harness.home.commit).not.toHaveBeenCalled();
      expect(harness.jobs.enqueue).toHaveBeenCalledTimes(running === false ? 0 : 1);
    },
  );

  it("notices a stopped computer that refuses the probe with an error", async () => {
    const harness = idleHarness();
    Object.assign(harness.sandbox, {
      // biome-ignore lint/correctness/useYield: a stopped container refuses before any output
      execute: vi.fn(async function* () {
        throw new Error("sandbox exec failed: 400");
      }),
      isRunning: vi.fn(async () => false),
    });

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.computer.state).toBe("suspended");
    expect(harness.home.commit).not.toHaveBeenCalled();
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("records the saved home of a stopped computer that works in it", async () => {
    const root = mkdtempSync(join(tmpdir(), "ardurbot-stopped-"));
    try {
      const harness = idleHarness({ backgroundWorkProbeFailed: true });
      harness.computer.kind = "docker";
      Object.assign(harness.sandbox, { isRunning: vi.fn(async () => false) });

      await sleepComputerIfIdle(
        { ...harness.deps, home: new LocalAgentHomeStore(root) },
        harness.computer.id,
      );

      expect(harness.computer.state).toBe("suspended");
      expect(harness.computer.homeRevision).not.toBe("rev-before");
      expect(harness.sandbox.exportWorkspace).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("puts a stopped computer to sleep even when its home cannot be written", async () => {
    const home = new LocalAgentHomeStore("/unused");
    vi.spyOn(home, "revise").mockRejectedValue(new Error("ENOSPC: no space left on device"));
    const harness = idleHarness({ backgroundWorkProbeFailed: true });
    harness.computer.kind = "docker";
    Object.assign(harness.sandbox, { isRunning: vi.fn(async () => false) });

    await sleepComputerIfIdle({ ...harness.deps, home }, harness.computer.id);

    expect(harness.computer).toMatchObject({ state: "suspended", homeRevision: "rev-before" });
  });

  it("does not let an abandoned waiting takeover prevent idle suspension", async () => {
    const harness = idleHarness();
    harness.prisma.run.findFirst.mockImplementation(async ({ where }) =>
      where.status.in.includes("waiting_takeover") ? { id: "waiting" } : null,
    );

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.sandbox.stop).toHaveBeenCalledOnce();
  });

  it("claims the lease boundary before any checkpoint export", async () => {
    const harness = idleHarness();
    harness.prisma.computer.updateMany.mockResolvedValueOnce({ count: 0 });
    harness.prisma.run.findFirst.mockResolvedValue(null);

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.home.commit).not.toHaveBeenCalled();
    expect(harness.sandbox.exportWorkspace).not.toHaveBeenCalled();
    expect(harness.sandbox.stop).not.toHaveBeenCalled();
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
    expect(harness.prisma.computer.update).not.toHaveBeenCalled();
  });

  it("rechecks background work after checkpointing before it suspends", async () => {
    const harness = idleHarness({ backgroundWorkProbeCodes: [1, 0] });

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.home.commit).toHaveBeenCalledOnce();
    expect(harness.sandbox.execute).toHaveBeenCalledTimes(2);
    expect(harness.sandbox.stop).not.toHaveBeenCalled();
    expect(harness.sandbox.keepAlive).toHaveBeenCalledOnce();
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it("uses provider-native idle inspection instead of retaining emulator computers", async () => {
    const harness = idleHarness({ providerBackgroundWorkStatus: "idle" });

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.sandbox.inspectBackgroundWork).toHaveBeenCalledTimes(2);
    expect(harness.sandbox.execute).not.toHaveBeenCalled();
    expect(harness.sandbox.stop).toHaveBeenCalledOnce();
  });

  it("checkpoints before suspending a stable idle computer", async () => {
    const harness = idleHarness();
    harness.prisma.run.findFirst.mockResolvedValue(null);

    await sleepComputerIfIdle(harness.deps, harness.computer.id);

    expect(harness.home.commit).toHaveBeenCalledOnce();
    expect(harness.prisma.computer.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      harness.sandbox.exportWorkspace.mock.invocationCallOrder[0]!,
    );
    expect(harness.sandbox.stop).toHaveBeenCalledOnce();
    expect(harness.prisma.computer.update).toHaveBeenCalledWith({
      where: {
        id: harness.computer.id,
        state: "suspending",
        providerRef: harness.computer.providerRef,
        updatedAt: expect.any(Date),
      },
      data: {
        state: "suspended",
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlRunId: null,
      },
    });
    expect(harness.events.append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "computer.status", payload: { status: "suspended" } }),
    );
  });

  it("never stops the computer when checkpoint export fails", async () => {
    const harness = idleHarness({ exportError: new Error("checkpoint unavailable") });
    harness.prisma.run.findFirst.mockResolvedValueOnce(null);

    await expect(sleepComputerIfIdle(harness.deps, harness.computer.id)).rejects.toThrow(
      "checkpoint unavailable",
    );

    expect(harness.sandbox.stop).not.toHaveBeenCalled();
    expect(harness.prisma.computer.update).not.toHaveBeenCalled();
  });

  it("retains the saved revision when the database transition after stopping fails", async () => {
    const harness = idleHarness();
    harness.prisma.computer.update.mockRejectedValueOnce(new Error("database unavailable"));
    harness.sandbox.stop.mockImplementationOnce(async () => {
      expect(harness.computer.homeRevision).toBe("rev-checkpoint");
    });

    await expect(sleepComputerIfIdle(harness.deps, harness.computer.id)).rejects.toThrow(
      "database unavailable",
    );

    expect(harness.sandbox.stop).toHaveBeenCalledOnce();
    expect(harness.computer.homeRevision).toBe("rev-checkpoint");
  });

  it.each(["failure", "lost claim"])(
    "does not stop when recording the revision encounters a %s",
    async (outcome) => {
      const harness = idleHarness();
      const updateMany = harness.prisma.computer.updateMany.getMockImplementation()!;
      harness.prisma.computer.updateMany.mockImplementation(async (args) => {
        if (args.data.homeRevision) {
          if (outcome === "failure") throw new Error("database unavailable");
          harness.computer.updatedAt = new Date(harness.computer.updatedAt.getTime() + 1);
        }
        return updateMany(args);
      });

      const sleep = sleepComputerIfIdle(harness.deps, harness.computer.id);
      if (outcome === "failure") await expect(sleep).rejects.toThrow("database unavailable");
      else await sleep;

      expect(harness.sandbox.stop).not.toHaveBeenCalled();
      expect(harness.computer.homeRevision).toBe("rev-before");
      expect(harness.computer.state).toBe(outcome === "failure" ? "running" : "suspending");
      expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
    },
  );

  it.each(["checkpoint failure", "stop failure", "stop success"])(
    "preserves a newer lifecycle owner after %s",
    async (stage) => {
      const harness = idleHarness();
      const invalidate = () => {
        harness.computer.updatedAt = new Date(harness.computer.updatedAt.getTime() + 1);
      };
      if (stage === "checkpoint failure") {
        harness.home.commit.mockImplementationOnce(async () => {
          invalidate();
          throw new Error("checkpoint interrupted");
        });
      } else {
        harness.sandbox.stop.mockImplementationOnce(async () => {
          invalidate();
          if (stage === "stop failure") throw new Error("stop interrupted");
        });
      }

      await expect(sleepComputerIfIdle(harness.deps, harness.computer.id)).rejects.toThrow();

      expect(harness.computer.state).toBe("suspending");
      expect(harness.events.append).not.toHaveBeenCalled();
    },
  );
});

describe("background work launch and probe", () => {
  const children: ReturnType<typeof spawn>[] = [];
  const markers = new Set<string>();
  let shellHome: string;

  beforeEach(() => {
    shellHome = mkdtempSync(join(tmpdir(), "ardurbot-background-home-"));
  });

  afterEach(() => {
    for (const child of children.splice(0)) {
      child.kill("SIGKILL");
    }
    for (const marker of markers) {
      rmSync(marker, { force: true, recursive: true });
    }
    markers.clear();
    rmSync(shellHome, { force: true, recursive: true });
  });

  it.skipIf(process.platform === "win32")(
    "detects active work only when launch and probe share the same marker id",
    async () => {
      const databaseId = "computer-db-id";
      const providerRef = "provider-ref";
      const launchId = "active";
      markers.add(activityMarker(databaseId, "run-1", launchId));

      const launched = spawn(
        "bash",
        [
          "-c",
          BACKGROUND_WORK_LAUNCH,
          "ardurbot-background-launch",
          databaseId,
          "run-1",
          launchId,
          "exec sleep 30",
        ],
        // The launcher starts a login shell; keep host startup files out of the fixture.
        { stdio: "ignore", env: { ...process.env, HOME: shellHome } },
      );
      children.push(launched);

      await expect.poll(() => probeBackgroundWork(databaseId)).toBe(0);
      // ComputerRef.id is providerRef today; probing that path must not see the DB-id marker.
      expect(await probeBackgroundWork(providerRef)).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "cleans a completed marker without blocking a later launch",
    async () => {
      const markerId = "computer-relaunch-id";
      const completedMarker = activityMarker(markerId, "run-1", "completed");
      const activeMarker = activityMarker(markerId, "run-1", "active");
      markers.add(completedMarker);
      markers.add(activeMarker);
      const completed = spawn(
        "bash",
        [
          "-c",
          BACKGROUND_WORK_LAUNCH,
          "ardurbot-background-launch",
          markerId,
          "run-1",
          "completed",
          "true",
        ],
        { stdio: "ignore", env: { ...process.env, HOME: shellHome } },
      );
      children.push(completed);

      expect(await processExit(completed)).toBe(0);
      expect(await probeBackgroundWork(markerId)).toBe(1);
      expect(existsSync(completedMarker)).toBe(false);

      const active = spawn(
        "bash",
        [
          "-c",
          BACKGROUND_WORK_LAUNCH,
          "ardurbot-background-launch",
          markerId,
          "run-1",
          "active",
          "exec sleep 30",
        ],
        { stdio: "ignore", env: { ...process.env, HOME: shellHome } },
      );
      children.push(active);
      await expect.poll(() => probeBackgroundWork(markerId)).toBe(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not run the command when its marker cannot be opened",
    async () => {
      const markerId = "computer-marker-error";
      const marker = activityMarker(markerId, "run-1", "collision");
      const commandRan = `/tmp/ardurbot-background-command-ran-${markerId}`;
      markers.add(marker);
      markers.add(commandRan);
      mkdirSync(marker);
      const launched = spawn(
        "bash",
        [
          "-c",
          BACKGROUND_WORK_LAUNCH,
          "ardurbot-background-launch",
          markerId,
          "run-1",
          "collision",
          `touch ${commandRan}`,
        ],
        { stdio: "ignore", env: { ...process.env, HOME: shellHome } },
      );
      children.push(launched);

      expect(await processExit(launched)).not.toBe(0);
      expect(existsSync(commandRan)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not follow a pre-existing marker symlink",
    async () => {
      const markerId = "computer-marker-symlink";
      const marker = activityMarker(markerId, "run-1", "collision");
      const commandRan = `/tmp/ardurbot-background-command-ran-${markerId}`;
      markers.add(marker);
      markers.add(commandRan);
      symlinkSync(commandRan, marker);
      const launched = spawn(
        "bash",
        [
          "-c",
          BACKGROUND_WORK_LAUNCH,
          "ardurbot-background-launch",
          markerId,
          "run-1",
          "collision",
          `touch ${commandRan}`,
        ],
        { stdio: "ignore", env: { ...process.env, HOME: shellHome } },
      );
      children.push(launched);

      expect(await processExit(launched)).not.toBe(0);
      expect(existsSync(commandRan)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "cancel tears down background shell work for that run",
    async () => {
      const computerId = "computer-cancel-id";
      const runId = "run-cancel-1";
      const launchId = "active";
      const marker = activityMarker(computerId, runId, launchId);
      markers.add(marker);

      const launched = spawn(
        "bash",
        [
          "-c",
          BACKGROUND_WORK_LAUNCH,
          "ardurbot-background-launch",
          computerId,
          runId,
          launchId,
          "exec sleep 30",
        ],
        { stdio: "ignore", env: { ...process.env, HOME: shellHome } },
      );
      children.push(launched);

      await expect.poll(() => probeBackgroundWork(computerId)).toBe(0);

      const launchedDone = processExit(launched);
      const cancel = spawn(
        "bash",
        ["-c", CANCEL_COMPUTER_RUN_WORK, "ardurbot-cancel-run-work", computerId, runId],
        { stdio: "ignore" },
      );
      children.push(cancel);
      expect(await processExit(cancel)).toBe(0);
      await launchedDone;
      expect(await probeBackgroundWork(computerId)).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "ends the work of every run on a person's own computer, and of no other computer",
    async () => {
      const launch = (computerId: string, runId: string) => {
        markers.add(activityMarker(computerId, runId, "active"));
        const child = spawn(
          "bash",
          backgroundShellArgv(computerId, runId, "active", "exec sleep 30", true).slice(1),
          { stdio: "ignore", env: { ...process.env, HOME: shellHome } },
        );
        children.push(child);
        return child;
      };
      const first = launch("computer-end", "run-1");
      const second = launch("computer-end", "run-2");
      launch("computer-stays", "run-1");
      await expect.poll(() => probeBackgroundWork("computer-end")).toBe(0);
      await expect.poll(() => probeBackgroundWork("computer-stays")).toBe(0);
      const ended = Promise.all([processExit(first), processExit(second)]);
      const execute = vi.fn(async function* (_computer: ComputerRef, request: CommandRequest) {
        const child = spawn("bash", request.argv.slice(1), { stdio: "ignore" });
        children.push(child);
        yield { type: "exit" as const, code: await processExit(child) };
      });
      const computer = (kind: "desktop" | "docker"): ComputerRef => ({
        id: "ref",
        botId: "bot-1",
        kind,
        providerRef: "ref",
      });
      const context = { signal: new AbortController().signal } as AdapterContext;

      // A container ends its own programs.
      await endHostComputerWork({ execute } as never, computer("docker"), "computer-end", context);
      expect(execute).not.toHaveBeenCalled();
      await endHostComputerWork({ execute } as never, computer("desktop"), "computer-end", context);

      await ended;
      expect(await probeBackgroundWork("computer-end")).toBe(1);
      expect(await probeBackgroundWork("computer-stays")).toBe(0);
    },
  );

  it("does not wait for a computer that never answers the clean-up", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      // biome-ignore lint/correctness/useYield: this computer never says anything
      const execute = vi.fn(async function* (
        _ref: unknown,
        _request: unknown,
        ctx: AdapterContext,
      ) {
        signal = ctx.signal;
        await new Promise<never>(() => undefined);
      });
      const done = vi.fn();
      const ended = endHostComputerWork(
        { execute } as never,
        { id: "ref", botId: "bot-1", kind: "desktop", providerRef: "ref" },
        "computer-silent",
        { signal: new AbortController().signal } as AdapterContext,
      ).then(done);
      await vi.advanceTimersByTimeAsync(19_000);
      expect(done).not.toHaveBeenCalled();
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await ended;
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")(
    "opens its activity marker in ARDURBOT_BACKGROUND_DIR so a read-only /tmp does not block the command",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "ardurbot-background-dir-"));
      const ignored = mkdtempSync(join(tmpdir(), "ardurbot-background-tmpdir-"));
      const markerId = "bounded-tmp";
      const marker = join(directory, `ardurbot-background-${markerId}-run-1-launch`);
      const leaked = `/tmp/ardurbot-background-${markerId}-run-1-launch`;
      const moved = join(ignored, `ardurbot-background-${markerId}-run-1-launch`);
      markers.add(marker);
      markers.add(leaked);
      markers.add(moved);
      const launched = spawn(
        "bash",
        [
          "-c",
          BACKGROUND_WORK_LAUNCH,
          "ardurbot-background-launch",
          markerId,
          "run-1",
          "launch",
          "printf bounded",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            HOME: shellHome,
            TMPDIR: ignored,
            ARDURBOT_BACKGROUND_DIR: directory,
          },
        },
      );
      children.push(launched);
      let stdout = "";
      launched.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      try {
        expect(await processExit(launched)).toBe(0);
        expect(stdout).toBe("bounded");
        expect(existsSync(marker)).toBe(true);
        expect(existsSync(leaked)).toBe(false);
        expect(existsSync(moved)).toBe(false);
      } finally {
        rmSync(directory, { force: true, recursive: true });
        rmSync(ignored, { force: true, recursive: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the probe and the marker together when only the launcher sees TMPDIR",
    async () => {
      const launcherTmp = mkdtempSync(join(tmpdir(), "ardurbot-launcher-tmp-"));
      const markerId = "tmpdir-split";
      const shared = `/tmp/ardurbot-background-${markerId}-run-1-launch`;
      const moved = join(launcherTmp, `ardurbot-background-${markerId}-run-1-launch`);
      markers.add(shared);
      markers.add(moved);
      const launcherEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: shellHome,
        TMPDIR: launcherTmp,
      };
      delete launcherEnv.ARDURBOT_BACKGROUND_DIR;
      const probeEnv: NodeJS.ProcessEnv = { ...process.env, HOME: shellHome };
      delete probeEnv.ARDURBOT_BACKGROUND_DIR;
      delete probeEnv.TMPDIR;
      const launched = spawn(
        "bash",
        [
          "-c",
          BACKGROUND_WORK_LAUNCH,
          "ardurbot-background-launch",
          markerId,
          "run-1",
          "launch",
          "exec sleep 30",
        ],
        { stdio: "ignore", env: launcherEnv },
      );
      children.push(launched);
      try {
        await expect.poll(() => probeBackgroundWork(markerId, probeEnv)).toBe(0);
        expect(existsSync(shared)).toBe(true);
        expect(existsSync(moved)).toBe(false);
      } finally {
        rmSync(launcherTmp, { force: true, recursive: true });
      }
    },
  );
});

describe("CANCEL_PRIMARY_BROWSER_WORK", () => {
  it("targets the primary profile and matches browser argv0 only", () => {
    expect(CANCEL_PRIMARY_BROWSER_WORK).toContain(".browser-profiles/chromium");
    expect(CANCEL_PRIMARY_BROWSER_WORK).toContain("chromium-screen-");
    expect(CANCEL_PRIMARY_BROWSER_WORK).toContain('argv0=""; IFS= read -r -d "" argv0');
    expect(CANCEL_PRIMARY_BROWSER_WORK).toContain("*/chromium|*/chromium-*|chromium|chromium-*");
    expect(CANCEL_PRIMARY_BROWSER_WORK).toContain("*/firefox|*/firefox-*|firefox|firefox-*");
    expect(CANCEL_PRIMARY_BROWSER_WORK).not.toContain("*[c]hromium*");
    expect(CANCEL_PRIMARY_BROWSER_WORK).not.toContain("*[f]irefox*");
    expect(CANCEL_PRIMARY_BROWSER_WORK).not.toContain("*[g]oogle-chrome*");
  });
});

describe("e2b create options", () => {
  it("pauses on timeout instead of killing the sandbox", () => {
    const opts = e2bCreateOptions("bot-1", "e2b_test");
    expect(opts.lifecycle).toEqual({ onTimeout: "pause", autoResume: false });
    expect(opts.timeoutMs).toBe(sandboxIdleMs());
    expect(opts.metadata.botId).toBe("bot-1");
  });
});

function idleHarness(
  options: {
    backgroundWorkProbeCode?: number;
    backgroundWorkProbeCodes?: number[];
    backgroundWorkProbeFailed?: boolean;
    exportError?: Error;
    providerBackgroundWorkStatus?: "active" | "idle" | "unknown";
  } = {},
) {
  const backgroundWorkProbeCodes = [...(options.backgroundWorkProbeCodes ?? [])];
  const computer = {
    id: "computer-id",
    homeKey: "team-workspace",
    homeRevision: "rev-before",
    providerRef: "computer",
    kind: "e2b",
    state: "running",
    spaceId: "workspace",
    userId: "user",
    controlHolder: "none",
    controlLeaseId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
    executionBotId: null,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
  const prisma = {
    computer: {
      findUnique: vi.fn(async () => ({ ...computer })),
      updateMany: vi.fn(async (args) => {
        if (args.where.updatedAt && args.where.updatedAt.getTime() !== computer.updatedAt.getTime())
          return { count: 0 };
        if (args.data.updatedAt) computer.updatedAt = args.data.updatedAt;
        if (args.data.state) computer.state = args.data.state;
        if (args.data.homeRevision) computer.homeRevision = args.data.homeRevision;
        if ("sleepFailureReason" in args.data)
          Object.assign(computer, { sleepFailureReason: args.data.sleepFailureReason });
        return { count: 1 };
      }),
      update: vi.fn(async (args) => {
        if (args.where.updatedAt && args.where.updatedAt.getTime() !== computer.updatedAt.getTime())
          throw new Error("stale computer lifecycle");
        Object.assign(computer, args.data);
        return computer;
      }),
    },
    run: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    agentHome: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    bot: {
      findMany: vi.fn().mockResolvedValue([{ id: "bot", thread: { id: "thread" } }]),
    },
  };
  const sandbox = {
    execute: vi.fn(async function* () {
      const code = backgroundWorkProbeCodes.shift() ?? options.backgroundWorkProbeCode ?? 1;
      if (code === 1 && !options.backgroundWorkProbeFailed) {
        yield { type: "stdout", data: "ardurbot-background-idle\n" } as const;
      }
      yield { type: "exit", code } as const;
    }),
    keepAlive: vi.fn().mockResolvedValue(undefined),
    exportWorkspace: vi.fn(async function* (_computer: ComputerRef, _context: AdapterContext) {
      if (options.exportError) throw options.exportError;
      yield { path: "notes/result.txt", content: new TextEncoder().encode("durable") };
    }),
    stop: vi.fn().mockResolvedValue(undefined),
    ...(options.providerBackgroundWorkStatus
      ? {
          inspectBackgroundWork: vi.fn().mockResolvedValue(options.providerBackgroundWorkStatus),
        }
      : {}),
  };
  const home = {
    commit: vi.fn().mockResolvedValue("rev-checkpoint"),
  };
  const jobs = {
    enqueue: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const events = { append: vi.fn().mockResolvedValue({}) };
  return {
    computer,
    prisma,
    sandbox,
    home,
    jobs,
    events,
    deps: {
      prisma: prisma as unknown as PrismaClient,
      sandbox: sandbox as unknown as SandboxProvider,
      home: home as unknown as AgentHomeStore,
      jobs: jobs as unknown as JobPublisher,
      events: events as unknown as ThreadEvents,
    },
  };
}

function activityMarker(...parts: string[]) {
  const directory = (process.env.ARDURBOT_BACKGROUND_DIR || "/tmp").replace(/\/+$/, "");
  return `${directory}/ardurbot-background-${parts.join("-")}`;
}

function probeBackgroundWork(markerId: string, env?: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "bash",
      ["-c", BACKGROUND_WORK_PROBE, "ardurbot-background-probe", markerId],
      { stdio: ["ignore", "pipe", "pipe"], env },
    );
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

function processExit(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

it.each(["probe", "checkpoint", "stop"])(
  "finishes an unconfigured engine at %s once without a replacement job",
  async (stage) => {
    const h = idleHarness();
    const error = new MissingComputerProviderError("docker");
    if (stage === "probe")
      h.sandbox.execute.mockImplementation(async function* () {
        yield { type: "stdout" as const, data: "ardurbot-background-idle\n" as const };
        throw error;
      });
    if (stage === "checkpoint")
      h.sandbox.exportWorkspace.mockImplementation(async function* () {
        yield { path: "fixture", content: new Uint8Array() };
        throw error;
      });
    if (stage === "stop") h.sandbox.stop.mockRejectedValue(error);
    await expect(sleepComputerIfIdle(h.deps, h.computer.id)).resolves.toBeUndefined();
    expect(h.computer).toMatchObject({ sleepFailureReason: error.message, state: "running" });
    expect(h.jobs.enqueue).not.toHaveBeenCalled();
    const attempts = h.sandbox.execute.mock.calls.length;
    await sleepComputerIfIdle(h.deps, h.computer.id);
    await scheduleComputerSleep(h.deps, h.computer.id);
    expect(h.sandbox.execute).toHaveBeenCalledTimes(attempts);
    expect(h.jobs.enqueue).not.toHaveBeenCalled();
  },
);

it("a transient engine stop failure still escapes to the worker for retries", async () => {
  const h = idleHarness();
  h.sandbox.stop.mockRejectedValue(new Error("Temporary engine transport failure"));
  await expect(sleepComputerIfIdle(h.deps, h.computer.id)).rejects.toThrow(
    "Temporary engine transport failure",
  );
  expect((h.computer as { sleepFailureReason?: string }).sleepFailureReason).toBeUndefined();
  expect(h.computer.state).toBe("running");
});

it("clearing the configuration mark allows scheduling again", async () => {
  const h = idleHarness();
  Object.assign(h.computer, { connectionId: "old", sleepFailureReason: "Missing engine" });
  await scheduleComputerSleep(h.deps, h.computer.id);
  expect(h.jobs.enqueue).not.toHaveBeenCalled();
  Object.assign(h.computer, { connectionId: "new", sleepFailureReason: null });
  await scheduleComputerSleep(h.deps, h.computer.id);
  expect(h.jobs.enqueue).toHaveBeenCalledOnce();
});

it("a failed status lookup skips sleep scheduling without failing foreground work", async () => {
  vi.useFakeTimers();
  const h = idleHarness();
  h.prisma.computer.findUnique.mockRejectedValueOnce(new Error("status unavailable"));
  await expect(scheduleComputerSleep(h.deps, h.computer.id)).resolves.toBeUndefined();
  expect(h.jobs.enqueue).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("retries a sleep publish in the background with the original key and deadline", async () => {
  vi.useFakeTimers();
  const h = idleHarness();
  const job = {
    name: "computer.sleep",
    payload: { computerId: h.computer.id },
    replaceKey: `computer.sleep:${h.computer.id}`,
    availableAt: new Date(Date.now() + sandboxIdleMs()),
  };
  h.jobs.enqueue.mockRejectedValueOnce(new Error("queue unavailable"));

  await expect(scheduleComputerSleep(h.deps, h.computer.id)).resolves.toBeUndefined();
  expect(h.jobs.enqueue).toHaveBeenCalledExactlyOnceWith(job);
  await vi.advanceTimersByTimeAsync(249);
  expect(h.jobs.enqueue).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.jobs.enqueue).toHaveBeenCalledTimes(2);
  expect(h.jobs.enqueue).toHaveBeenNthCalledWith(2, { ...job, preserveRunAt: true });
  expect(h.jobs.enqueue).toHaveResolvedTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("logs once when sleep publishes exhaust both background retries", async () => {
  vi.useFakeTimers();
  const h = idleHarness();
  const error = new Error("queue unavailable");
  const logged = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
  h.jobs.enqueue.mockRejectedValue(error);
  try {
    await expect(scheduleComputerSleep(h.deps, h.computer.id)).resolves.toBeUndefined();
    expect(h.jobs.enqueue).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(250);
    expect(h.jobs.enqueue).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.jobs.enqueue).toHaveBeenCalledTimes(2);
    expect(logged).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.jobs.enqueue).toHaveBeenCalledTimes(3);
    expect(logged).toHaveBeenCalledExactlyOnceWith("computer sleep scheduling", error);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    logged.mockRestore();
  }
});

it("skips a pending publish retry if a sleep failure was stored during backoff", async () => {
  vi.useFakeTimers();
  const h = idleHarness();
  h.jobs.enqueue.mockRejectedValueOnce(new Error("queue unavailable"));
  await scheduleComputerSleep(h.deps, h.computer.id);
  Object.assign(h.computer, { sleepFailureReason: "Missing engine" });
  await vi.advanceTimersByTimeAsync(250);
  expect(h.jobs.enqueue).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["probe", "checkpoint", "stop"])(
  "a connection save fences out a late missing-engine mark at %s",
  async (stage) => {
    const h = idleHarness();
    const saved = () => {
      h.computer.updatedAt = new Date(h.computer.updatedAt.getTime() + 1);
      Object.assign(h.computer, { sleepFailureReason: null });
      throw new MissingComputerProviderError("docker");
    };
    if (stage === "probe")
      h.sandbox.execute.mockImplementation(async function* () {
        yield { type: "stdout" as const, data: "ardurbot-background-idle\n" };
        saved();
      });
    if (stage === "checkpoint")
      h.sandbox.exportWorkspace.mockImplementation(async function* () {
        yield { path: "fixture", content: new Uint8Array() };
        saved();
      });
    if (stage === "stop")
      h.sandbox.stop.mockImplementation(async () => {
        saved();
      });
    await expect(sleepComputerIfIdle(h.deps, h.computer.id)).resolves.toBeUndefined();
    expect(h.computer).toMatchObject({ sleepFailureReason: null });
  },
);
