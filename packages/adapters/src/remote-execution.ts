import { randomUUID } from "node:crypto";
import type { AdapterContext, ComputerRef, SandboxProvider } from "@ardurbot/adapter-kit";
import { canonicalDispatchJson } from "@ardurbot/contracts";
import {
  classifyRemoteTool,
  effectiveRemoteAuthority,
  peerHoldBoundEffect,
  type RemotePolicyDecision,
  remotePermissionExpansion,
} from "@ardurbot/core";
import type {
  DeviceApprovalBinding,
  ExternalEffect,
  Prisma,
  PrismaClient,
  Run,
} from "@ardurbot/db";
import {
  auditDevice,
  DeviceRequestError,
  deviceDigest,
  evaluateRemoteExecution,
  loadRemoteAuthority,
  requireDispatchEnabled,
} from "@ardurbot/db";
import type { BoundApprovalRoute } from "./approval-effect.js";
import {
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  limitedToolName,
} from "./approval-effect.js";
import { BACKGROUND_WORK_PROBE, cancelComputerRunWorkArgv } from "./computer-idle.js";
import { integrationApprovalDetailsForCall, mcpGrantForBot } from "./integration-access.js";

/** A cancelled model turn is not proof that its background shell or browser stopped. */
export async function stopRemoteComputerWork(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  computerId: string,
  runId: string,
  context: AdapterContext,
): Promise<boolean> {
  const cleanup = { ...context, cancelRunWork: true, signal: AbortSignal.timeout(30_000) };
  try {
    let cancelled = false;
    for await (const event of sandbox.execute(
      computer,
      { argv: cancelComputerRunWorkArgv(computerId, runId), timeoutMs: 15_000 },
      cleanup,
    )) {
      if (event.type === "exit") cancelled = event.code === 0;
    }
    if (!cancelled) return false;
    let idle = false;
    let output = "";
    for await (const event of sandbox.execute(
      computer,
      {
        argv: [
          "bash",
          "-c",
          BACKGROUND_WORK_PROBE,
          "ardurbot-background-probe",
          `${computerId}-${runId}`,
        ],
        timeoutMs: 10_000,
      },
      cleanup,
    )) {
      if (event.type === "exit") idle = event.code === 1;
      if (event.type === "stdout") output += event.data;
    }
    if (!idle || output.trim() !== "ardurbot-background-idle") return false;
    if (cleanup.screenLeaseId) await sandbox.releaseScreen?.(computer, cleanup);
    return true;
  } catch {
    return false;
  }
}

export const REMOTE_APPROVAL_MARKER = "__ardurbotCatalogTool";
export class DispatchStopRequested extends Error {
  constructor() {
    super("Stopping this task; completed actions stay completed.");
  }
}
export async function currentRemoteDecision(prisma: PrismaClient, runId: string, tool: string) {
  const run = await prisma.run.findUnique({ where: { id: runId } });
  if (!run) throw new Error("This task is no longer available.");
  if (run.cancelRequestedAt) throw new DispatchStopRequested();
  // A later reply can narrow an already running parent's authority, including existing children.
  const parents =
    run.remoteRootTaskId && run.remoteRootTaskId !== run.taskId
      ? await prisma.run.findMany({
          where: { taskId: run.remoteRootTaskId, userId: run.userId, spaceId: run.spaceId },
        })
      : [];
  if (parents.some((parent) => parent.cancelRequestedAt)) throw new DispatchStopRequested();
  let waiting: Extract<RemotePolicyDecision, { allowed: false }> | null = null;
  for (const id of new Set(
    [
      run.originDeviceGrantId,
      ...(run.remoteDeviceGrantIds ?? []),
      ...parents.flatMap((parent) => [parent.originDeviceGrantId, ...parent.remoteDeviceGrantIds]),
    ].filter((id): id is string => Boolean(id)),
  )) {
    const decision = await evaluateRemoteExecution(
      prisma,
      { ...run, originDeviceGrantId: id },
      tool,
    );
    if (decision.allowed) continue;
    // One device that is refused outright decides for all; missing rights weigh more than presence.
    if (!decision.askAtHome) return decision;
    if (!waiting || (waiting.kind === "presence" && decision.kind === "authority"))
      waiting = decision;
  }
  return waiting ?? { allowed: true as const };
}

/** True only for an answer the task's owner gave in the app, never for one from a paired device. */
export async function allowedAtHome(
  prisma: PrismaClient,
  run: Pick<Run, "id" | "userId">,
  effectId: string,
): Promise<boolean> {
  const [effect, binding] = await Promise.all([
    prisma.externalEffect.findUnique({ where: { id: effectId } }),
    prisma.deviceApprovalBinding.findUnique({ where: { effectId } }),
  ]);
  return (
    effect?.runId === run.id &&
    effect.decision === "allow" &&
    effect.decisionByUserId === run.userId &&
    !binding?.answeredByGrantId
  );
}
/** Built-ins have a deployment-local resource boundary, just as connectors have a revisioned resource. */
export function remoteBuiltinApprovalRoute(
  run: { originDeviceGrantId?: string | null; botId: string },
  toolName: string,
  builtin: boolean,
): BoundApprovalRoute | undefined {
  return run.originDeviceGrantId && builtin
    ? { connectorId: "builtin", resourceId: run.botId, resourceRevision: 1, toolName }
    : undefined;
}
export function approvalRequestRoute(request: unknown): BoundApprovalRoute | undefined {
  return (
    boundDirectApprovalDetails(request, REMOTE_APPROVAL_MARKER)?.route ??
    catalogApprovalDetails(request, REMOTE_APPROVAL_MARKER)?.route
  );
}
export async function bindDeviceApproval(prisma: PrismaClient, run: Run, effect: ExternalEffect) {
  // Legacy envelopes without a resolved route are deliberately not promoted to remote approvals.
  if (!approvalRequestRoute(effect.request)) return;
  const home = await prisma.instanceIdentity.findUnique({ where: { id: "home" } });
  if (!home) return;
  return prisma.deviceApprovalBinding.upsert({
    where: { effectId: effect.id },
    create: {
      effectId: effect.id,
      instanceId: home.instanceId,
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      taskId: run.taskId,
      runId: run.id,
      originDeviceGrantId: run.originDeviceGrantId ?? "",
      requestFingerprint: deviceDigest(canonicalDispatchJson(effect.request)),
      nonce: randomUUID(),
      expiresAt: new Date(Date.now() + 15 * 60_000),
    },
    update: {},
  });
}
export type DeviceApprovalAnswer = Pick<
  DeviceApprovalBinding,
  "effectId" | "nonce" | "requestFingerprint"
> & { grantId: string; instanceId: string; decision?: "allow" | "deny" };
export async function validateDeviceApproval(
  tx: Prisma.TransactionClient,
  effect: { id: string; request: unknown; kind: string; runId: string },
  input: DeviceApprovalAnswer,
) {
  const fail = () =>
    new DeviceRequestError("This approval changed or expired; review it again at home.", 409);
  const [binding, grant, run] = await Promise.all([
    tx.deviceApprovalBinding.findUnique({ where: { effectId: effect.id } }),
    tx.deviceGrant.findFirst({
      where: { id: input.grantId, instanceId: input.instanceId, revokedAt: null },
    }),
    tx.run.findUnique({ where: { id: effect.runId } }),
  ]);
  if (grant) await requireDispatchEnabled(tx, grant.spaceId);
  const route = approvalRequestRoute(effect.request);
  if (!binding || (!route && effect.kind !== "peer_hold"))
    throw new DeviceRequestError("This older approval must be answered at home.");
  if (
    !grant ||
    (grant.kind === "channel" && binding.originDeviceGrantId !== grant.id) ||
    !run ||
    input.effectId !== effect.id ||
    binding.instanceId !== input.instanceId ||
    binding.spaceId !== grant.spaceId ||
    binding.userId !== grant.userId ||
    binding.runId !== run.id ||
    binding.taskId !== run.taskId ||
    binding.botId !== run.botId ||
    binding.answeredAt ||
    binding.executedAt ||
    binding.expiresAt <= new Date() ||
    binding.nonce !== input.nonce ||
    binding.requestFingerprint !== input.requestFingerprint ||
    binding.requestFingerprint !== deviceDigest(canonicalDispatchJson(effect.request))
  )
    throw fail();
  if (
    !effectiveRemoteAuthority(await loadRemoteAuthority(tx, grant, run.botId)).includes("approve")
  )
    throw new DeviceRequestError("Answer this approval at home.");
  // Another device that sent the task may have fewer rights than this one. A yes that one of them
  // may not give would be used up for nothing, so the card stays open for home.
  const requireRights = async (tool: string) => {
    await requireDeviceRights(tx as PrismaClient, run, grant.id, tool);
    const decision = await currentRemoteDecision(tx as PrismaClient, run.id, tool).catch(
      (error) => {
        throw error instanceof DispatchStopRequested ? fail() : error;
      },
    );
    if (!decision.allowed) throw new DeviceRequestError(decision.reason);
  };
  if (effect.kind === "peer_hold") {
    const owner = await tx.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { ownerUserId: true },
    });
    if (grant.kind === "channel" || owner?.ownerUserId !== grant.userId)
      throw new DeviceRequestError("Answer this approval at home.");
    const bound = peerHoldBoundEffect(effect.request);
    if (input.decision !== "deny" && bound.kind === "bound")
      await requireRights(bound.effect.toolName ?? bound.effect.kind);
  } else if (!route) {
    throw fail();
  } else {
    const tool = limitedToolName(route);
    if (
      grant.kind === "channel" &&
      (classifyRemoteTool(tool) !== "ordinary" || remotePermissionExpansion(tool))
    )
      throw new DeviceRequestError("Approve this at home.");
    if (input.decision !== "deny") await requireRights(tool);
    if (route.connectorId === "mcp") {
      const assignment = await mcpGrantForBot(tx as PrismaClient, run, route.resourceId);
      if (!assignment || route.resourceRevision !== assignment.server.revision) throw fail();
      const detail = boundDirectApprovalDetails(effect.request, REMOTE_APPROVAL_MARKER);
      const catalog = catalogApprovalDetails(effect.request, REMOTE_APPROVAL_MARKER);
      const args = detail?.args ?? (catalog?.args.arguments as Record<string, unknown> | undefined);
      if (
        !args ||
        (await integrationApprovalDetailsForCall(tx as PrismaClient, route, run, args))
          ?.approval === "disabled"
      )
        throw fail();
    } else if (route.connectorId === "builtin") {
      if (route.resourceId !== run.botId || route.resourceRevision !== 1) throw fail();
    } else {
      // Connector adapters without a revocable resource/revision contract need a home review.
      throw new DeviceRequestError("Review this connector approval at home.");
    }
  }
  const used = await tx.deviceApprovalBinding.updateMany({
    where: {
      effectId: effect.id,
      nonce: input.nonce,
      answeredAt: null,
      expiresAt: { gt: new Date() },
    },
    data: { answeredAt: new Date(), answeredByGrantId: grant.id },
  });
  if (used.count !== 1) throw fail();
  // The answer does not add this device to the task. Its limits would stay with everything that
  // follows, also in a task from home.
  await auditDevice(
    tx,
    grant.kind === "channel" ? "approval.channel.answered" : "approval.device.answered",
    {
      instanceId: grant.instanceId,
      userId: grant.userId,
      spaceId: grant.spaceId,
      grantId: grant.id,
      taskId: run.taskId,
      effectId: effect.id,
    },
  );
}
async function requireDeviceRights(prisma: PrismaClient, run: Run, grantId: string, tool: string) {
  const decision = await evaluateRemoteExecution(
    prisma,
    { ...run, originDeviceGrantId: grantId },
    tool,
  );
  if (!decision.allowed) throw new DeviceRequestError(decision.reason);
}
/** The device that said yes must still have the right to this action when it runs. */
export async function requireAnsweringDevice(
  prisma: PrismaClient,
  effectId: string,
  runId: string,
  tool: string,
) {
  const binding = await prisma.deviceApprovalBinding.findUnique({ where: { effectId } });
  if (!binding?.answeredByGrantId) return;
  const run = await prisma.run.findUnique({ where: { id: runId } });
  if (!run) throw new Error("This task is no longer available.");
  await requireDeviceRights(prisma, run, binding.answeredByGrantId, tool);
}
export async function revalidateDeviceApprovalExecution(
  prisma: PrismaClient,
  effectId: string,
  runId: string,
  tool: string,
) {
  const binding = await prisma.deviceApprovalBinding.findUnique({ where: { effectId } });
  if (!binding?.answeredByGrantId) return;
  if (binding.expiresAt <= new Date()) throw new ApprovalExpiredError();
  const effect = await prisma.externalEffect.findUniqueOrThrow({ where: { id: effectId } });
  if (
    binding.executedAt ||
    binding.runId !== runId ||
    binding.requestFingerprint !== deviceDigest(canonicalDispatchJson(effect.request))
  )
    throw new DeviceRequestError("This approval changed or expired; review it again at home.", 409);
  await requireAnsweringDevice(prisma, effectId, runId, tool);
  const decision = await currentRemoteDecision(prisma, runId, tool);
  if (!decision.allowed) throw new DeviceRequestError(decision.reason);
  const used = await prisma.deviceApprovalBinding.updateMany({
    where: { effectId, executedAt: null, expiresAt: { gt: new Date() } },
    data: { executedAt: new Date() },
  });
  if (used.count !== 1)
    throw new DeviceRequestError("This approval was already used; review it again at home.", 409);
}

/** Distinguish expiry from other authority failures without parsing user-facing text. */
export class ApprovalExpiredError extends DeviceRequestError {
  constructor() {
    super("This approval changed or expired; review it again at home.", 409);
  }
}

/** Tools that run without the executor's approval card, so nobody could be asked about them. */
const TOOLS_WITHOUT_CARD = new Set([
  "ask_user",
  "list_bots",
  "request_takeover",
  "run_subagent",
  "search_connectors",
]);

/**
 * The remote ceiling for one tool: "allowed", or "ask" when only the owner at home can allow it.
 * Anything else is refused with a reason the bot can pass on.
 */
export async function remoteCeiling(
  prisma: PrismaClient,
  runId: string,
  tool: string,
): Promise<"allowed" | "ask"> {
  const decision = await currentRemoteDecision(prisma, runId, tool);
  if (decision.allowed) return "allowed";
  if (!decision.askAtHome) throw new DeviceRequestError(decision.reason);
  if (TOOLS_WITHOUT_CARD.has(tool))
    throw new DeviceRequestError(`A task from this device may not use ${tool}. Go on without it.`);
  return "ask";
}

export function deviceThreadProjection(value: unknown, spaceId?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => deviceThreadProjection(item, spaceId));
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(record).map(([key, v]) => [
      key,
      record.kind === "ask" && key === "actions" && Array.isArray(v)
        ? v
            .filter((action) => action.id !== "always")
            .map((item) => deviceThreadProjection(item, spaceId))
        : key === "spaces" && spaceId && Array.isArray(v)
          ? v
              .filter((space) => space.id === spaceId)
              .map((item) => deviceThreadProjection(item, spaceId))
          : deviceThreadProjection(v, spaceId),
    ]),
  );
}
