import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { AdapterContext } from "@ardurbot/adapter-kit";
import { McpComputerNotConnectedError, runsForPersonInControl } from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import { ComputerConnectionSettingsSchema, computerRunsOnHost } from "@ardurbot/contracts";
import type { BoardRun, BoardRunResult } from "@ardurbot/contracts/board";
import { BoardError, BoardRunResultSchema } from "@ardurbot/contracts/board";
import { FleetReachabilityReasonSchema } from "@ardurbot/contracts/fleet";
import type { HostFrame, HostOperation, HostRequest } from "@ardurbot/contracts/host-bridge";
import {
  HOST_HEALTH_ACCEPT_HEADER,
  HOST_HEALTH_ACCEPTED,
  HOST_WRITE_FRAME_BYTES,
  HostOperationSchema,
  HostRuntimePinSchema,
} from "@ardurbot/contracts/host-bridge";
import { isDesktopComposeStack } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { requireMembership } from "@ardurbot/db";
import type { HostWire } from "@ardurbot/host-runtime/bridge-wire";
import { receiveFrames, wsWire } from "@ardurbot/host-runtime/bridge-wire";
import { isKubernetesMaintenanceCommand } from "@ardurbot/host-runtime/fleet/kubernetes-files";
import type { HostStreamFrame } from "@ardurbot/host-runtime/host-client";
import { knownLoopbackGuardPorts } from "@ardurbot/host-runtime/host-guardrails";
import { RuntimeQueue } from "@ardurbot/host-runtime/runtimes/native-process";
import { hostTokenMatches, hostWorkerToken } from "@ardurbot/host-runtime/worker-auth";
import { WebSocketServer } from "ws";
import { HostHub } from "./host-hub.js";
import { authorizeHostMcp } from "./host-mcp-authorization.js";
import type { LocalToolPrograms } from "./local-tool-programs.js";

export function hostTokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
export class HostBridge {
  readonly hub: HostHub;
  private readonly fleetRequests = new Map<string, string>();
  private readonly ownerBoardRequests = new Set<string>();
  private readonly ownerFiles = new WeakMap<HostRequest, Actor>();
  private readonly settingsRequests = new WeakSet<HostRequest>();
  constructor(
    private readonly prisma: PrismaClient,
    private readonly encryptionKey: string,
    /** The tool programs of this computer, when no separate host service runs them. */
    private readonly localPrograms?: LocalToolPrograms,
  ) {
    this.hub = new HostHub((request, ownerId, generation) =>
      this.authorize(request, ownerId, generation),
    );
  }
  async pair(userId: string) {
    const token = randomBytes(32).toString("base64url");
    // The paired host agent denies these loopback ports in addition to its own apiUrl:
    // the stack's database and sandbox supervisor. Derived from this process's
    // configuration — the same sources guardrailConfigFromEnv uses in-process — never
    // hardcoded; a remote database or supervisor contributes nothing.
    const guardPorts = knownLoopbackGuardPorts(process.env);
    const former = await this.prisma.$transaction(async (tx) => {
      // Writing the unchanged owner locks the row, so the server cannot change hands meanwhile.
      const owner = await tx.deploymentSettings.updateMany({
        where: { id: "default", ownerUserId: userId },
        data: { ownerUserId: userId },
      });
      if (owner.count === 0)
        throw new Error("Only the deployment owner can connect this computer.");
      // Only the owner reaches this, so another person's computer is one of a former owner.
      const removed = await tx.hostRegistration.deleteMany({
        where: { id: "default", userId: { not: userId } },
      });
      // Creation is deliberately not an upsert: a second desktop cannot silently replace the first.
      await tx.hostRegistration.create({
        data: { id: "default", userId, tokenHash: hostTokenHash(token), generation: randomUUID() },
      });
      // Setting up the desktop app's own host chooses it for new computers, unless the owner
      // already chose Docker.
      if (isDesktopComposeStack())
        await tx.deploymentSettings.updateMany({
          where: { id: "default", computerHost: null },
          data: { computerHost: "this-mac" },
        });
      return removed.count > 0;
    });
    if (former) this.hub.detach();
    return { token, guardPorts };
  }
  async disconnect(userId: string) {
    const removed = await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.hostRegistration.deleteMany({ where: { id: "default", userId } });
      // On the desktop app's own stack only Set up chooses the host, so Disconnect undoes it —
      // but only its own registration's Disconnect, never a caller who owned no registration.
      if (isDesktopComposeStack() && deleted.count > 0)
        await tx.deploymentSettings.updateMany({
          where: { id: "default", computerHost: "this-mac" },
          data: { computerHost: null },
        });
      return deleted.count > 0;
    });
    if (removed) this.hub.detach();
    return { ok: true as const };
  }
  async registrationFor(authorization: string | undefined) {
    const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (!token) return null;
    const registration = await this.prisma.hostRegistration.findUnique({
      where: { id: "default" },
    });
    if (!registration || !hostTokenMatches(hostTokenHash(token), registration.tokenHash))
      return null;
    const deployment = await this.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    });
    return deployment?.ownerUserId === registration.userId ? registration : null;
  }
  async status(userId: string) {
    const row = await this.prisma.hostRegistration.findUnique({ where: { id: "default" } });
    const configured = row?.userId === userId;
    return {
      configured,
      roots: configured ? row.hostRoots : [],
      connected: configured && this.hub.connected,
      health: configured ? this.hub.health : null,
    };
  }
  /** Where the owner's local tool programs run: on the paired computer, or else right here. */
  async programHost(userId: string) {
    const { configured, connected } = await this.status(userId);
    if (configured || !(await this.localPrograms?.available(userId)))
      return { configured, connected, local: false };
    return { configured: true, connected: true, local: true };
  }
  /** Call after a tool server was changed or removed. A paired computer asks by itself. */
  toolServersChanged(userId: string) {
    this.localPrograms?.changed(userId);
  }
  private async authorizeLocalProgram(request: HostRequest, settingsRequest: boolean) {
    if (!(await this.programHost(request.scope.userId)).local) return false;
    const deployment = await this.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    });
    if (deployment?.ownerUserId !== request.scope.userId) return false;
    try {
      await requireMembership(this.prisma, request.scope.userId, request.scope.spaceId);
    } catch {
      return false;
    }
    return authorizeHostMcp(this.prisma, request, settingsRequest);
  }
  /** Frames of a worker. A call to a tool program of this computer never leaves this process. */
  private async fromWorker(wire: HostWire, frame: HostFrame) {
    const local = this.localPrograms;
    if (!local) return this.hub.fromWorker(wire, frame);
    if (frame.type === "request") {
      if (!("serverId" in frame.operation)) return this.hub.fromWorker(wire, frame);
      const signal = local.begin(wire, frame.id);
      if (!signal) throw new Error("Repeated worker request.");
      if (!(await this.programHost(frame.scope.userId)).local) {
        local.release(wire, frame.id);
        // The connection was lost in the meantime, so nobody waits for an answer.
        if (signal.aborted) return;
        return this.hub.fromWorker(wire, frame);
      }
      // Not awaited: the same connection still has to deliver a cancellation.
      void local
        .answer(wire, frame, signal, () => this.authorizeLocalProgram(frame, false))
        .catch(() => wire.close());
      return;
    }
    if ("id" in frame && local.owns(wire, frame.id)) {
      if (frame.type === "cancel") local.cancel(wire, frame.id);
      return;
    }
    return this.hub.fromWorker(wire, frame);
  }
  /** Only owner-authenticated API handlers mint setup requests; workers cannot mint these grants. */
  async *fleetRequest(
    operation: HostOperation,
    context: Partial<AdapterContext>,
  ): AsyncIterable<HostStreamFrame> {
    if (!context.userId || !context.spaceId) throw new Error("Owner context is required.");
    const request: HostRequest = {
      v: 1,
      type: "request",
      id: randomUUID(),
      scope: {
        userId: context.userId,
        spaceId: context.spaceId,
        botId: context.botId ?? "fleet",
        runId: context.runId ?? randomUUID(),
      },
      operation,
    };
    const queue = new RuntimeQueue<HostStreamFrame>();
    let ended = false;
    const wire = {
      send: async (frame: Parameters<HostHub["fromWorker"]>[1]) => {
        if (frame.type === "stream") queue.push(frame);
        else if (frame.type === "end") {
          ended = true;
          const engine = FleetReachabilityReasonSchema.safeParse(frame.problem?.engineReason);
          queue.end(
            frame.problem
              ? new Error(
                  engine.success
                    ? engine.data
                    : "Host operation is unavailable; test the host connection.",
                )
              : undefined,
          );
        }
      },
      close: () => queue.end(new Error("Host operation stopped.")),
    };
    if (!context.runId) this.fleetRequests.set(request.id, JSON.stringify(request));
    const abort = () => this.hub.cancel(request.id, wire);
    context.signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.hub.request(request, wire);
      for await (const frame of queue) {
        yield frame;
        await this.hub.fromWorker(wire, { v: 1, type: "ack", id: request.id, seq: frame.seq });
      }
    } finally {
      if (!ended) abort();
      context.signal?.removeEventListener("abort", abort);
      this.fleetRequests.delete(request.id);
    }
  }
  async fleetResult(operation: HostOperation, context: Partial<AdapterContext>) {
    let result: unknown;
    for await (const frame of this.fleetRequest(operation, context))
      if (frame.channel === "result") result = frame.data;
    return result;
  }
  async runBoard(
    input: BoardRun,
    scope: { userId: string; spaceId: string; signal?: AbortSignal },
  ): Promise<BoardRunResult> {
    const id = randomUUID();
    const request: HostRequest = {
      v: 1,
      type: "request",
      id,
      scope: { userId: scope.userId, spaceId: scope.spaceId, botId: "board", runId: id },
      operation: { op: "board.run", request: input },
    };
    this.ownerBoardRequests.add(id);
    let wire: HostWire | undefined;
    const abort = () => {
      if (wire) this.hub.cancel(id, wire);
    };
    try {
      scope.signal?.throwIfAborted();
      return await new Promise<BoardRunResult>((resolve, reject) => {
        let stdout = "";
        let result: BoardRunResult | undefined;
        wire = {
          close: () =>
            reject(
              new BoardError({
                code: "command_failed",
                message: "Open the desktop app to use this board.",
              }),
            ),
          send: async (frame) => {
            if (frame.type === "stream") {
              if (frame.channel === "stdout") stdout += String(frame.data);
              if (frame.channel === "result") result = BoardRunResultSchema.parse(frame.data);
              await this.hub.fromWorker(wire!, { v: 1, type: "ack", id, seq: frame.seq });
            } else if (frame.type === "end") {
              if (frame.problem || !result)
                reject(
                  new BoardError({
                    code: "command_failed",
                    message: "Open the desktop app to use this board.",
                  }),
                );
              else resolve(result.ok && stdout ? { ...result, stdout } : result);
            }
          },
        };
        scope.signal?.addEventListener("abort", abort, { once: true });
        void this.hub.request(request, wire).catch(reject);
      });
    } finally {
      this.ownerBoardRequests.delete(id);
      scope.signal?.removeEventListener("abort", abort);
      if (wire) this.hub.closeWorker(wire);
    }
  }
  private async authorizeBoard(request: HostRequest, ownerId: string, generation: string) {
    if (request.operation.op !== "board.run") return false;
    const op = request.operation.request;
    const [registration, deployment, member] = await Promise.all([
      this.prisma.hostRegistration.findUnique({ where: { id: "default" } }),
      this.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
      this.prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: request.scope.spaceId, userId: ownerId } },
      }),
    ]);
    if (
      registration?.generation !== generation ||
      registration.userId !== ownerId ||
      deployment?.ownerUserId !== ownerId ||
      !member
    )
      return false;
    const manual = this.ownerBoardRequests.has(request.id);
    if (manual) {
      const user = await this.prisma.user.findUnique({
        where: { id: ownerId },
        select: { name: true },
      });
      if (op.actor !== (user?.name.trim() || "Owner")) return false;
    } else {
      if (op.action === "export" || (op.action === "init" && op.workspace?.kind !== "space"))
        return false;
      let run = await this.prisma.run.findFirst({
        where: {
          id: request.scope.runId,
          botId: request.scope.botId,
          spaceId: request.scope.spaceId,
          userId: ownerId,
          status: "running",
          cancelRequestedAt: null,
        },
        include: { bot: { include: { computer: true } } },
      });
      if (!run) {
        run = await this.prisma.run.findFirst({
          where: {
            id: request.scope.runId,
            botId: request.scope.botId,
            spaceId: request.scope.spaceId,
            userId: ownerId,
            status: { in: ["completed", "failed", "cancelled"] },
            boardCommentedAt: null,
          },
          include: { bot: { include: { computer: true } } },
        });
        if (!run?.boardItemId || op.action !== "command" || op.workspaceId !== run.boardWorkspaceId)
          return false;
        const argv = op.argv;
        const read =
          JSON.stringify(argv) ===
            JSON.stringify([
              "show",
              "--include-comments",
              "--include-dependents",
              run.boardItemId,
            ]) ||
          JSON.stringify(argv) === JSON.stringify(["history", run.boardItemId, "--limit", "100"]);
        const comment =
          argv.length === 5 &&
          argv[0] === "comments" &&
          argv[1] === "add" &&
          argv[2] === "--" &&
          argv[3] === run.boardItemId &&
          argv[4]?.startsWith(`[Run ${run.id}] `);
        const close =
          run.status === "completed" &&
          run.boardCloseWhenDone &&
          JSON.stringify(argv) ===
            JSON.stringify(["close", run.boardItemId, "--reason", "Bot reported done"]);
        if (!read && !comment && !close) return false;
      }
      if (
        !run ||
        run.bot.spaceId !== request.scope.spaceId ||
        op.actor !== `bot:${run.bot.name}` ||
        !computerRunsOnHost(run.bot.computer)
      )
        return false;
    }
    if (op.action === "discover") return true;
    if (!op.workspaceId || !op.workspace) return false;
    const workspace = await this.prisma.boardWorkspace.findFirst({
      where: {
        id: op.workspaceId,
        spaceId: request.scope.spaceId,
        ownerUserId: ownerId,
        enabled: true,
      },
    });
    if (
      !workspace ||
      workspace.kind !== op.workspace.kind ||
      (op.action === "init" && workspace.prefix !== op.prefix)
    )
      return false;
    return (
      op.workspace.kind === "space" ||
      (op.workspace.path === workspace.path && registration.hostRoots.includes(workspace.path))
    );
  }
  /** In-process grants cannot be supplied by a worker or a renderer. No bot run is fabricated. */
  async ownerFile(actor: Actor, operation: HostOperation, signal?: AbortSignal) {
    if (!actor.isDeploymentOwner || !operation.op.startsWith("computer.files."))
      throw new Error("Only the deployment owner can edit registered folders.");
    const id = randomUUID();
    const request: HostRequest = {
      v: 1,
      type: "request",
      id,
      scope: { userId: actor.userId, spaceId: actor.spaceId, botId: "ide", runId: id },
      operation: HostOperationSchema.parse(operation),
    };
    this.ownerFiles.set(request, actor);
    const chunks: Buffer[] = [];
    let result: unknown;
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const ended = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const worker: HostWire = {
      send: async (frame) => {
        if (frame.type === "end") {
          if (frame.problem) reject(new Error(frame.problem.reason));
          else resolve();
        } else if (frame.type === "stream") {
          if (frame.channel === "file" && typeof frame.data === "string")
            chunks.push(Buffer.from(frame.data, "base64"));
          else if (frame.channel === "result") result = frame.data;
          else throw new Error("Unexpected host file response.");
          await this.hub.fromWorker(worker, { v: 1, type: "ack", id, seq: frame.seq });
        }
      },
      close: () => reject(new Error("Host service disconnected.")),
    };
    const cancel = () => this.hub.cancel(id, worker);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      await Promise.all([this.hub.request(request, worker), ended]);
      return { bytes: new Uint8Array(Buffer.concat(chunks)), result };
    } finally {
      signal?.removeEventListener("abort", cancel);
      this.hub.closeWorker(worker);
      this.ownerFiles.delete(request);
    }
  }
  private async authorize(request: HostRequest, ownerId: string, generation: string) {
    if (request.scope.userId !== ownerId) return false;
    if (request.operation.op === "board.run")
      return this.authorizeBoard(request, ownerId, generation);
    if (request.operation.op === "import.scan" || request.operation.op === "import.read") {
      // Owner settings jobs have no bot or run. An ordinary run cannot acquire this scope.
      if (request.scope.botId !== "owner-import" || !request.scope.runId.startsWith("import-"))
        return false;
      const [registration, deployment, member] = await Promise.all([
        this.prisma.hostRegistration.findUnique({ where: { id: "default" } }),
        this.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
        this.prisma.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: request.scope.spaceId, userId: ownerId } },
        }),
      ]);
      return (
        registration?.generation === generation &&
        registration.userId === ownerId &&
        deployment?.ownerUserId === ownerId &&
        member?.role === "owner"
      );
    }
    const [registration, deployment] = await Promise.all([
      this.prisma.hostRegistration.findUnique({ where: { id: "default" } }),
      this.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
    ]);
    if (
      registration?.generation !== generation ||
      registration.userId !== ownerId ||
      deployment?.ownerUserId !== ownerId
    )
      return false;
    if (request.operation.op === "computer.terminal") {
      const op = request.operation;
      const action = op.action;
      const [member, bot] = await Promise.all([
        this.prisma.spaceMember.findFirst({
          where: { spaceId: request.scope.spaceId, userId: ownerId },
        }),
        this.prisma.bot.findFirst({
          where: {
            id: request.scope.botId,
            userId: ownerId,
            spaceId: request.scope.spaceId,
            archivedAt: null,
          },
          include: { computer: true },
        }),
      ]);
      const computer = bot?.computer;
      if (
        !member ||
        !computer ||
        !computerRunsOnHost(computer) ||
        computer.spaceId !== request.scope.spaceId ||
        computer.homeKey !== op.homeKey ||
        (computer.scope === "team"
          ? computer.scopeKey !== `team:${request.scope.spaceId}`
          : computer.scope !== "dedicated" || computer.userId !== ownerId) ||
        this.hub.health?.capabilities?.hostTerminal?.generation !== action.hostGeneration
      )
        return false;
      // Cleanup must remain possible after lease loss, sleep, or a changed control fence.
      if (action.type === "close" || action.type === "revoke") return true;
      return (
        runsForPersonInControl(computer) &&
        !computer.maintenanceId &&
        computer.controlBotId === bot.id &&
        computer.controlLeaseId === action.leaseId &&
        computer.controlFence === action.fence &&
        computer.providerRef === action.generation &&
        action.expiresAt > Date.now() &&
        action.expiresAt <= (computer.controlLeaseExpiresAt?.getTime() ?? 0)
      );
    }
    const owner = this.ownerFiles.get(request);
    const settingsRequest = this.settingsRequests.has(request);
    if (owner || settingsRequest) {
      try {
        await requireMembership(this.prisma, request.scope.userId, request.scope.spaceId);
      } catch {
        return false;
      }
    }
    if (owner) {
      const op = request.operation;
      if (!op.op.startsWith("computer.files.") || !("path" in op) || typeof op.path !== "string")
        return false;
      const filePath = op.path;
      const paths = this.hub.health?.platform === "win32" ? path.win32 : path.posix;
      return (
        paths.isAbsolute(filePath) &&
        registration.hostRoots.some((root) => {
          const relative = paths.relative(root, filePath);
          return (
            relative === "" ||
            (!relative.startsWith(`..${paths.sep}`) &&
              relative !== ".." &&
              !paths.isAbsolute(relative))
          );
        })
      );
    }
    if ("editor" in request.operation && request.operation.editor) return false;
    if ("serverId" in request.operation)
      return authorizeHostMcp(this.prisma, request, settingsRequest);
    if (
      request.operation.op.startsWith("computer.remote.") ||
      ("maintenanceId" in request.operation && !!request.operation.maintenanceId) ||
      this.fleetRequests.has(request.id)
    )
      return this.authorizeRemote(request, ownerId, generation);
    const turn = request.operation.op === "runtime.turn" ? request.operation.request : null;
    const sourceRunId =
      turn?.providerPurpose === "summary" &&
      turn.providerSourceRunId &&
      turn.runId === request.scope.runId &&
      turn.runId === `brief-${turn.providerSourceRunId}` &&
      turn.providerBriefAttemptedAt &&
      turn.providerBroker
        ? turn.providerSourceRunId
        : null;
    const brief = sourceRunId
      ? await this.prisma.botBrief.findUnique({
          where: {
            botId_threadId: { botId: request.scope.botId, threadId: turn!.threadId },
          },
        })
      : null;
    if (
      sourceRunId &&
      (brief?.pendingRunId !== sourceRunId ||
        brief.attemptedAt?.toISOString() !== turn!.providerBriefAttemptedAt ||
        !brief.leaseExpiresAt ||
        brief.leaseExpiresAt <= new Date() ||
        brief.spaceId !== request.scope.spaceId ||
        brief.userId !== ownerId)
    )
      return false;
    if (turn?.providerPurpose === "summary" && !sourceRunId) return false;
    const run = await this.prisma.run.findFirst({
      where: {
        id: sourceRunId ?? request.scope.runId,
        botId: request.scope.botId,
        spaceId: request.scope.spaceId,
        userId: ownerId,
        ...(sourceRunId
          ? {
              status: {
                in: ["completed", "failed", "cancelled", "waiting_input", "waiting_takeover"],
              },
            }
          : { status: "running", cancelRequestedAt: null }),
      },
      include: { bot: { include: { computer: true } } },
    });
    if (!run || !computerRunsOnHost(run.bot.computer) || run.bot.spaceId !== request.scope.spaceId)
      return false;
    if ("homeKey" in request.operation && run.bot.computer?.homeKey !== request.operation.homeKey)
      return false;
    if (request.operation.op === "runtime.turn") {
      const turn = request.operation.request;
      const grant = turn.providerBroker;
      if (
        turn.runId !== request.scope.runId ||
        (sourceRunId !== null && turn.providerSourceRunId !== run.id) ||
        turn.botId !== run.botId ||
        turn.threadId !== run.threadId ||
        (turn.model.runtimePin.runtimeKind === "hermes") !== Boolean(grant) ||
        (grant !== undefined &&
          (grant.expiresAt <= Date.now() || grant.expiresAt > Date.now() + 600_000)) ||
        JSON.stringify(HostRuntimePinSchema.parse(turn.model.runtimePin)) !==
          JSON.stringify(HostRuntimePinSchema.parse(run.runtimePin))
      )
        return false;
    }
    return true;
  }
  private async authorizeRemote(request: HostRequest, ownerId: string, generation: string) {
    const [registration, deployment, membership] = await Promise.all([
      this.prisma.hostRegistration.findUnique({ where: { id: "default" } }),
      this.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
      this.prisma.spaceMember.findFirst({
        where: { spaceId: request.scope.spaceId, userId: ownerId },
      }),
    ]);
    if (
      registration?.generation !== generation ||
      registration.userId !== ownerId ||
      deployment?.ownerUserId !== ownerId ||
      !membership
    )
      return false;
    const op = request.operation;
    if (this.fleetRequests.get(request.id) === JSON.stringify(request)) return true;
    if (
      op.op === "computer.remote.secret" ||
      op.op === "computer.remote.secret.delete" ||
      op.op === "computer.remote.discover"
    )
      return this.fleetRequests.get(request.id) === JSON.stringify(request);
    if (op.op !== "computer.remote.call") {
      if (!("maintenanceId" in op) || !op.maintenanceId || !("homeKey" in op)) return false;
      const bot = await this.prisma.bot.findFirst({
        where: { id: request.scope.botId, userId: ownerId, spaceId: request.scope.spaceId },
        include: { computer: true },
      });
      if (
        !bot?.computer ||
        bot.computer.homeKey !== op.homeKey ||
        bot.computer.connectionId ||
        bot.computer.maintenanceId !== op.maintenanceId
      )
        return false;
      const update = await this.prisma.computerUpdate.findFirst({
        where: {
          id: op.maintenanceId,
          computerId: bot.computer.id,
          botId: bot.id,
          status: "running",
        },
      });
      return (
        !!update &&
        (op.op !== "computer.exec" ||
          (op.argv[0] === "mkdir" &&
            op.argv[1] === "-p" &&
            op.argv.every((arg) => !arg.includes("..") && !arg.startsWith("/"))))
      );
    }
    const connection = await this.prisma.connection.findFirst({
      where: {
        id: op.connectionId,
        spaceId: request.scope.spaceId,
        userId: ownerId,
        connectorId: "computer",
        status: "connected",
      },
    });
    if (
      !connection ||
      JSON.stringify(ComputerConnectionSettingsSchema.parse(connection.metadata)) !==
        JSON.stringify(ComputerConnectionSettingsSchema.parse(op.settings))
    )
      return false;
    if (
      ["capacity", "test", "kube.capacity", "kube.namespaces", "kube.version"].includes(
        op.action.type,
      )
    )
      return true;
    const bot = await this.prisma.bot.findFirst({
      where: { id: request.scope.botId, userId: ownerId, spaceId: request.scope.spaceId },
      include: { computer: true },
    });
    const computer = bot?.computer;
    if (!computer || computer.homeKey !== op.homeKey || computer.connectionId !== op.connectionId)
      return false;
    if (op.action.type.startsWith("terminal.")) {
      if (!("leaseId" in op.action)) return false;
      if (
        op.action.type === "terminal.open" &&
        (op.action.fence !== computer.controlFence ||
          op.action.expiresAt > (computer.controlLeaseExpiresAt?.getTime() ?? 0))
      )
        return false;
      return (
        computer.controlBotId === bot.id &&
        computer.controlLeaseId === op.action.leaseId &&
        !!computer.controlLeaseExpiresAt &&
        computer.controlLeaseExpiresAt.getTime() > Date.now()
      );
    }
    if (op.maintenanceId && computer.maintenanceId === op.maintenanceId) {
      const update = await this.prisma.computerUpdate.findFirst({
        where: { id: op.maintenanceId, computerId: computer.id, botId: bot.id, status: "running" },
      });
      if (update)
        return (
          (op.action.type === "kube.exec"
            ? isKubernetesMaintenanceCommand(op.action.argv)
            : op.action.type !== "exec") ||
          (op.action.type === "exec" &&
            op.action.argv[0] === "mkdir" &&
            op.action.argv[1] === "-p" &&
            op.action.argv.every((arg) => !arg.includes("..") && !arg.startsWith("/")))
        );
    }
    const run = await this.prisma.run.findFirst({
      where: {
        id: request.scope.runId,
        botId: bot.id,
        userId: ownerId,
        spaceId: request.scope.spaceId,
        status: "running",
        cancelRequestedAt: null,
      },
    });
    if (run) return true;
    // Boot/file restoration is initiated by an owner API action before any run exists.
    return this.fleetRequests.get(request.id) === JSON.stringify(request);
  }
  /** Settings grants are local to this API instance and cannot be claimed by a worker frame. */
  async result(operation: HostOperation, context: Partial<AdapterContext>): Promise<unknown> {
    if (
      !["mcp.tools", "mcp.status", "mcp.stop"].includes(operation.op) ||
      !context.spaceId ||
      !context.userId
    )
      throw new Error("This host operation requires an active bot run.");
    const id = randomUUID();
    const request: HostRequest = {
      v: 1,
      type: "request",
      id,
      scope: { userId: context.userId, spaceId: context.spaceId, botId: "settings", runId: id },
      operation: HostOperationSchema.parse(operation),
    };
    if (this.localPrograms && (await this.programHost(context.userId)).local) {
      if (!(await this.authorizeLocalProgram(request, true)))
        throw new Error("The host server is unavailable. Reconnect this computer.");
      return this.localPrograms.execute(request, AbortSignal.timeout(30_000));
    }
    this.settingsRequests.add(request);
    let value: unknown;
    let wire: HostWire | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        wire = {
          send: async (frame) => {
            if (frame.type === "stream") {
              if (frame.channel !== "result") throw new Error("Unexpected MCP response.");
              value = frame.data;
              await this.hub.fromWorker(wire!, { v: 1, type: "ack", id, seq: frame.seq });
            } else if (frame.type === "end") {
              if (frame.problem)
                reject(
                  this.hub.connected
                    ? new Error("The host server is unavailable. Reconnect this computer.")
                    : new McpComputerNotConnectedError(),
                );
              else resolve(value);
            } else reject(new Error("Unexpected MCP response."));
          },
          close: () => reject(new Error("The host connection closed.")),
        };
        timer = setTimeout(() => {
          this.hub.cancel(id, wire!);
          reject(new Error("The host server did not respond."));
        }, 30_000);
        void this.hub.request(request, wire).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      this.settingsRequests.delete(request);
      if (wire) this.hub.closeWorker(wire);
    }
  }
  isWorker(authorization: string | undefined) {
    return hostTokenMatches(authorization, `Bearer ${hostWorkerToken(this.encryptionKey)}`);
  }
  install(server: {
    on(
      event: "upgrade",
      handler: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
    ): unknown;
  }) {
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: HOST_WRITE_FRAME_BYTES,
      perMessageDeflate: false,
    });
    wss.on("headers", (headers, request) => {
      if (request.url === "/api/host-bridge/socket")
        headers.push(`${HOST_HEALTH_ACCEPT_HEADER}: ${HOST_HEALTH_ACCEPTED}`);
    });
    server.on("upgrade", (request, socket, head) => {
      if (!["/api/host-bridge/socket", "/api/host-bridge/worker"].includes(request.url ?? ""))
        return;
      socket.pause();
      const timer = setTimeout(() => socket.destroy(), 5000);
      void (async () => {
        const worker = request.url === "/api/host-bridge/worker";
        const registration = worker
          ? null
          : await this.prisma.hostRegistration.findUnique({ where: { id: "default" } });
        const token = request.headers.authorization?.replace(/^Bearer /, "");
        if (
          request.headers.origin ||
          (worker
            ? !this.isWorker(request.headers.authorization)
            : !registration ||
              !token ||
              !hostTokenMatches(hostTokenHash(token), registration.tokenHash))
        )
          throw new Error("Host authentication refused.");
        wss.handleUpgrade(request, socket, head, (ws) => {
          const wire = wsWire(ws);
          const detach = worker
            ? () => {
                this.localPrograms?.cancel(wire);
                this.hub.closeWorker(wire);
              }
            : this.hub.attach(wire, registration!.userId, registration!.generation);
          let alive = true;
          const heartbeat = setInterval(() => {
            if (!alive) ws.terminate();
            else {
              alive = false;
              ws.ping();
            }
          }, 15_000);
          heartbeat.unref();
          ws.on("pong", () => {
            alive = true;
            if (!worker)
              void this.prisma.hostRegistration
                .updateMany({
                  where: { id: "default", generation: registration!.generation },
                  data: { lastSeenAt: new Date() },
                })
                .catch(() => ws.close());
          });
          receiveFrames(
            ws,
            async (frame) => {
              if (worker) return this.fromWorker(wire, frame);
              await this.hub.fromHost(wire, frame);
              if (frame.type === "health")
                await this.prisma.hostRegistration.updateMany({
                  where: { id: "default", generation: registration!.generation },
                  data: {
                    hostRoots: frame.health.roots,
                    platform: frame.health.platform,
                    name: frame.health.name,
                    lastSeenAt: new Date(),
                  },
                });
            },
            () => {
              clearInterval(heartbeat);
              detach();
            },
          );
        });
      })()
        .catch(() => {
          if (!socket.destroyed)
            socket.end(
              "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            );
        })
        .finally(() => {
          clearTimeout(timer);
          socket.resume();
        });
    });
  }
}
