import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type {
  AdapterContext,
  AgentHomeStore,
  ComputerRef,
  JobPublisher,
  SandboxProvider,
} from "@ardurbot/adapter-kit";
import type { ComputerUpdate, RuntimeComputerLocation } from "@ardurbot/contracts";
import {
  COMPUTER_KINDS,
  ComputerWorkspaceSaveError,
  computerRunsOnHost,
  HostMoveUnavailableError,
} from "@ardurbot/contracts";
import {
  ACTIVE_RUN_STATUSES,
  parseScreenLeaseId,
  sandboxKindForBot,
  screenLeaseId,
} from "@ardurbot/core";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  expireComputerExecutionLeases,
  type PrismaClient,
  parseComputerMode,
  type ThreadEvents,
  withTransactionRetry,
} from "@ardurbot/db";
import { engineFailureReason } from "@ardurbot/host-runtime/fleet/probe";
import {
  assertCanProvision,
  MissingComputerProviderError,
  ownsKind,
} from "./computer-connections.js";
import {
  clearInactiveUserComputerControl,
  expireComputerControl,
  hasActiveComputerControl,
} from "./computer-control.js";
import { toComputerRef } from "./computer-support.js";
import {
  assertWorkspaceFits,
  checkpointComputerWorkspace,
  ensureComputerWorkspaceLayout,
  restoreComputerWorkspace,
  restoreEditedFiles,
} from "./computer-workspace.js";
import { resolveAgentHomePath } from "./home.js";
import { owningSandbox } from "./host-aware-sandbox.js";

type ComputerUpdateProgress = (
  stage: Exclude<ComputerUpdate["stage"], "preparing">,
) => Promise<void>;

const EXECUTION_LEASE_MS = 5 * 60_000;
const BOOT_WAIT_ATTEMPTS = 40;
const BOOT_WAIT_MS = 250;
/**
 * A booting claim newer than an execution-lease TTL is treated as live, not abandoned.
 * Dedicated / lease-less boots never write an execution-lease row, so this stamp age is the
 * lower bound before reclaim/Reset may treat a lease-less claim as abandoned. Align with
 * EXECUTION_LEASE_MS (a crashed team worker's lease would expire then). Slow dedicated boots
 * past this window stay protected while their run worker lease still heartbeats.
 */
const BOOT_CLAIM_STALE_MS = EXECUTION_LEASE_MS;

/**
 * Booting and suspending claims newer than an execution-lease TTL are live.
 * Older ones are abandoned: the worker died mid-transition, and Reset or a later
 * provision may reclaim them. Missing stamps fail closed (treated as live).
 */
function isAbandonedLifecycleClaim(updatedAt: Date | null | undefined, now = Date.now()): boolean {
  return updatedAt instanceof Date && now - updatedAt.getTime() >= BOOT_CLAIM_STALE_MS;
}

function isLiveSuspending(
  computer: { state: string; updatedAt?: Date | null },
  now = Date.now(),
): boolean {
  return computer.state === "suspending" && !isAbandonedLifecycleClaim(computer.updatedAt, now);
}

/**
 * "Nobody but us holds this computer."
 *
 * Whoever moves a computer to "booting" holds its execution lease for the whole provision,
 * renewed on the run heartbeat, so a booting row whose only live lease is our own belongs to
 * a worker that died between the claim and its own failure handler. Before this nothing
 * cleared that state -- the claim took only stopped/suspended/error rows and replaceComputer
 * refused a booting one -- so the computer stayed wedged for good and every run on its bot
 * retried forever.
 *
 * Used only when claiming an abandoned "booting" row. End-of-boot writes fence on the
 * provisioningId instead: fencing them with this predicate too would let a second Team bot
 * lease that appears mid-provision block both activation and the failure write, leave the row
 * stuck in "booting", and destroy the valid winner's sandbox. A lease that merely expired
 * without being taken still passes, so a slow manual boot that never heartbeats keeps working.
 *
 * When screenLeaseId is absent, require that no live execution lease exists at all. Booting
 * reclaim compare-and-swaps the pre-wait updatedAt so two lease-less callers cannot both
 * match even if one re-reads the other's claim stamp during the boot wait.
 */
function heldByNobodyElse(lease: { ownerId: string; fence: number } | null) {
  return {
    executionLeases: {
      none: {
        expiresAt: { gt: new Date() },
        ...(lease ? { NOT: { runId: lease.ownerId, fence: lease.fence } } : {}),
      },
    },
  };
}

/**
 * A live execution lease held by some OTHER bot on this computer.
 *
 * replaceComputer already holds the lease for its own bot, so "any live lease" would always
 * be true there; a shared Team Computer mid-boot for a different bot must still be refused.
 */
async function hasForeignExecutionLease(
  prisma: PrismaClient,
  computerId: string,
  botId: string,
): Promise<boolean> {
  const live = await prisma.computerExecutionLease.findFirst({
    where: { computerId, botId: { not: botId }, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  return live !== null;
}

/**
 * A live worker lease on another run that uses this computer.
 *
 * Dedicated boots never take a computer execution lease, so after BOOT_CLAIM_STALE_MS the
 * claim stamp alone would look abandoned while provision is still running. A heartbeating
 * run lease proves the provisioner is alive. exceptRunId lets a recovering continueRun
 * reclaim its own abandoned boot without treating itself as foreign.
 */
async function hasLiveForeignRunLease(
  prisma: PrismaClient,
  computerId: string,
  exceptRunId?: string,
): Promise<boolean> {
  const live = await prisma.run.findFirst({
    where: {
      status: { in: [...ACTIVE_RUN_STATUSES] },
      bot: { computerId },
      leaseExpiresAt: { gt: new Date() },
      ...(exceptRunId ? { id: { not: exceptRunId } } : {}),
    },
    select: { id: true },
  });
  return live !== null;
}

export class ComputerBusyError extends Error {
  constructor(readonly waitingForIdleSave = false) {
    super("Computer is busy");
    this.name = "ComputerBusyError";
  }
}

/**
 * Clear control after a fresh boot only when the stored columns are still the
 * inactive control observed before provider work.
 *
 * Preparation can outlast that snapshot's expiry. extendActiveComputerControl
 * renews the lease, and expireComputerControl keeps controlLeaseId when
 * provider revocation fails so reconciliation can retry. Either change fails
 * this compare-and-swap. A non-null lease id is left for that release path.
 * The activation stamp is preserved explicitly so this cleanup cannot move a
 * concurrent replacement or idle-suspension fence.
 */
async function clearFreshBootControlIfUnchanged(
  prisma: PrismaClient,
  computerId: string,
  activationStamp: Date,
  observed: {
    controlHolder: string;
    controlLeaseExpiresAt: Date | null;
    controlBotId: string | null;
    controlRunId: string | null;
  },
  controlHolder: "bot" | "none",
): Promise<void> {
  await prisma.computer.updateMany({
    where: {
      id: computerId,
      state: "running",
      provisioningId: null,
      updatedAt: activationStamp,
      controlHolder: observed.controlHolder,
      controlLeaseId: null,
      controlLeaseExpiresAt: observed.controlLeaseExpiresAt ?? null,
      controlBotId: observed.controlBotId ?? null,
      controlRunId: observed.controlRunId ?? null,
    },
    data: {
      controlHolder,
      controlLeaseId: null,
      controlLeaseExpiresAt: null,
      controlBotId: null,
      controlRunId: null,
      updatedAt: activationStamp,
    },
  });
}

export { toComputerRef } from "./computer-support.js";

export async function provisionComputer(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    home: AgentHomeStore;
    jobs: JobPublisher;
    events: ThreadEvents;
    dataDir?: string;
  },
  computerId: string,
  context: AdapterContext,
  controlHolder: "bot" | "none" = "none",
  onProgress?: ComputerUpdateProgress,
  portableHost = false,
): Promise<ComputerRef> {
  let existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
  if (existing.maintenanceId && existing.maintenanceId !== context.operationId)
    throw new ComputerBusyError();
  if (existing.controlLeaseId && !hasActiveComputerControl(existing)) {
    await expireComputerControl(deps, existing.id, existing.controlLeaseId);
    existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    if (existing.controlLeaseId && !hasActiveComputerControl(existing)) {
      throw new Error("computer control revocation is still in progress");
    }
  }
  const homePath = resolveAgentHomePath(deps.home, existing.homeKey, deps.dataDir ?? "./data");
  await mkdir(homePath, { recursive: true });

  // If we first observe abandoned "booting", remember that stamp before waiting. A concurrent
  // reclaim bumps updatedAt while state stays "booting"; fencing the claim on the pre-wait
  // stamp keeps those callers mutually exclusive. After the wait, a finished boot returns
  // "running" and takes the normal reconnect claim instead.
  //
  // Only reclaim stamps that were already older than an execution-lease TTL when we first
  // saw them. A fresher stamp means another caller may still be provisioning (dedicated and
  // lease-less boots can outlast the short boot-wait poll); stealing would double-provision
  // and roll back their sandbox. Live team boots with an execution lease are already blocked
  // by heldByNobodyElse; this guards the lease-less path (and expired-lease gaps).
  const reclaimStamp = existing.state === "booting" ? existing.updatedAt : null;
  const bootClaimIsStale =
    reclaimStamp !== null && Date.now() - reclaimStamp.getTime() >= BOOT_CLAIM_STALE_MS;
  // Idle stop does not refresh updatedAt while checkpointing or waiting on provider stop.
  // A live suspend can therefore age across the TTL during the ready wait; only reclaim
  // stamps that were already abandoned when we first saw them, matching booting reclaim.
  const suspendStamp = existing.state === "suspending" ? existing.updatedAt : null;
  const suspendClaimIsStale = suspendStamp !== null && isAbandonedLifecycleClaim(suspendStamp);
  // A fresh booting claim (or one whose run lease is still live) cannot be reclaimed after
  // the wait either, so do not block workers for the full boot-wait window. Shared Postgres
  // journeys previously hung createApp stop() while continueRun sat in that wait against a
  // wedged mid-boot row left by an earlier suite.
  if (existing.state === "booting" && reclaimStamp !== null && !bootClaimIsStale) {
    throw new ComputerBusyError();
  }
  if (
    existing.state === "booting" &&
    (await hasLiveForeignRunLease(deps.prisma, computerId, context.runId))
  ) {
    throw new ComputerBusyError();
  }
  if (existing.state === "booting" || existing.state === "suspending") {
    existing = await waitForComputerReady(deps.prisma, computerId, context);
  }
  // A booting row whose holder is gone is reclaimable. A suspending row is too once
  // its claim was already older than an execution-lease TTL when first observed and
  // no other run is still alive.
  const staleSuspending =
    existing.state === "suspending" &&
    suspendClaimIsStale &&
    !(await hasLiveForeignRunLease(deps.prisma, computerId, context.runId));
  if (
    !staleSuspending &&
    !["running", "stopped", "suspended", "error", "booting"].includes(existing.state)
  ) {
    throw new ComputerBusyError(existing.state === "suspending" && !existing.maintenanceId);
  }
  // Waited for suspending (or similar) and landed on booting we never stamped: another
  // caller owns that boot. Do not adopt its updatedAt / previousRef and double-provision.
  if (existing.state === "booting" && reclaimStamp === null) {
    throw new ComputerBusyError();
  }
  // We came to reclaim abandoned booting; if another caller already activated, do not fall
  // through into reconnect (that would provision again under their providerRef).
  if (reclaimStamp !== null && existing.state === "running") {
    throw new ComputerBusyError();
  }
  // Stamp age is only a lower bound. Dedicated / lease-less boots can provision longer than
  // BOOT_CLAIM_STALE_MS; a heartbeating foreign run lease means the holder is still alive.
  if (
    existing.state === "booting" &&
    reclaimStamp !== null &&
    (await hasLiveForeignRunLease(deps.prisma, computerId, context.runId))
  ) {
    throw new ComputerBusyError();
  }

  const reconnecting =
    Boolean(existing.providerRef) &&
    (existing.state === "running" || existing.state === "suspending");
  // Reconnect can allocate a replacement too. Claim it before any provider call,
  // and compare the observed reference so a delayed caller cannot replace a winner.
  // An abandoned "booting" row is claimed only when no other live execution lease remains,
  // and only when we observed "booting" (never as an OR arm on a running/stopped claim).
  let previousRef = { providerRef: existing.providerRef, kind: existing.kind };
  const bootLease = context.screenLeaseId ? parseScreenLeaseId(context.screenLeaseId) : null;
  // Reclaim "booting" only when we observed it. Always ORing a booting arm lets a second
  // caller match after the first claimed running/stopped/… → booting and double-provision.
  // Stale "suspending" uses the same stamp fence so two recoveries cannot both provision.
  const claimWhere =
    existing.state === "booting" || existing.state === "suspending"
      ? {
          state: existing.state,
          updatedAt: existing.state === "booting" ? reclaimStamp! : suspendStamp!,
          ...(existing.state === "suspending" ? previousRef : {}),
          ...heldByNobodyElse(bootLease),
        }
      : {
          state: existing.state,
          ...previousRef,
          // A file that was changed since the row was read must not be missed.
          ...(reconnecting || !existing.homeEditedPaths
            ? {}
            : { homeEditedPaths: { equals: existing.homeEditedPaths } }),
        };
  // Choose the claim token before writing so a concurrent reclaim cannot make us adopt its
  // identity on a follow-up read. updatedAt still guards stale-claim admission, but ordinary
  // control renewals/releases also change it and must not invalidate activation or cleanup.
  // Advance past the observed stamp even when Date.now() equals it (same ms or clock skew);
  // otherwise a booting self-transition would leave the CAS token unchanged and a second
  // worker that observed the same stamp could also claim and provision.
  // An engine that is not configured fails before the boot claim, so the row stays as it is.
  await owningSandbox(deps.sandbox, existing, context);
  const observedStamp = reclaimStamp ?? suspendStamp ?? existing.updatedAt;
  const claimStamp = new Date(Math.max(Date.now(), observedStamp.getTime() + 1));
  const provisioningId = randomUUID();
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: computerId,
      ...claimWhere,
      maintenanceId: existing.maintenanceId ?? null,
      ...(context.botId ? { bots: { some: { id: context.botId, archivedAt: null } } } : {}),
    },
    data: { state: "booting", updatedAt: claimStamp, provisioningId },
  });
  if (claimed.count !== 1) throw new ComputerBusyError();
  let provisioned: ComputerRef | undefined;
  let bootActivated = false;
  let filesReady = false;
  let imagePullReported = false;
  let progressThreadId: string | undefined;
  const reportImageStatus = async (
    status: "stopped" | "booting" | "running" | "suspended" | "error",
  ) => {
    if (!imagePullReported || !progressThreadId || !context.botId) return;
    await deps.events
      .append({
        spaceId: context.spaceId,
        threadId: progressThreadId,
        botId: context.botId,
        type: "computer.status",
        payload: { status },
      })
      .catch(() => undefined);
  };
  try {
    await onProgress?.("recreating");
    const progressThread =
      existing.kind === "docker" && context.botId
        ? await deps.prisma.thread?.findFirst?.({
            where: { botId: context.botId, userId: context.userId, spaceId: context.spaceId },
            select: { id: true },
          })
        : null;
    progressThreadId = progressThread?.id;
    let lastImagePercent: number | null | undefined;
    const ref = await deps.sandbox.provision(
      {
        networkEgress: existing.networkEgress,
        imageProfile: (existing.imageProfile ?? "base") as ComputerRef["imageProfile"],
        connectionId: existing.connectionId,
        botId: existing.homeKey,
        homePath,
        providerRef: existing.providerRef ?? undefined,
        providerKind: existing.kind as ComputerRef["kind"],
      },
      {
        ...context,
        ...(progressThread && context.botId
          ? {
              onComputerImageProgress: async (percent: number | null) => {
                if (percent === lastImagePercent) return;
                lastImagePercent = percent;
                imagePullReported = true;
                await deps.events
                  .append({
                    spaceId: context.spaceId,
                    threadId: progressThread.id,
                    botId: context.botId!,
                    type: "computer.status",
                    payload: { status: "booting", imagePulling: true, imagePullPercent: percent },
                  })
                  .catch(() => undefined);
              },
            }
          : {}),
      },
    );
    provisioned = ref;
    // A new home under the old reference is empty until its files are back. Forget the reference
    // for that time: after a stop, a lost connection or a crash, the next start restores again.
    if (
      ref.fresh === true &&
      !hasOwnReference(ref) &&
      existing.providerRef === ref.providerRef &&
      existing.kind === ref.kind
    ) {
      const forgotten = await deps.prisma.computer.updateMany({
        where: { id: computerId, state: "booting", provisioningId, ...previousRef },
        data: { providerRef: null },
      });
      if (forgotten.count !== 1) throw new ComputerBusyError();
      previousRef = { ...previousRef, providerRef: null };
    }
    await deps.sandbox.prepare(ref, context);
    const replacement =
      ref.fresh === true ||
      !existing.providerRef ||
      existing.providerRef !== ref.providerRef ||
      existing.kind !== ref.kind;
    if (replacement) {
      await onProgress?.("restoring");
      await restoreComputerWorkspace(
        deps.home,
        deps.sandbox,
        existing.homeKey,
        ref,
        context,
        portableHost,
      );
    } else {
      await restoreEditedFiles(deps.home, deps.sandbox, existing, ref, context);
    }
    filesReady = true;
    await onProgress?.("reconnecting");
    await ensureComputerWorkspaceLayout(
      deps.sandbox,
      ref,
      parseComputerMode(existing.scope),
      context.botId,
      context,
    );
    const activationStamp = new Date(Math.max(Date.now(), claimStamp.getTime() + 1));
    const activated = await deps.prisma.computer.updateMany({
      where: {
        id: computerId,
        state: "booting",
        provisioningId,
        ...previousRef,
        maintenanceId: existing.maintenanceId ?? null,
        ...(context.botId ? { bots: { some: { id: context.botId, archivedAt: null } } } : {}),
      },
      data: {
        state: "running",
        provisioningId: null,
        providerRef: ref.providerRef,
        kind: ref.kind,
        ...(existing.homeEditedPaths?.length ? { homeEditedPaths: [] } : {}),
        sleepFailureReason: null,
        updatedAt: activationStamp,
      },
    });
    if (activated.count !== 1) {
      throw new ComputerBusyError();
    }
    bootActivated = true;
    const retryingStaleUserControl =
      reconnecting &&
      existing.controlHolder === "user" &&
      existing.controlLeaseId === null &&
      !hasActiveComputerControl(existing);
    if (!reconnecting || retryingStaleUserControl) {
      await clearFreshBootControlIfUnchanged(
        deps.prisma,
        computerId,
        activationStamp,
        existing,
        controlHolder,
      );
    }
    await reportImageStatus("running");
    return ref;
  } catch (error) {
    // Activation already committed. The failure write below only matches "booting",
    // so rolling the sandbox back would destroy a computer the row still calls running.
    if (bootActivated) throw error;
    const stillOurs = async () => {
      const held = await deps.prisma.computer.updateMany({
        where: { id: computerId, state: "booting", provisioningId },
        data: { updatedAt: new Date() },
      });
      return held.count === 1;
    };
    // A failed reconnect never owns an existing workspace, even if setup failed.
    const rollbackError =
      provisioned && (!reconnecting || provisioned.fresh === true)
        ? await rollbackProvisionedComputer(deps.sandbox, provisioned, context, error, stillOurs)
        : undefined;
    const failedState = reconnecting && previousRef.providerRef ? "running" : "error";
    // Without its files such a computer must not count as the bot's own. The next start finds it by
    // the bot, unless its engine gave it a reference of its own.
    const known =
      provisioned && (filesReady || hasOwnReference(provisioned)) ? provisioned : undefined;
    let failed: { count: number };
    try {
      failed = await deps.prisma.computer.updateMany({
        where: {
          id: computerId,
          state: "booting",
          provisioningId,
          ...previousRef,
          maintenanceId: existing.maintenanceId ?? null,
        },
        data: {
          state: failedState,
          provisioningId: null,
          ...(!reconnecting && rollbackError && known
            ? { providerRef: known.providerRef, kind: known.kind }
            : {}),
        },
      });
    } catch (recordError) {
      throw new AggregateError(
        [error, ...(rollbackError ? [rollbackError] : []), recordError],
        "Computer provisioning failed and its failure could not be recorded",
      );
    }
    if (failed.count === 1) {
      await reportImageStatus(failedState);
    } else if (imagePullReported) {
      const current = await deps.prisma.computer.findUnique({
        where: { id: computerId },
        select: { state: true },
      });
      const state = current?.state;
      if (
        state === "stopped" ||
        state === "booting" ||
        state === "running" ||
        state === "suspended" ||
        state === "error"
      ) {
        await reportImageStatus(state);
      }
    }
    if (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Computer provisioning failed and its sandbox could not be rolled back",
      );
    }
    throw error;
  }
}

async function waitForComputerReady(
  prisma: PrismaClient,
  computerId: string,
  context: AdapterContext,
) {
  for (let attempt = 0; attempt < BOOT_WAIT_ATTEMPTS; attempt += 1) {
    if (context.signal.aborted) {
      throw context.signal.reason ?? new Error("computer boot aborted");
    }
    const current = await prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    if (current.state === "running" && current.providerRef) return current;
    if (current.state !== "booting" && current.state !== "suspending") return current;
    await new Promise((resolve) => setTimeout(resolve, BOOT_WAIT_MS));
  }
  return prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
}

/** Hosted sandboxes get a new reference each. Every other engine names a computer after its bot. */
function hasOwnReference(computer: ComputerRef): boolean {
  return COMPUTER_KINDS[computer.kind]?.boundary === "hosted";
}

async function rollbackProvisionedComputer(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  context: AdapterContext,
  cause: unknown,
  stillOurs: () => Promise<boolean>,
): Promise<unknown | undefined> {
  try {
    await sandbox.releaseScreen?.(computer, context).catch(() => undefined);
    // Another start may have taken over. It uses a computer of the same name, with the bot's files.
    if (computer.fresh && !hasOwnReference(computer) && !(await stillOurs())) return undefined;
    if (computer.fresh) {
      await sandbox.destroy(computer, context);
    } else if (cause instanceof ComputerBusyError) {
      try {
        await sandbox.stop(computer, context);
      } catch (error) {
        // Elsewhere this would delete the files of a computer that was there before.
        if (!hasOwnReference(computer)) throw error;
        await sandbox.destroy(computer, context);
      }
    } else {
      await sandbox.stop(computer, context);
    }
    return undefined;
  } catch (error) {
    return error;
  }
}

export interface ComputerExecutionLease {
  computerId: string;
  botId: string;
  runId: string;
  fence: number;
}

export function screenLeaseIdForRun(
  lease: Pick<ComputerExecutionLease, "runId" | "fence"> | null,
  runId: string,
  fence = 0,
): string {
  return screenLeaseId(lease?.runId ?? runId, lease?.fence ?? fence);
}

export async function acquireComputerExecutionLease(
  prisma: PrismaClient,
  input: {
    computerId: string;
    runId: string;
    botId: string;
    resumeHeldLease?: boolean;
  },
): Promise<ComputerExecutionLease | null> {
  const computer = await prisma.computer.findUniqueOrThrow({ where: { id: input.computerId } });
  if (computer.maintenanceId && computer.maintenanceId !== input.runId)
    throw new ComputerBusyError();
  if (computer.scope !== "team") return null;
  if (isLiveSuspending(computer)) throw new ComputerBusyError(!computer.maintenanceId);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + EXECUTION_LEASE_MS);
  const [reclaimed] = await prisma.computerExecutionLease.updateManyAndReturn({
    where: {
      computerId: input.computerId,
      botId: input.botId,
      OR: [{ expiresAt: { lt: now } }, ...(input.resumeHeldLease ? [{ runId: input.runId }] : [])],
    },
    data: {
      runId: input.runId,
      expiresAt,
      fence: { increment: 1 },
    },
    select: { fence: true },
  });
  if (reclaimed) {
    return validateAcquiredComputerLease(prisma, {
      computerId: input.computerId,
      botId: input.botId,
      runId: input.runId,
      fence: reclaimed.fence,
    });
  }
  try {
    const created = await prisma.computerExecutionLease.create({
      data: {
        computerId: input.computerId,
        botId: input.botId,
        runId: input.runId,
        fence: 1,
        expiresAt,
      },
      select: { fence: true },
    });
    return validateAcquiredComputerLease(prisma, {
      computerId: input.computerId,
      botId: input.botId,
      runId: input.runId,
      fence: created.fence,
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) throw new ComputerBusyError();
    throw error;
  }
}

async function validateAcquiredComputerLease(
  prisma: PrismaClient,
  lease: ComputerExecutionLease,
): Promise<ComputerExecutionLease> {
  const computer = await prisma.computer.findUniqueOrThrow({
    where: { id: lease.computerId },
    select: { state: true, maintenanceId: true, updatedAt: true },
  });
  if (
    !isLiveSuspending(computer) &&
    (!computer.maintenanceId || computer.maintenanceId === lease.runId)
  )
    return lease;
  await releaseComputerExecutionLease(prisma, lease);
  throw new ComputerBusyError(isLiveSuspending(computer) && !computer.maintenanceId);
}

export async function renewComputerExecutionLease(
  prisma: PrismaClient,
  lease: ComputerExecutionLease | null,
): Promise<boolean> {
  if (!lease) return true;
  const now = new Date();
  const renewed = await prisma.computerExecutionLease.updateMany({
    where: {
      computerId: lease.computerId,
      botId: lease.botId,
      runId: lease.runId,
      fence: lease.fence,
      expiresAt: { gt: now },
    },
    data: { expiresAt: new Date(now.getTime() + EXECUTION_LEASE_MS) },
  });
  return renewed.count === 1;
}

export async function holdComputerExecutionLeaseForTakeover(
  prisma: PrismaClient,
  lease: ComputerExecutionLease | null,
): Promise<boolean> {
  if (!lease) return true;
  const now = new Date();
  const held = await prisma.computerExecutionLease.updateMany({
    where: {
      computerId: lease.computerId,
      botId: lease.botId,
      runId: lease.runId,
      fence: lease.fence,
      expiresAt: { gt: now },
    },
    data: { expiresAt: new Date(now.getTime() + 24 * 60 * 60_000) },
  });
  return held.count === 1;
}

export async function releaseComputerExecutionLease(
  prisma: PrismaClient,
  lease: ComputerExecutionLease | null,
): Promise<void> {
  if (!lease) return;
  // Keep the row as an expired tombstone so the next run for this bot increments
  // its fence. Deleting it resets the fence to 1, which lets a still-open screen
  // session from the previous run reject the new run as stale.
  await expireComputerExecutionLeases(prisma, {
    computerId: lease.computerId,
    botId: lease.botId,
    runId: lease.runId,
    fence: lease.fence,
  });
}

function isUniqueConstraintError(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

export type ComputerReplaceMode = "recover" | "reset" | "update";

/** Only the deployment default is chosen, for a connectionless computer, with nothing else changed. */
export function connectionlessConfigurationUnchanged(
  computer: {
    connectionId?: string | null;
    imageProfile?: string | null;
    networkEgress?: boolean | null;
  },
  configuration?: {
    connectionId?: string | null;
    imageProfile?: "base" | "developer";
    networkEgress?: boolean;
  },
) {
  if (!configuration || configuration.connectionId !== null || computer.connectionId) return false;
  if (
    configuration.imageProfile !== undefined &&
    configuration.imageProfile !== (computer.imageProfile ?? "base")
  )
    return false;
  if (
    configuration.networkEgress !== undefined &&
    configuration.networkEgress !== computer.networkEgress
  )
    return false;
  return true;
}

/**
 * The deployment's own engine. A computer is never moved onto the host, and choosing the
 * deployment default is refused while new computers start on This Mac.
 */
async function deploymentEngine(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  chosen: boolean,
  context: AdapterContext,
) {
  const engine = deps.sandbox.describe().id;
  if (chosen) {
    const deployment = await deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    });
    if (sandboxKindForBot(engine, deployment?.computerHost) === "desktop")
      throw new HostMoveUnavailableError();
  }
  const provider = await owningSandbox(deps.sandbox, { kind: engine }, context);
  if (provider.describe().kind === "desktop") throw new HostMoveUnavailableError();
  return provider;
}

/** Choosing the deployment default for a computer already on that engine changes nothing. */
export async function staysOnDeploymentEngine(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  computer: { kind: string },
  context: AdapterContext,
) {
  return ownsKind(await deploymentEngine(deps, true, context), computer.kind);
}

/** Tells the bot's conversation that its computer came back from the last save. */
async function noteRestoredWorkspace(
  deps: { prisma: PrismaClient; events: ThreadEvents },
  context: AdapterContext,
  botId: string,
) {
  const thread = await deps.prisma.thread.findFirst({
    where: { botId, userId: context.userId, spaceId: context.spaceId },
    select: { id: true },
  });
  if (!thread) return;
  const blocks = [
    {
      kind: "text" as const,
      text: "The previous engine was not available, so the last saved workspace was restored.",
    },
  ];
  const event = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      const message = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        botId,
        role: "system",
        blocks,
      });
      return appendEventInTransaction(tx, {
        spaceId: context.spaceId,
        threadId: thread.id,
        botId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "system", blocks },
      });
    }),
  );
  await deps.events.notify(thread.id, event.seq);
}

export function computerSupportsUpdate(
  computer: RuntimeComputerLocation | null | undefined,
): boolean {
  return !computerRunsOnHost(computer);
}

export async function replaceComputer(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    home: AgentHomeStore;
    jobs: JobPublisher;
    events: ThreadEvents;
    dataDir?: string;
  },
  computerId: string,
  mode: ComputerReplaceMode,
  context: AdapterContext,
  controlHolder: "bot" | "none" = "none",
  onProgress?: ComputerUpdateProgress,
  configuration?: {
    placementRunId?: string;
    imageProfile?: "base" | "developer";
    connectionId?: string | null;
    destination?: "host" | "sandbox";
    networkEgress?: boolean;
  },
  /** An automatic move's destination; a Settings change is routed by the saved connection. */
  target?: SandboxProvider,
): Promise<ComputerRef> {
  let placementRunId: string | undefined;
  if (configuration?.placementRunId) {
    const run = await deps.prisma.run.findFirst({
      where: {
        id: configuration.placementRunId,
        botId: context.botId,
        status: "running",
        cancelRequestedAt: null,
        leaseExpiresAt: { gt: new Date() },
      },
    });
    if (
      !run ||
      run.id !== context.runId ||
      run.runtimeComputer ||
      (run.placement as { status?: string } | null)?.status !== "moving"
    )
      throw new ComputerBusyError();
    placementRunId = run.id;
  }
  let existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
  if (existing.maintenanceId && existing.maintenanceId !== context.operationId)
    throw new ComputerBusyError();
  if (existing.controlLeaseId && !hasActiveComputerControl(existing)) {
    const expired = await expireComputerControl(deps, existing.id, existing.controlLeaseId);
    existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    // Failed provider revoke keeps the lease for retry; do not wipe it and continue reset.
    if (!expired && existing.controlLeaseId && !hasActiveComputerControl(existing)) {
      throw new Error("computer control revocation is still in progress");
    }
  }
  // Orphaned controlHolder=user with no lease id can be cleared for reset/recover.
  if (
    existing.controlHolder === "user" &&
    !hasActiveComputerControl(existing) &&
    !existing.controlLeaseId
  ) {
    await clearInactiveUserComputerControl(deps.prisma, existing.id);
    existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    if (existing.controlHolder === "user" && !hasActiveComputerControl(existing)) {
      throw new Error("computer control revocation is still in progress");
    }
  }
  const botId = context.botId;
  if (!botId) throw new Error("computer replacement requires a bot id");
  if (hasActiveComputerControl(existing)) {
    throw new ComputerBusyError();
  }
  // Reset is the in-product recovery for a hung suspend. Recover and update still refuse
  // so they cannot destroy a computer that is only stuck, not requested as a Reset.
  if (existing.state === "suspending" && mode !== "reset") {
    throw new ComputerBusyError();
  }
  // Allow Reset on a stale "booting" or "suspending" row unless another bot still holds a live
  // lease. Dedicated computers never create an execution-lease row, so the foreign-lease check
  // alone cannot see an in-flight dedicated boot or idle stop. Refuse claim stamps younger than
  // an execution-lease TTL (not merely the boot-wait poll) so a slow dedicated provision or
  // suspend is not destroyed mid-flight. Also refuse while a run still uses the computer —
  // before claiming suspending — so rollback cannot bump @updatedAt under an in-flight boot.
  if (existing.state === "booting" || existing.state === "suspending") {
    if (await hasForeignExecutionLease(deps.prisma, computerId, botId)) {
      throw new ComputerBusyError();
    }
    if (!isAbandonedLifecycleClaim(existing.updatedAt)) {
      throw new ComputerBusyError();
    }
    const activeBootRun = await deps.prisma.run.findFirst({
      where: {
        status: { in: [...ACTIVE_RUN_STATUSES] },
        bot: { computerId },
      },
      select: { id: true },
    });
    if (activeBootRun) throw new ComputerBusyError();
  }

  // A computer whose engine is not configured here has no reachable machine: Reset and Recover
  // restore its last saved workspace without calling that engine. Update and a network-only
  // change are never an explicit Move, so they fail with the same sentence instead.
  let source: SandboxProvider | null;
  let engineMissing: MissingComputerProviderError | undefined;
  try {
    source = await owningSandbox(deps.sandbox, existing, context);
  } catch (error) {
    if (!(error instanceof MissingComputerProviderError)) throw error;
    source = null;
    engineMissing = error;
  }
  const chosenDefault = configuration?.connectionId === null;
  const choosingHost = configuration?.destination === "host";
  const connectionId =
    chosenDefault || choosingHost ? null : (configuration?.connectionId ?? existing.connectionId);
  const lostEngine = connectionId === null && !source;
  if (lostEngine && !chosenDefault && !choosingHost && mode === "update") throw engineMissing;
  // Choosing the deployment default, or losing the engine, starts on the deployment's own engine.
  const destination =
    target ??
    (choosingHost
      ? await owningSandbox(deps.sandbox, { kind: "desktop", connectionId: null }, context)
      : chosenDefault || lostEngine
        ? await deploymentEngine(
            deps,
            chosenDefault && configuration?.destination !== "sandbox",
            context,
          )
        : undefined);
  if (choosingHost && destination?.describe().kind !== "desktop")
    throw new MissingComputerProviderError("desktop", { resetAvailable: false });
  const moving =
    connectionId !== existing.connectionId || (destination !== undefined && destination !== source);
  // A chosen connection has no `destination`; its own engine takes the files.
  const receiver =
    destination ??
    (connectionId === existing.connectionId
      ? source
      : await owningSandbox(deps.sandbox, { connectionId, kind: existing.kind }, context));
  // Only an update gives up a working computer. Reset and Recover start from a broken one.
  if (mode === "update")
    await assertCanProvision(
      destination ?? deps.sandbox,
      {
        imageProfile: (configuration?.imageProfile ??
          existing.imageProfile ??
          "base") as ComputerRef["imageProfile"],
        connectionId,
        providerKind: existing.kind as ComputerRef["kind"],
      },
      context,
    );
  const previousState = existing.state;
  const now = new Date();
  const claimStamp = new Date(Math.max(now.getTime(), existing.updatedAt.getTime() + 1));
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: computerId,
      state: previousState,
      maintenanceId: existing.maintenanceId ?? null,
      // CAS the booting/suspending stamp so a concurrent live claim cannot be overwritten.
      ...(previousState === "booting" || previousState === "suspending"
        ? { updatedAt: existing.updatedAt }
        : {}),
      ...(previousState === "running" || !existing.homeEditedPaths
        ? {}
        : { homeEditedPaths: { equals: existing.homeEditedPaths } }),
      executionLeases: { none: { botId: { not: botId }, expiresAt: { gt: now } } },
      OR: [
        { controlHolder: { not: "user" } },
        { controlLeaseId: null },
        { controlLeaseExpiresAt: null },
        { controlLeaseExpiresAt: { lte: now } },
      ],
    },
    data: { state: "suspending", updatedAt: claimStamp },
  });
  if (claimed.count !== 1) throw new ComputerBusyError();
  // Re-check after the claim in case a run started between the pre-check and CAS.
  const activeRun = await deps.prisma.run.findFirst({
    where: {
      status: { in: [...ACTIVE_RUN_STATUSES] },
      ...(placementRunId ? { id: { not: placementRunId } } : {}),
      bot: { computerId },
    },
    select: { id: true },
  });
  if (activeRun) {
    await deps.prisma.computer.updateMany({
      where: { id: computerId, state: "suspending", updatedAt: claimStamp },
      data: { state: previousState },
    });
    throw new ComputerBusyError();
  }

  const oldRef = source && existing.providerRef ? toComputerRef(existing) : null;
  let untouched = true;
  try {
    // Retry the checkpoint even after an earlier update left the row in error.
    if (
      oldRef &&
      !(
        ["kubernetes", "remote-docker"].includes(existing.kind) &&
        ["stopped", "suspended"].includes(existing.state)
      ) &&
      (mode === "update" ||
        (computerRunsOnHost(existing) && mode === "reset") ||
        (existing.state === "running" && mode === "recover"))
    ) {
      try {
        await onProgress?.("saving");
        await source!.ensureWorkspaceReady?.(oldRef, context);
        await restoreEditedFiles(deps.home, source!, existing, oldRef, context);
        const revision = await checkpointComputerWorkspace(
          deps.home,
          source!,
          existing.homeKey,
          oldRef,
          context,
          moving || computerRunsOnHost(existing),
        );
        const recorded = await deps.prisma.computer.updateMany({
          where: { id: computerId, state: "suspending", updatedAt: claimStamp },
          data: {
            homeRevision: revision,
            ...(existing.homeEditedPaths?.length ? { homeEditedPaths: [] } : {}),
            updatedAt: claimStamp,
          },
        });
        if (recorded.count !== 1) throw new ComputerBusyError();
      } catch (error) {
        if (error instanceof ComputerBusyError) throw error;
        if (mode !== "recover") {
          throw error instanceof ComputerWorkspaceSaveError
            ? error
            : new ComputerWorkspaceSaveError(
                "save-failed",
                engineFailureReason(error) ?? "command-failed",
                { cause: error },
              );
        }
      }
    }
    // Files of a computer that stays on its host are not copied.
    if (receiver && (moving || !computerRunsOnHost(existing)))
      await assertWorkspaceFits(deps.home, receiver, existing.homeKey, context);
    await onProgress?.("recreating");
    untouched = false;
    if (source && oldRef) {
      await source.releaseScreen?.(oldRef, context).catch(() => undefined);
      try {
        await source.destroy(oldRef, context);
      } catch (error) {
        if (mode !== "recover") throw error;
      }
    }
    const stopped = await deps.prisma.computer.updateMany({
      where: {
        id: computerId,
        state: "suspending",
        updatedAt: claimStamp,
        maintenanceId: existing.maintenanceId ?? null,
      },
      data: {
        ...(configuration
          ? {
              ...(configuration.imageProfile !== undefined
                ? { imageProfile: configuration.imageProfile }
                : {}),
              ...(configuration.connectionId !== undefined
                ? { connectionId: configuration.connectionId }
                : {}),
              ...(choosingHost ? { connectionId: null } : {}),
              ...(configuration.networkEgress !== undefined
                ? { networkEgress: configuration.networkEgress }
                : {}),
            }
          : {}),
        sleepFailureReason: null,
        // Once the source is gone, a retry must reach the chosen destination, not revive it.
        ...(destination ? { kind: destination.describe().kind ?? existing.kind } : {}),
        state: "stopped",
        providerRef: null,
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlRunId: null,
        updatedAt: claimStamp,
      },
    });
    if (stopped.count !== 1) throw new ComputerBusyError();
    const ref = await provisionComputer(
      { ...deps, sandbox: destination ?? deps.sandbox },
      computerId,
      context,
      controlHolder,
      onProgress,
      moving,
    );
    // A lost engine always moves, so the saved workspace was written to the new computer.
    if (!source) await noteRestoredWorkspace(deps, context, botId).catch(() => undefined);
    return ref;
  } catch (error) {
    // A copy that is too large says nothing about the computer, which goes on working.
    const stillWorks =
      untouched &&
      error instanceof ComputerWorkspaceSaveError &&
      error.reason === "too-large" &&
      previousState !== "booting" &&
      previousState !== "suspending";
    await deps.prisma.computer
      .updateMany({
        where: {
          id: computerId,
          updatedAt: claimStamp,
          maintenanceId: existing.maintenanceId ?? null,
        },
        data: { state: stillWorks ? previousState : "error" },
      })
      .catch(() => undefined);
    throw error;
  }
}
