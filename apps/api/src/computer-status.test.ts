import { ComputerStatusSchema } from "@ardurbot/contracts";
import { describe, expect, it } from "vitest";
import { executionBlocksUserTakeover, toComputerStatus } from "./computer-status.js";

describe("toComputerStatus", () => {
  it("separates limits from capacity and discards old observations", () => {
    const computer = {
      kind: "docker",
      state: "running",
      scope: "team",
      controlHolder: "none",
      homeRevision: "saved",
    };
    const limits = {
      observedAt: new Date().toISOString(),
      cpuCores: 1.5,
      memoryBytes: 512_000_000,
      processes: 100,
    };
    expect(toComputerStatus("bot", computer, null, undefined, limits)).toMatchObject({
      appliedLimits: limits,
      executionBoundary: "container",
    });
    expect(
      toComputerStatus("bot", computer, null, undefined, {
        ...limits,
        observedAt: new Date(Date.now() - 60_001).toISOString(),
      }).appliedLimits,
    ).toBeNull();
    expect(
      toComputerStatus("bot", { ...computer, state: "stopped" }, null, undefined, limits)
        .appliedLimits,
    ).toBeNull();
    expect(toComputerStatus("bot", { ...computer, kind: "ssh" }).executionBoundary).toBe(
      "host-account",
    );
    expect(toComputerStatus("bot", { ...computer, kind: "desktop" }).executionBoundary).toBe(
      "host-account",
    );
    expect(toComputerStatus("bot", computer).appliedLimits).toBeNull();
  });
  it.each(["none", "an-engine-from-another-version"])(
    "returns a readable status for a computer saved as %s",
    (kind) => {
      const status = toComputerStatus("bot", {
        kind,
        state: "stopped",
        scope: "team",
        controlHolder: "none",
        homeRevision: "saved",
      });
      expect(ComputerStatusSchema.parse(status)).toMatchObject({
        kind: "none",
        runsOnHost: false,
        screenAvailable: false,
      });
    },
  );
  it.each([
    { kind: "desktop", connectionId: null, host: true },
    { kind: "desktop", connectionId: "docker", host: false },
    { kind: "desktop", connectionId: "podman", host: false },
    { kind: "remote-docker", connectionId: "docker", host: false },
    { kind: "desktop", connectionId: "missing", host: false },
    { kind: "desktop", connectionId: "", host: false },
  ])("projects host policy for $kind / $connectionId", (row) => {
    const status = toComputerStatus("bot", {
      ...row,
      state: "running",
      scope: "team",
      controlHolder: "none",
      homeRevision: "saved",
    });
    expect(status.runsOnHost).toBe(row.host);
    expect(status.canUpdate).toBe(!row.host);
  });
  it.each([null, "update"])(
    "preserves a suspending computer with reservation %s",
    (maintenanceId) => {
      expect(
        toComputerStatus("bot", {
          kind: "desktop",
          state: "suspending",
          scope: "team",
          controlHolder: "none",
          homeRevision: "saved",
          maintenanceId,
        }),
      ).toMatchObject({ state: "suspending", screenAvailable: false });
    },
  );
  it("only marks control that is bound to a waiting run as a requested takeover", () => {
    const computer = {
      kind: "fake",
      state: "running",
      scope: "team",
      controlHolder: "user",
      controlBotId: "bot-1",
      controlRunId: "run-1",
      homeRevision: "revision-1",
    };

    expect(toComputerStatus("bot-1", computer).takeoverRequested).toBe(true);
    expect(toComputerStatus("bot-1", { ...computer, controlRunId: null }).takeoverRequested).toBe(
      false,
    );
  });

  it("keeps a computer running for the person in control while a turn starts on it", () => {
    const computer = {
      kind: "docker",
      state: "booting",
      scope: "team",
      providerRef: "container",
      controlHolder: "user",
      controlBotId: "bot-1",
      controlLeaseId: "lease",
      controlLeaseExpiresAt: new Date(Date.now() + 60_000),
      homeRevision: "revision-1",
    };
    expect(toComputerStatus("bot-1", computer).state).toBe("running");
    expect(toComputerStatus("bot-1", { ...computer, state: "suspending" }).state).toBe("running");
    expect(toComputerStatus("bot-1", { ...computer, state: "stopped" }).state).toBe("stopped");
    const released = { ...computer, controlHolder: "none" };
    expect(toComputerStatus("bot-1", released).state).toBe("booting");
    expect(toComputerStatus("bot-1", { ...computer, providerRef: null }).state).toBe("booting");
  });

  it("passes through the busy bot name when takeover is blocked", () => {
    const computer = {
      kind: "fake",
      state: "running",
      scope: "team",
      controlHolder: "none",
      homeRevision: "revision-1",
    };
    expect(toComputerStatus("bot-1", computer).busyBotName).toBeNull();
    expect(toComputerStatus("bot-1", computer, "Writer").busyBotName).toBe("Writer");
  });

  it("hides update on desktop computers", () => {
    expect(
      toComputerStatus("bot-1", {
        kind: "desktop",
        state: "running",
        scope: "team",
        controlHolder: "none",
        homeRevision: "r1",
      }).canUpdate,
    ).toBe(false);
    expect(
      toComputerStatus("bot-1", {
        kind: "e2b",
        state: "running",
        scope: "team",
        controlHolder: "none",
        homeRevision: "r1",
      }).canUpdate,
    ).toBe(true);
  });
});

describe("executionBlocksUserTakeover", () => {
  const now = Date.parse("2026-08-25T12:00:00.000Z");

  it("allows takeover when there is no execution lease", () => {
    expect(
      executionBlocksUserTakeover({
        hasLease: false,
        leaseExpiresAt: new Date(now + 60_000),
        runStatus: "running",
        now,
      }),
    ).toBe(false);
  });

  it("allows takeover while the run is waiting for the user", () => {
    expect(
      executionBlocksUserTakeover({
        hasLease: true,
        leaseExpiresAt: new Date(now + 60_000),
        runStatus: "waiting_takeover",
        now,
      }),
    ).toBe(false);
  });

  it("allows takeover while the waiting run continues for a chat message", () => {
    expect(
      executionBlocksUserTakeover({
        hasLease: true,
        leaseExpiresAt: new Date(now + 60_000),
        runStatus: "running",
        now,
        takeoverRequested: true,
      }),
    ).toBe(false);
  });

  it("blocks takeover for an active lease or active run", () => {
    expect(
      executionBlocksUserTakeover({
        hasLease: true,
        leaseExpiresAt: new Date(now + 60_000),
        runStatus: "running",
        now,
      }),
    ).toBe(true);
    expect(
      executionBlocksUserTakeover({
        hasLease: true,
        leaseExpiresAt: new Date(now - 1),
        runStatus: "running",
        now,
      }),
    ).toBe(true);
    expect(
      executionBlocksUserTakeover({
        hasLease: true,
        leaseExpiresAt: new Date(now + 60_000),
        runStatus: "completed",
        now,
      }),
    ).toBe(true);
  });

  it("allows takeover when both the lease and run are inactive", () => {
    expect(
      executionBlocksUserTakeover({
        hasLease: true,
        leaseExpiresAt: new Date(now - 1),
        runStatus: "completed",
        now,
      }),
    ).toBe(false);
  });
});

it("reports unavailable Kubernetes screen and terminal from shared capability flags", () => {
  const status = toComputerStatus("bot", {
    kind: "kubernetes",
    state: "running",
    scope: "team",
    controlHolder: "none",
    homeRevision: "saved",
    imageProfile: "developer",
    connectionId: "local-kind",
  });
  expect(status).toMatchObject({
    imageProfile: "developer",
    connectionId: "local-kind",
    screenAvailable: false,
    capabilities: { graphical: false, interactiveTerminal: false },
  });
});

it("carries the last idle configuration failure on the computer card", () => {
  expect(
    toComputerStatus("bot", {
      id: "computer",
      scope: "team",
      kind: "docker",
      state: "running",
      sleepFailureReason: "This computer's engine is not configured.",
    } as never),
  ).toMatchObject({
    sleepFailureReason: "This computer's engine is not configured.",
  });
});
