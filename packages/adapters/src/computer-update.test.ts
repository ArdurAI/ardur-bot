import {
  ComputerWorkspaceSaveError,
  ComputerWorkspaceSaveFailureReasonSchema,
} from "@ardurbot/contracts";
import { getLogger } from "@ardurbot/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MissingComputerProviderError } from "./computer-connections.js";
import { ComputerDestinationError } from "./computer-destination.js";
import type * as ComputerLifecycleModule from "./computer-lifecycle.js";
import { replaceComputer } from "./computer-lifecycle.js";
import {
  computerUpdateView,
  performComputerUpdate,
  queueComputerUpdate,
  reconcileComputerUpdates,
} from "./computer-update.js";

vi.mock("./computer-lifecycle.js", async (original) => ({
  ...(await original<typeof ComputerLifecycleModule>()),
  replaceComputer: vi.fn(),
}));
const replacement = vi.mocked(replaceComputer);
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});
function fixture(status = "queued") {
  const row = {
    id: "update-1",
    computerId: "computer-1",
    botId: "bot-1",
    action: "update",
    status,
    stage: "preparing",
    updatedAt: new Date(0),
    failureReason: undefined as string | undefined,
    configuration: undefined as
      | {
          imageProfile: "base" | "developer";
          connectionId: string | null;
          destination?: "host" | "sandbox";
          confirmed: true;
        }
      | undefined,
    computer: {
      id: "computer-1",
      kind: "fake",
      imageProfile: "base" as "base" | "developer",
      connectionId: null as string | null,
      providerRef: "computer-ref",
      scope: "team",
      spaceId: "space",
      userId: "user",
      bots: [{ id: "bot-1", name: "Writer" }],
    },
  };
  const computer = {
    updateMany: vi.fn(async () => ({ count: 1 })),
    findUnique: vi.fn(async () => ({ sleepFailureReason: null })),
    findUniqueOrThrow: vi.fn(async () => row.computer),
  };
  const computerUpdate = {
    create: vi.fn(async () => row),
    findUniqueOrThrow: vi.fn(async () => row),
    findMany: vi.fn(async () => [row]),
    updateMany: vi.fn(async ({ where, data }) => {
      if (
        where.status &&
        (typeof where.status === "string"
          ? where.status !== row.status
          : !where.status.in.includes(row.status))
      )
        return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
  };
  const prisma = {
    $queryRaw: vi.fn(async () => []),
    computer,
    bot: { findFirst: vi.fn(async () => ({ userId: "user" })) },
    computerUpdate,
    $transaction: vi.fn(async (fn) => fn(prisma)),
  };
  const jobs = { enqueue: vi.fn(async () => {}) };
  const deps = { prisma, jobs } as unknown as Parameters<typeof performComputerUpdate>[0];
  return { row, computer, computerUpdate, deps, jobs };
}
describe("background computer maintenance", () => {
  it("logs only the allowlisted engine failure category, never command output", async () => {
    const { deps, row } = fixture();
    const logged = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
    try {
      replacement.mockRejectedValueOnce(
        new ComputerWorkspaceSaveError("engine-unreachable", "permission-denied"),
      );
      await performComputerUpdate(deps, row.id);
      expect(logged).toHaveBeenCalledWith(
        "computer update failed",
        undefined,
        expect.objectContaining({
          saveFailureReason: "engine-unreachable",
          engineFailureCategory: "permission-denied",
        }),
      );
      expect(
        new ComputerWorkspaceSaveError("save-failed", "private-command-output")
          .engineFailureCategory,
      ).toBeUndefined();
    } finally {
      logged.mockRestore();
    }
  });
  it.each(ComputerWorkspaceSaveFailureReasonSchema.options)(
    "persists the safe workspace save reason %s",
    async (reason) => {
      const { row, deps } = fixture();
      replacement.mockRejectedValueOnce(new ComputerWorkspaceSaveError(reason));
      await performComputerUpdate(deps, row.id);
      expect(row).toMatchObject({ status: "failed", failureReason: reason });
      expect(computerUpdateView(row).failureReason).toBe(reason);
    },
  );
  it.each(["permission-denied", "timed-out", "command-failed", "source-not-owned"])(
    "persists and logs only the save category %s, not its local cause",
    async (category) => {
      const { deps, row } = fixture();
      const logged = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
      try {
        replacement.mockRejectedValueOnce(
          new ComputerWorkspaceSaveError("save-failed", category, {
            cause: new Error("private-output"),
          }),
        );
        await performComputerUpdate(deps, row.id);
        expect(row).toMatchObject({ status: "failed", failureReason: `save-failed:${category}` });
        expect(computerUpdateView(row).failureReason).toBe(`save-failed:${category}`);
        expect(logged).toHaveBeenCalledWith(
          "computer update failed",
          undefined,
          expect.objectContaining({
            saveFailureReason: "save-failed",
            engineFailureCategory: category,
          }),
        );
        expect(JSON.stringify(logged.mock.calls)).not.toContain("private-output");
      } finally {
        logged.mockRestore();
      }
    },
  );
  it("passes an explicit sandbox move through the queued worker despite a host default", async () => {
    const { row, deps } = fixture();
    row.computer.kind = "desktop";
    row.configuration = {
      imageProfile: "base",
      connectionId: null,
      destination: "sandbox",
      confirmed: true,
    };
    Object.assign(deps, { sandbox: { describe: () => ({ id: "docker", kind: "docker" }) } });
    Object.assign(deps.prisma, {
      deploymentSettings: { findUnique: async () => ({ computerHost: "this-mac" }) },
    });
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("completed");
    expect(replacement).toHaveBeenCalledWith(
      deps,
      row.computerId,
      "update",
      expect.anything(),
      "none",
      expect.any(Function),
      row.configuration,
    );
  });
  it.each([null, "docker", "podman", "missing", ""])(
    "admits desktop updates only off the real host (connection %s)",
    async (connectionId) => {
      const { row, deps, computerUpdate, jobs } = fixture();
      row.computer.kind = "desktop";
      row.computer.connectionId = connectionId;
      const update = queueComputerUpdate(deps, row.computerId, row.botId);
      if (connectionId === null) {
        await expect(update).rejects.toThrow("Computer update is not available on this device");
        expect(computerUpdate.create).not.toHaveBeenCalled();
        expect(jobs.enqueue).not.toHaveBeenCalled();
      } else {
        await expect(update).resolves.toMatchObject({ id: row.id, action: "update" });
        expect(computerUpdate.create).toHaveBeenCalledOnce();
        expect(jobs.enqueue).toHaveBeenCalledOnce();
      }
    },
  );

  it("retries a conflicted reservation and publishes only the committed update", async () => {
    const { row, computer, computerUpdate, deps, jobs } = fixture();
    const transaction = vi.mocked(deps.prisma.$transaction);
    transaction.mockRejectedValueOnce(Object.assign(new Error("deadlock"), { code: "P2034" }));

    await expect(queueComputerUpdate(deps, row.computerId, row.botId)).resolves.toMatchObject({
      id: row.id,
      status: "queued",
    });

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(computerUpdate.create).toHaveBeenCalledOnce();
    expect(computer.updateMany).toHaveBeenCalledOnce();
    expect(computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { maintenanceId: row.id } }),
    );
    expect(jobs.enqueue).toHaveBeenCalledOnce();
    expect(jobs.enqueue).toHaveBeenCalledWith({
      name: "computer.update",
      payload: { updateId: row.id },
      replaceKey: `computer.update:${row.id}`,
    });
  });

  it("includes the computer identity so shared bots can find their interrupted update", () => {
    const { row } = fixture("interrupted");
    expect(computerUpdateView(row, true)).toMatchObject({
      computerId: row.computerId,
      canReleaseReservation: true,
    });
  });
  it("persists stages and releases its reservation only after completion; redelivery is harmless", async () => {
    const { row, computer, deps } = fixture();
    replacement.mockImplementationOnce(async (_deps, _id, _mode, _ctx, _holder, progress) => {
      for (const stage of ["saving", "recreating", "restoring", "reconnecting"] as const)
        await progress?.(stage);
      return {} as Awaited<ReturnType<typeof replaceComputer>>;
    });
    await performComputerUpdate(deps, row.id);
    expect(row).toMatchObject({ status: "completed", stage: "reconnecting" });
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: { id: row.computerId, maintenanceId: row.id },
      data: { maintenanceId: null },
    });
    await performComputerUpdate(deps, row.id);
    expect(replacement).toHaveBeenCalledOnce();
  });
  it("retries completion without repeating replacement or recording a failure", async () => {
    const { row, computer, computerUpdate, deps, jobs } = fixture();
    const transaction = vi.mocked(deps.prisma.$transaction);
    transaction.mockRejectedValueOnce(Object.assign(new Error("deadlock"), { code: "P2034" }));

    await performComputerUpdate(deps, row.id);

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(replacement).toHaveBeenCalledOnce();
    expect(row.status).toBe("completed");
    expect(computerUpdate.updateMany.mock.calls.map(([{ data }]) => data.status)).toEqual([
      "running",
      "completed",
    ]);
    expect(computer.updateMany).toHaveBeenCalledOnce();
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: { id: row.computerId, maintenanceId: row.id },
      data: { maintenanceId: null },
    });
    expect(jobs.enqueue).toHaveBeenCalledOnce();
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "computer.sleep", payload: { computerId: row.computerId } }),
    );
  });
  it("records a failure without exposing the provider error or replaying replacement", async () => {
    const { row, deps } = fixture();
    replacement.mockRejectedValueOnce(new Error("provider-private-detail"));
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    expect(JSON.stringify(row)).not.toContain("provider-private-detail");
    await performComputerUpdate(deps, row.id);
    expect(replacement).toHaveBeenCalledOnce();
  });
  it("says that the engine stopped answering, without the provider's own words", async () => {
    const { row, deps } = fixture();
    replacement.mockRejectedValueOnce(
      new AggregateError(
        [new Error("timed-out"), new Error("provider-private-detail")],
        "Computer provisioning failed and its sandbox could not be rolled back",
      ),
    );
    await performComputerUpdate(deps, row.id);
    expect(row).toMatchObject({ status: "failed", failureReason: "destination-unreachable" });
    expect(JSON.stringify(row)).not.toContain("provider-private-detail");
  });
  it("recognises a refused connection to the engine service", async () => {
    const { row, deps } = fixture();
    const refused = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    replacement.mockRejectedValueOnce(new TypeError("fetch failed", { cause: refused }));
    await performComputerUpdate(deps, row.id);
    expect(row).toMatchObject({ status: "failed", failureReason: "destination-unreachable" });
  });
  it.each([
    "This operation was aborted",
    "SSH key is unavailable.",
    "TLS certificates are unavailable.",
    "Timed out fetching a new connection from the connection pool",
    "no space left on device",
  ])("does not blame the engine's connection for: %s", async (message) => {
    const { row, deps } = fixture();
    replacement.mockRejectedValueOnce(new Error(message));
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    expect(row.failureReason ?? null).toBeNull();
  });
  it("records the missing-engine sentence as the failure reason the progress UI shows", async () => {
    const { row, deps } = fixture();
    replacement.mockRejectedValueOnce(new MissingComputerProviderError("e2b"));
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    expect(row).toMatchObject({
      failureReason:
        "This computer runs on E2B, which is not configured here. Reset it in Settings, " +
        "Computers to start it on this deployment's engine, or configure E2B again.",
    });
    expect(computerUpdateView(row).failureReason).toBe(row.failureReason);
  });
  it.each(["image-missing", "download-failed", "unreachable"] as const)(
    "tells the person why a move to a computer that is %s did not start",
    async (reason) => {
      const { row, deps } = fixture();
      replacement.mockRejectedValueOnce(
        new ComputerDestinationError(reason, { cause: new Error("provider-private-detail") }),
      );
      await performComputerUpdate(deps, row.id);
      expect(row.status).toBe("failed");
      expect(computerUpdateView(row).failureReason).toContain("Nothing was changed.");
      expect(JSON.stringify(row)).not.toContain("provider-private-detail");
    },
  );
  it("republishes queued intent after an enqueue failure", async () => {
    const { row, deps, jobs } = fixture();
    jobs.enqueue.mockRejectedValueOnce(new Error("offline"));
    await queueComputerUpdate(deps, row.computerId, row.botId);
    await reconcileComputerUpdates(deps);
    expect(jobs.enqueue).toHaveBeenCalledTimes(2);
    expect(replacement).not.toHaveBeenCalled();
  });
  it("keeps an interrupted worker reserved instead of repeating a destructive step", async () => {
    const { row, deps, computer } = fixture("running");
    await reconcileComputerUpdates(deps);
    expect(row.status).toBe("interrupted");
    expect(computer.updateMany).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
  });
  it("releases an interrupted reservation only after the worker has settled", async () => {
    const { row, deps, computer } = fixture();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    replacement.mockImplementationOnce(async (_deps, _id, _mode, _ctx, _holder, progress) => {
      await pending;
      await progress?.("recreating");
      return {} as Awaited<ReturnType<typeof replaceComputer>>;
    });
    const work = performComputerUpdate(deps, row.id);
    await vi.waitFor(() => expect(replacement).toHaveBeenCalled());
    await reconcileComputerUpdates(deps);
    expect(row.status).toBe("interrupted");
    expect(computer.updateMany).not.toHaveBeenCalled();
    release();
    await work;
    expect(row.status).toBe("failed");
    expect(computer.updateMany).toHaveBeenCalledOnce();
  });

  it("rejects a busy computer before publishing an operation", async () => {
    const { row, deps, computer, jobs } = fixture();
    computer.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(queueComputerUpdate(deps, row.computerId, row.botId)).rejects.toThrow(
      "Computer is busy",
    );
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });
});

describe("profile replacement intent", () => {
  it("refuses an unconfirmed replacement before reserving or queuing anything", async () => {
    const { deps, jobs, computerUpdate } = fixture();
    await expect(
      queueComputerUpdate(deps, "computer-1", "bot-1", "update", {
        imageProfile: "developer",
        connectionId: null,
        confirmed: false,
      }),
    ).rejects.toThrow("Continue?");
    expect(computerUpdate.create).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });
  it("persists the confirmed profile with the maintenance job", async () => {
    const { deps, computerUpdate } = fixture();
    await queueComputerUpdate(deps, "computer-1", "bot-1", "update", {
      imageProfile: "developer",
      connectionId: "engine-1",
      confirmed: true,
    });
    expect(computerUpdate.create).toHaveBeenCalledWith({
      data: {
        computerId: "computer-1",
        botId: "bot-1",
        action: "update",
        configuration: { imageProfile: "developer", connectionId: "engine-1", confirmed: true },
      },
    });
  });
  const onDeployment = (deps: Parameters<typeof performComputerUpdate>[0], kind: string) =>
    Object.assign(deps, {
      sandbox: { describe: () => ({ id: kind, kind }) },
      prisma: Object.assign(deps.prisma, {
        deploymentSettings: { findUnique: async () => ({ computerHost: null }) },
      }),
    });
  it("does not suspend or recreate a computer already on the deployment default", async () => {
    const { row, deps, computer } = fixture();
    row.computer.kind = "docker";
    row.computer.connectionId = null;
    row.computer.imageProfile = "base";
    row.configuration = { imageProfile: "base", connectionId: null, confirmed: true };
    await performComputerUpdate(onDeployment(deps, "docker"), row.id);
    expect(replacement).not.toHaveBeenCalled();
    expect(computer.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state: "suspending" }) }),
    );
    expect(row.computer).toMatchObject({
      kind: "docker",
      connectionId: null,
      providerRef: "computer-ref",
    });
    expect(row.status).toBe("completed");
  });
  it("moves a connectionless computer on another engine to the deployment default", async () => {
    const { row, deps } = fixture();
    row.computer.kind = "docker";
    row.configuration = { imageProfile: "base", connectionId: null, confirmed: true };
    await performComputerUpdate(onDeployment(deps, "e2b"), row.id);
    expect(replacement).toHaveBeenCalledWith(
      deps,
      row.computerId,
      "update",
      expect.objectContaining({ operationId: row.id }),
      "none",
      expect.any(Function),
      row.configuration,
    );
    expect(row.status).toBe("completed");
  });
  it("hands a Settings move to replacement, which routes it by the saved connection", async () => {
    const { row, deps } = fixture();
    row.configuration = { imageProfile: "base", connectionId: "remote-2", confirmed: true };
    await performComputerUpdate(deps, row.id);
    expect(replacement).toHaveBeenCalledWith(
      deps,
      row.computerId,
      "update",
      expect.objectContaining({ operationId: row.id, botId: row.botId }),
      "none",
      expect.any(Function),
      row.configuration,
    );
    expect(row.status).toBe("completed");
  });
});

it("stores only a confirmed egress change without changing the engine or image", async () => {
  const { deps, computerUpdate } = fixture();
  await expect(
    queueComputerUpdate(deps, "computer-1", "bot-1", "update", {
      networkEgress: false,
      confirmed: false,
    }),
  ).rejects.toThrow("Continue?");
  expect(computerUpdate.create).not.toHaveBeenCalled();
  await queueComputerUpdate(deps, "computer-1", "bot-1", "update", {
    networkEgress: false,
    confirmed: true,
  });
  expect(computerUpdate.create).toHaveBeenCalledWith({
    data: {
      computerId: "computer-1",
      botId: "bot-1",
      action: "update",
      configuration: { networkEgress: false, confirmed: true },
    },
  });
});
