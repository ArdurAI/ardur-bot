import { createHash, randomUUID } from "node:crypto";
import type { JobPublisher, RealtimeFanout } from "@ardurbot/adapter-kit";
import { evidenceSealJob } from "@ardurbot/adapter-kit";
import type { RunFailurePayload } from "@ardurbot/contracts";
import {
  type BotSecretDestination,
  CommandEventPayloadSchema,
  FailureCategoryIdSchema,
  failureCategoryGroupMessage,
  type MessageBlock,
  MessageBlock as MessageBlockSchema,
  PeerEffectDescriptorsSchema,
  type ProductEvent,
  RuntimePinSourceSchema,
} from "@ardurbot/contracts";
import {
  beforeDeadline,
  blocksToAgentHistoryText,
  buildBotMessageWakePrompt,
  isApprovalAskBlock,
  isCommandEvent,
  isReasoningSummaryBlock,
  isSecretAskBlock,
  LEGACY_RESTART_SUMMARY,
  messagingChannelId,
  parseGroupAskKey,
  peerHoldBoundEffect,
  peerPairKey,
  RECEIPT_FILTERED_SUMMARY_MARKER,
  RESTART_SESSION_MESSAGE,
  redactTaskValue,
  resolveAskChoice,
  runToJoin,
  StepDeadlineExceeded,
  sanitizeJsonValue,
  startedOutside,
} from "@ardurbot/core";
import { classifyPeerEffectBinding } from "@ardurbot/core/node/peer-effect-digest";
import { getLogger } from "@ardurbot/logging";
import { setApprovalRule } from "./approval-rules.js";
import {
  appendBotMessageAuditInTransaction,
  appendBotMessageWakeInTransaction,
  buildCompletionReviewPrompt,
  dispatchBotMessageWake,
  goalBotAuthorityFingerprint,
  settleBotMessageWakesInTransaction,
  settleQuietBotMessageClaimsInTransaction,
} from "./bot-comms.js";
import {
  checkPeerWakeLimits,
  lockPeerTrafficPolicy,
  peerTrafficPaused,
  recordPeerTrafficBlock,
} from "./bot-comms-policy.js";
import { cancelRunsInTransaction } from "./cancel-runs.js";
import type { Prisma, PrismaClient } from "./client.js";
import { materializeCommandEvent } from "./command-blocks.js";
import { expireComputerExecutionLeases } from "./computers.js";
import { finishDelegation, lockDelegationRoot } from "./delegation.js";
import { delegationAnswerThread, delegationApprovalTarget } from "./delegation-approval.js";
import { inheritedRemoteOrigin, persistDispatchSummary } from "./dispatch.js";
import { recordGroupAskOutcomeInTransaction } from "./group-asks.js";
import {
  assertRunCanWriteHistory,
  createThreadMessageInTransaction,
  isEventMessage,
  RunHistoryWriteError,
} from "./messages.js";
import { appendTaskEvent } from "./task-cards.js";
import { withTransactionRetry } from "./transaction-retry.js";

const EVENT_BATCH_SIZE = 200;
const PUSH_CATCH_UP_MS = 30_000;
const POLL_ONLY_CATCH_UP_MS = 400;

export function groupModelFailureNotice(
  code: string,
  name: string | null,
  reasonId?: string,
): Extract<MessageBlock, { kind: "text" }> {
  const botName = name ?? "This bot";
  if (code === "locality-denied") {
    return {
      kind: "text",
      text: "This group's model is blocked by the bot or space settings. Change the destination policy or choose another group model.",
      notice: { id: "group-model-locality-denied", botName },
    };
  }
  // Every cause sentence comes from the failure-category table; the stored notice id is
  // the category's id in this context, and apps translate from it.
  const category = FailureCategoryIdSchema.safeParse(reasonId);
  if (code === "pin-credential-missing" || category.data === "connection-missing") {
    return {
      kind: "text",
      text: failureCategoryGroupMessage("connection-missing", { bot: botName }),
      notice: { id: "group-model-credential-missing", botName },
    };
  }
  if (category.data === "usage-limit") {
    return {
      kind: "text",
      text: failureCategoryGroupMessage("usage-limit", { bot: botName }),
      notice: { id: "group-model-usage-limit", botName },
    };
  }
  if (category.data === "signed-out") {
    return {
      kind: "text",
      text: failureCategoryGroupMessage("signed-out", { bot: botName }),
      notice: { id: "group-model-sign-in-expired", botName },
    };
  }
  return {
    kind: "text",
    text: failureCategoryGroupMessage("configuration-invalid", { bot: botName }),
    notice: { id: "group-model-unavailable", botName },
  };
}

export interface AppendEventInput {
  spaceId: string;
  threadId: string;
  botId: string;
  type: ProductEvent["type"];
  payload: Record<string, unknown>;
  runId?: string;
}

export interface ThreadEvents {
  answerRunInput(input: AnswerRunInput): Promise<boolean>;
  append(input: AppendEventInput): Promise<ProductEvent>;
  claimSteering(input: ClaimSteeringInput): Promise<ClaimedSteeringMessage[]>;
  releaseSteering(input: ReleaseSteeringInput): Promise<void>;
  clearThread(input: ClearThreadInput): Promise<ClearThreadResult>;
  finalizeComputerControlRelease(
    input: FinalizeComputerControlReleaseInput,
  ): Promise<FinalizeComputerControlReleaseResult | false>;
  finalizeRun(input: FinalizeRunInput): Promise<FinalizeRunResult | false>;
  notify(threadId: string, seq: number): Promise<void>;
  pauseRunForInput(input: PauseRunForInput): Promise<boolean>;
  pauseRunForTakeover(input: PauseRunForTakeover): Promise<boolean>;
  sendUserMessage(input: SendUserMessageInput): Promise<SendUserMessageResult>;
  follow(threadId: string, cursor: number, signal?: AbortSignal): AsyncGenerator<ProductEvent>;
}

export interface ClearThreadInput {
  spaceId: string;
  threadId: string;
  /** Event author and the bot-scoped target for one-to-one chats. */
  botId: string;
  groupId?: string;
  /** Start fresh context without deleting the owner's transcript. */
  preserveHistory?: boolean;
}

export interface ClearThreadResult {
  event: ProductEvent;
  cancelledRunIds: string[];
  historyCompactionGeneration: number;
}

export interface FinalizeComputerControlReleaseInput {
  spaceId: string;
  computerId: string;
  botId: string;
  runId: string | null;
  leaseId: string;
  holder: "bot" | "none";
  reason: "done" | "expired" | "released" | "skipped";
}

export interface FinalizeComputerControlReleaseResult {
  runId: string | null;
}

export interface ClaimSteeringInput {
  threadId: string;
  botId: string;
  runId: string;
  leaseOwner: string;
  leaseFence: number;
  seenIds: string[];
  kind?: "correction" | "added-requirement" | "other";
}

export interface ReleaseSteeringInput {
  threadId: string;
  botId: string;
  runId: string;
  leaseOwner: string;
  leaseFence: number;
  ids: string[];
}

export interface ClaimedSteeringMessage {
  id: string;
  messageId: string;
  text: string;
  blocks: MessageBlock[];
}

export interface FinalizeRunResult {
  continuationRunId: string | null;
}

interface FinalizeRunBase {
  /** Best-effort observation after commit and before realtime delivery. */
  onCommitted?: () => void;
  /** Absolute executor deadline, shared with transaction acquisition and execution. */
  deadlineAt?: number;
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  taskId: string;
  attemptId: string;
  leaseOwner: string;
  leaseFence: number;
}

export type FinalizeRunInput = FinalizeRunBase &
  (
    | {
        outcome: "completed";
        blocks: MessageBlock[];
        markUnread?: boolean;
      }
    | ({
        outcome: "failed";
        error: string;
        /** The bot had answered, and only what comes after that failed. */
        answer?: MessageBlock[];
        releaseUnclaimedSteering?: boolean;
      } & RunFailurePayload)
  );

export interface PauseRunForInput {
  helperDelegationId?: string;
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  attemptId: string;
  leaseOwner: string;
  leaseFence: number;
  blocks: MessageBlock[];
  /**
   * Unredacted choice actions for resume. Persisted only on the run checkpoint
   * (not in message blocks) so clients still see redacted labels.
   */
  offeredActions?: Array<{ id: string; label: string }>;
  /** Names the question, so a second try waits for the answer to the first one. */
  clientNonce?: string;
}

const CHOICE_ASK_CHECKPOINT_KIND = "choice_ask_v1";

function choiceAskCheckpoint(actions: Array<{ id: string; label: string }>): string {
  return JSON.stringify({ kind: CHOICE_ASK_CHECKPOINT_KIND, actions });
}

function resumeChoiceLabel(
  selected: { id: string; label: string },
  checkpoint: string | null | undefined,
): string {
  if (!checkpoint) return selected.label;
  try {
    const parsed = JSON.parse(checkpoint) as {
      kind?: string;
      actions?: Array<{ id?: unknown; label?: unknown }>;
    };
    if (parsed.kind !== CHOICE_ASK_CHECKPOINT_KIND || !Array.isArray(parsed.actions)) {
      return selected.label;
    }
    const offered = parsed.actions.find((action) => action.id === selected.id);
    return typeof offered?.label === "string" && offered.label.length > 0
      ? offered.label
      : selected.label;
  } catch {
    return selected.label;
  }
}

export interface PauseRunForTakeover {
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  attemptId: string;
  leaseOwner: string;
  leaseFence: number;
  reason: string;
  blocks?: MessageBlock[];
  /** Computer that should expose the pending takeover to the UI via controlRunId. */
  computerId: string;
}

export interface AnswerRunInput {
  spaceId: string;
  threadId: string;
  runId: string;
  messageId: string;
  answeredByUserId: string;
  answer: string;
  /** Supplied only by the isolated, signed device API; validated inside the answer transaction. */
  deviceApprovalValidator?: (
    tx: Prisma.TransactionClient,
    effect: { id: string; kind: string; request: unknown; runId: string },
  ) => Promise<void>;
}

export interface SendUserMessageInput {
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
  blocks: MessageBlock[];
  prompt: string;
  trigger: "user" | "follow_up" | "webhook" | "messaging";
  /** The routine this run belongs to, so that it appears in the routine's history. */
  routineId?: string;
  clientNonce?: string;
  linkMessageToRun?: boolean;
  /** When false, persist the user message without starting a run (team-chat transcript). */
  createRun?: boolean;
  /** When true, start a new run even if the bot is already busy (team-chat delivery). */
  allowParallelRun?: boolean;
}

export interface SendUserMessageResult {
  messageId: string;
  seq: number;
  taskId: string | null;
  runId: string | null;
}

export interface RunSecretWriter {
  store(input: {
    botId: string;
    credential?: BotSecretDestination;
    runId: string;
    userId: string;
    spaceId: string;
    plaintext: string;
    tx: Prisma.TransactionClient;
  }): Promise<void>;
}

export function createThreadEvents(
  prisma: PrismaClient,
  realtime?: RealtimeFanout,
  options: { catchUpMs?: number; runSecretWriter?: RunSecretWriter; jobs?: JobPublisher } = {},
): ThreadEvents {
  return {
    answerRunInput: (input) => answerRunInput(prisma, input, realtime, options.runSecretWriter),
    append: (input) => appendEvent(prisma, input, realtime),
    claimSteering: (input) => claimSteering(prisma, input),
    releaseSteering: (input) => releaseSteering(prisma, input),
    clearThread: (input) => clearThread(prisma, input, realtime),
    finalizeComputerControlRelease: (input) =>
      finalizeComputerControlRelease(prisma, input, realtime),
    finalizeRun: (input) => finalizeRun(prisma, input, realtime, options.jobs),
    notify: (threadId, seq) => notifyRealtime(realtime, threadId, seq),
    pauseRunForInput: (input) => pauseRunForInput(prisma, input, realtime),
    pauseRunForTakeover: (input) => pauseRunForTakeover(prisma, input, realtime),
    sendUserMessage: (input) => sendUserMessage(prisma, input, realtime),
    follow: (threadId, cursor, signal) =>
      followThreadEvents(prisma, threadId, cursor, realtime, signal, options.catchUpMs),
  };
}

export async function clearThread(
  prisma: PrismaClient,
  input: ClearThreadInput,
  realtime?: RealtimeFanout,
): Promise<ClearThreadResult> {
  const committed = await withTransactionRetry(() =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Group mutations precede their thread row in goal admission and group handoff.
      if (input.groupId && input.groupId !== "direct") {
        await tx.$queryRaw`SELECT id FROM chat_groups WHERE id = ${input.groupId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM bots WHERE id = ${input.botId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
      }
      // A desk cancellation also writes the coordinator's thread. Find those roots while the
      // recipient bot/group is locked, then lock coordinator threads before the recipient thread.
      const pendingDeskRuns = await tx.run.findMany({
        where: {
          spaceId: input.spaceId,
          threadId: input.threadId,
          ...(input.groupId ? {} : { botId: input.botId }),
          goalId: { not: null },
          delegationId: { not: null },
          status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
        },
        select: { delegationRootTaskId: true },
      });
      const rootTaskIds = [
        ...new Set(
          pendingDeskRuns.flatMap((run) =>
            run.delegationRootTaskId ? [run.delegationRootTaskId] : [],
          ),
        ),
      ];
      const roots = rootTaskIds.length
        ? await tx.delegationRoot.findMany({
            where: { rootTaskId: { in: rootTaskIds } },
            select: { coordinatorThreadId: true },
          })
        : [];
      for (const threadId of [...new Set(roots.map((root) => root.coordinatorThreadId))]
        .filter((threadId) => threadId !== input.threadId)
        .sort())
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
      // Row lock on the target thread taken in the same order as the commit path (parent -> coordinator threads -> target thread).
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
      // Bot or group row precedes both threads, which precede cancelled runs and roots.
      const thread = await tx.thread.update({
        where: {
          id: input.threadId,
          spaceId: input.spaceId,
          ...(input.groupId ? { groupId: input.groupId } : { botId: input.botId }),
        },
        data: { unread: false },
        select: { nextMessageSeq: true, historyCompactionGeneration: true },
      });
      const activeRuns = await tx.run.findMany({
        where: {
          spaceId: input.spaceId,
          threadId: input.threadId,
          ...(input.groupId ? {} : { botId: input.botId }),
          status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
        },
        select: { id: true, taskId: true, delegationId: true, goalId: true },
      });
      const now = new Date();
      const runIds = activeRuns.map((run) => run.id);
      const goalDelegationIds = activeRuns.flatMap((run) =>
        run.goalId && run.delegationId ? [run.delegationId] : [],
      );
      const deskCards = goalDelegationIds.length
        ? await tx.delegation.findMany({
            where: { id: { in: goalDelegationIds }, kind: "message" },
            select: { id: true },
          })
        : [];
      const deskCardIds = new Set(deskCards.map((card) => card.id));
      for (const run of activeRuns) {
        if (run.delegationId && deskCardIds.has(run.delegationId))
          await finishDelegation(
            tx,
            run.delegationId,
            "cancelled",
            "The recipient thread was cleared before finishing.",
            run.id,
          );
      }
      await cancelRunsInTransaction(tx, activeRuns, now);
      // Expire as tombstones so a still-open provider screen claim cannot reset fencing to 1.
      await expireComputerExecutionLeases(tx, { runId: { in: runIds } });
      await tx.computer.updateMany({
        where: { executionRunId: { in: runIds } },
        data: {
          executionRunId: null,
          executionBotId: null,
          executionLeaseExpiresAt: null,
        },
      });
      if (!input.preserveHistory) {
        await tx.message.deleteMany({ where: { threadId: input.threadId } });
        await tx.event.deleteMany({ where: { threadId: input.threadId } });
      }
      // The existing compaction boundary excludes earlier messages. A neutral summary
      // keeps that boundary active while preserving the transcript for the owner.
      const resetSummary = input.preserveHistory
        ? `${RECEIPT_FILTERED_SUMMARY_MARKER}${LEGACY_RESTART_SUMMARY}`
        : null;
      if (thread.nextMessageSeq > 0) {
        // nextMessageSeq is not reset, so mark every deleted message as already compacted.
        // Leaving the cursor behind would let compaction re-summarize deleted history (or, reset
        // to null, immediately re-fire on the fresh conversation).
        await tx.thread.update({
          where: { id: input.threadId },
          data: {
            historyCompactedUpToSeq: thread.nextMessageSeq - 1,
            historyCompactionSummary: resetSummary,
            historyCompactionGeneration: { increment: 1 },
          },
        });
      } else {
        await tx.thread.update({
          where: { id: input.threadId },
          data: {
            historyCompactionSummary: resetSummary,
            historyCompactionGeneration: { increment: 1 },
          },
        });
      }
      if (input.groupId) {
        await tx.chatGroup.update({ where: { id: input.groupId }, data: { updatedAt: now } });
      } else {
        await tx.bot.update({
          where: { id: input.botId, spaceId: input.spaceId },
          data: { updatedAt: now },
        });
      }
      const event = await appendEventInTransaction(tx, {
        ...input,
        type: "thread.cleared",
        payload: {},
      });
      return {
        event,
        cancelledRunIds: runIds,
        historyCompactionGeneration: thread.historyCompactionGeneration,
      };
    }),
  );
  await notifyRealtime(realtime, committed.event.threadId, committed.event.seq);
  return {
    event: mapProductEvent(committed.event),
    cancelledRunIds: committed.cancelledRunIds,
    historyCompactionGeneration: committed.historyCompactionGeneration,
  };
}

export async function sendUserMessage(
  prisma: PrismaClient,
  input: SendUserMessageInput,
  realtime?: RealtimeFanout,
): Promise<SendUserMessageResult> {
  const replay = async (): Promise<SendUserMessageResult | null> => {
    if (!input.clientNonce) return null;
    const message = await prisma.message.findUnique({
      where: {
        threadId_clientNonce: {
          threadId: input.threadId,
          clientNonce: input.clientNonce,
        },
      },
      include: { sourceRuns: { orderBy: { createdAt: "asc" }, take: 1 } },
    });
    if (!message) return null;
    const created = message.sourceRuns[0];
    const run =
      created ??
      (message.runId ? await prisma.run.findUnique({ where: { id: message.runId } }) : null);
    return {
      messageId: message.id,
      seq: message.seq,
      taskId: created?.taskId ?? null,
      runId: run?.id ?? null,
    };
  };
  const existing = await replay();
  if (existing) return existing;

  const commit = () =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Bot before thread: finalization and clearThread take this order. SteeringMessage's
      // bot foreign key otherwise waits behind finalization while finalization waits here.
      await tx.$queryRaw`SELECT id FROM bots WHERE id = ${input.botId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
      // Message first: its thread-row lock serializes the whole send against clearThread, so a
      // concurrent clear either sees the committed run and cancels it, or strictly precedes this
      // transaction. Created in separate transactions, the run could land inside the clear's
      // window and later repopulate the cleared conversation, and a clear could strand the
      // message without its event.
      const message = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        role: "user",
        blocks: input.blocks,
        origin:
          input.trigger === "user"
            ? "human-typed"
            : input.trigger === "follow_up"
              ? "follow-up"
              : input.trigger,
        actorId: input.trigger === "user" ? input.userId : undefined,
        clientNonce: input.clientNonce,
      });
      const createRun = input.createRun !== false;
      // A webhook or a group chat never joins a run in progress: what may run without asking, and
      // where the answer goes, depends on what started a run. A routine's history also shows only
      // runs of its own.
      const joinsBusyRun =
        createRun &&
        !input.allowParallelRun &&
        !startedOutside({
          trigger: input.trigger,
          outsideSource: null,
          sourceMessage: { blocks: input.blocks },
        });
      const busy = joinsBusyRun ? await findRunToJoin(tx, input) : null;
      let task = null;
      let run = null;
      if (createRun && !busy) {
        task = await tx.task.create({
          data: {
            spaceId: input.spaceId,
            botId: input.botId,
            threadId: input.threadId,
            userId: input.userId,
            prompt: input.prompt,
            status: "queued",
          },
        });
        run = await tx.run.create({
          data: {
            spaceId: input.spaceId,
            botId: input.botId,
            threadId: input.threadId,
            taskId: task.id,
            userId: input.userId,
            status: "queued",
            trigger: input.trigger,
            routineId: input.routineId,
            clientNonce: input.clientNonce ? `send:${message.id}` : undefined,
            sourceMessageId: message.id,
          },
        });
        if (input.linkMessageToRun) {
          await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
        }
      } else if (createRun && busy) {
        await tx.steeringMessage.create({
          data: {
            messageId: message.id,
            botId: input.botId,
            userId: input.userId,
            runId: busy.id,
          },
        });
        await tx.message.update({ where: { id: message.id }, data: { runId: busy.id } });
      }
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        runId: run?.id ?? busy?.id,
        payload: {
          messageId: message.id,
          role: "user",
          blocks: input.blocks,
          ...(isEventMessage(message) ? { fromEvent: true } : {}),
        },
      });
      return { message, task, run, busy, event };
    });
  const committed = await commit().catch(async (error) => {
    const winner = await replay();
    if (winner) return { replay: winner } as const;
    throw error;
  });
  if ("replay" in committed) return committed.replay;
  await notifyRealtime(realtime, input.threadId, committed.event.seq).catch((error) => {
    // The event is durable; subscribers recover it from their persisted cursor.
    getLogger().error("user message realtime notification", error);
  });
  return {
    messageId: committed.message.id,
    seq: committed.message.seq,
    taskId: committed.task?.id ?? null,
    runId: committed.run?.id ?? committed.busy?.id ?? null,
  };
}

/** A targeted Dispatch reply uses the same durable steering queue as a busy local send. */
export async function steerRunInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    run: { id: string; botId: string; threadId: string; spaceId: string; userId: string };
    text: string;
    clientNonce: string;
  },
) {
  const { run } = input;
  const blocks = [{ kind: "text" as const, text: input.text }];
  const message = await createThreadMessageInTransaction(tx, {
    threadId: run.threadId,
    role: "user",
    blocks,
    runId: run.id,
    clientNonce: input.clientNonce,
  });
  await tx.steeringMessage.create({
    data: { messageId: message.id, botId: run.botId, userId: run.userId, runId: run.id },
  });
  await appendEventInTransaction(tx, {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    type: "thread.message.created",
    payload: { messageId: message.id, role: "user", blocks },
  });
}

export async function claimSteering(
  prisma: PrismaClient,
  input: ClaimSteeringInput,
): Promise<ClaimedSteeringMessage[]> {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // The thread row is locked before any run state changes.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    const run = await tx.run.findFirst({
      where: {
        id: input.runId,
        threadId: input.threadId,
        botId: input.botId,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      select: {
        id: true,
        spaceId: true,
        trigger: true,
        outsideSource: true,
        delegationId: true,
        sourceMessage: { select: { blocks: true } },
      },
    });
    if (!run || (await isReadOnlyPeerRun(tx, run))) return [];
    const channelId =
      run.trigger === "messaging"
        ? messagingChannelId(run.sourceMessage?.blocks as MessageBlock[] | undefined)
        : undefined;
    const steering = await tx.steeringMessage.findMany({
      where: {
        botId: input.botId,
        id: input.seenIds.length ? { notIn: input.seenIds } : undefined,
        // A run from outside answers what started it. What the owner wrote too late for the run
        // before it gets a follow-up of its own.
        OR: [...(startedOutside(run) ? [] : [{ runId: null }]), { runId: input.runId }],
        message: {
          threadId: input.threadId,
          // Private follow-ups remain unclaimed for the existing private continuation.
          ...(channelId
            ? { blocks: { array_contains: [{ kind: "channel_message", channelId }] } }
            : {}),
        },
      },
      include: { message: { select: { blocks: true, seq: true, origin: true, actorId: true } } },
      orderBy: [{ message: { seq: "asc" } }, { id: "asc" }],
    });
    if (steering.length === 0) return [];
    // A row another run let go may still carry that run's claim. Taking it over makes the run
    // that delivers it the one that deletes it on completion, so it is not answered again.
    await tx.steeringMessage.updateMany({
      where: {
        id: { in: steering.map((item) => item.id) },
        OR: [{ claimedAt: null }, { runId: null }],
      },
      data: { runId: input.runId, claimedAt: new Date() },
    });
    const takenOver = steering.filter((item) => item.runId === null).map((item) => item.id);
    if (takenOver.length) {
      await tx.steeringMessage.updateMany({
        where: { id: { in: takenOver }, runId: input.runId },
        data: { adopted: true },
      });
    }
    // The bound wake follows its steering row to the run now answering it. A
    // continuation's batch is pre-assigned rather than taken over, and a released
    // row's wake was cleared, so every claimed row re-points its wake, not just
    // takeovers. Claiming never selects another live run's rows, so a bound wake
    // can only move here from a finished run or a cleared one.
    await tx.botMessageWake.updateMany({
      where: { steeringMessageId: { in: steering.map((item) => item.id) }, state: "bound" },
      data: { runId: input.runId },
    });
    // The summary survives deletion of the consumed queue row. Text stays in its source message.
    for (const item of steering) {
      await tx.steeringSummary.upsert({
        where: { runId_messageId: { runId: input.runId, messageId: item.messageId } },
        create: {
          spaceId: run.spaceId,
          threadId: input.threadId,
          runId: input.runId,
          messageId: item.messageId,
          origin: item.message.origin,
          actorId: item.message.actorId,
          kind: input.kind ?? "other",
        },
        update: {},
      });
    }
    return steering.map((item) => ({
      id: item.id,
      messageId: item.messageId,
      text: blocksToAgentHistoryText(item.message.blocks as MessageBlock[]),
      blocks: item.message.blocks as MessageBlock[],
    }));
  });
}

/**
 * Unclaims steering the run took but cannot carry this turn. Clearing runId
 * makes the row a later follow-up; this turn's claims also skip these ids so
 * the runtime cannot take them straight back.
 */
export async function releaseSteering(
  prisma: PrismaClient,
  input: ReleaseSteeringInput,
): Promise<void> {
  if (input.ids.length === 0) return;
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    const run = await tx.run.findFirst({
      where: {
        id: input.runId,
        threadId: input.threadId,
        botId: input.botId,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      select: { id: true },
    });
    if (!run) return;
    const released = await tx.steeringMessage.findMany({
      where: { id: { in: input.ids }, runId: input.runId },
      select: { messageId: true },
    });
    await tx.steeringMessage.updateMany({
      where: { id: { in: input.ids }, runId: input.runId },
      data: { claimedAt: null, runId: null, adopted: false },
    });
    await tx.botMessageWake.updateMany({
      where: { steeringMessageId: { in: input.ids }, runId: input.runId, state: "bound" },
      data: { runId: null },
    });
    await tx.steeringSummary.deleteMany({
      where: { runId: input.runId, messageId: { in: released.map((row) => row.messageId) } },
    });
  });
}

async function findPendingAsk(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runId: string },
) {
  const messages = await tx.message.findMany({
    where: {
      threadId: input.threadId,
      runId: input.runId,
      role: "bot",
    },
    orderBy: { seq: "desc" },
    take: 50,
    select: { id: true, blocks: true },
  });
  for (const message of messages) {
    const parsed = MessageBlockSchema.array().safeParse(message.blocks);
    if (!parsed.success) continue;
    const pendingAsk = parsed.data.find(
      (block) => block.kind === "ask" && block.status !== "answered",
    );
    if (pendingAsk?.kind === "ask") return { messageId: message.id, pendingAsk };
  }
  return null;
}

async function commitAnswerRunInput(
  tx: Prisma.TransactionClient,
  input: AnswerRunInput,
  runSecretWriter?: RunSecretWriter,
): Promise<{ threadId: string; seq: number } | null> {
  // A held peer approval releases a paid turn. Serialize it with sends and wake
  // binding before taking any thread/root lock, even when the answer is stale.
  if (input.answer === "allow") {
    const candidate = await tx.run.findUnique({
      where: { id: input.runId },
      select: { delegationId: true },
    });
    if (candidate?.delegationId) {
      const held = await tx.botMessageDelivery.findFirst({
        where: { delegationId: candidate.delegationId, state: "held" },
        select: { spaceId: true, userId: true, sourceGroupId: true },
      });
      if (held)
        await lockPeerTrafficPolicy(tx, {
          spaceId: held.spaceId,
          userId: held.userId,
          groupId: held.sourceGroupId,
        });
    }
  }
  // Global lock order: bots, then threads, then runs/tasks.
  // Credential storage takes the bot row lock. Take it before the thread, matching
  // run/brief admission and clear/finalize, so a fast card answer cannot deadlock
  // with maintenance of the paused run. Composer text answers have no secret writer.
  if (runSecretWriter) {
    await tx.$queryRaw`SELECT id FROM bots WHERE id = (SELECT "botId" FROM runs WHERE id = ${input.runId} AND "spaceId" = ${input.spaceId}) FOR UPDATE`;
  }
  // Thread before run and task rows, after any parent bot/policy locks.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
  const runThreadId = await delegationAnswerThread(tx, input);
  const run = await tx.run.findFirst({
    where: {
      id: input.runId,
      spaceId: input.spaceId,
      threadId: runThreadId,
      status: "waiting_input",
    },
    select: {
      botId: true,
      userId: true,
      taskId: true,
      checkpoint: true,
      cancelRequestedAt: true,
    },
    // A superseded ask cannot revive its cancelled attempt or approve an old effect.
  });
  if (!run || run.cancelRequestedAt) return null;
  const message = await tx.message.findFirst({
    where: {
      id: input.messageId,
      threadId: input.threadId,
      runId: input.runId,
      role: "bot",
    },
  });
  const parsed = MessageBlockSchema.array().safeParse(message?.blocks);
  if (!message || !parsed.success) return null;
  const pendingAsk = parsed.data.find(
    (block) => block.kind === "ask" && block.status !== "answered",
  );
  if (pendingAsk?.kind !== "ask") return null;
  const approvalAsk = isApprovalAskBlock(pendingAsk);
  const secretAsk = isSecretAskBlock(pendingAsk);
  const choiceAsk = !approvalAsk && !secretAsk && Boolean(pendingAsk.actions?.length);
  const selectedChoice = choiceAsk ? resolveAskChoice(input.answer, pendingAsk.actions) : undefined;
  if (secretAsk && !runSecretWriter) return null;
  if (secretAsk && pendingAsk.credential && run.userId !== input.answeredByUserId) return null;
  let approvalEffect: { id: string; kind: string; request: unknown; runId: string } | null = null;
  let approvalUserId: string | null = null;

  if (approvalAsk) {
    if (!pendingAsk.actions?.some((action) => action.id === input.answer)) return null;
    approvalEffect = await tx.externalEffect.findFirst({
      where: {
        id: pendingAsk.approvalEffectId,
        spaceId: input.spaceId,
        runId: input.runId,
        status: "intended",
      },
    });
    if (!approvalEffect) return null;
    if (input.deviceApprovalValidator) {
      if (input.answer !== "allow" && input.answer !== "deny") return null;
      await input.deviceApprovalValidator(tx, approvalEffect);
    }
    if (input.answer === "always") {
      if (run.userId !== input.answeredByUserId) return null;
      approvalUserId = input.answeredByUserId;
    }
  }

  const peerHold =
    approvalEffect?.kind === "peer_hold"
      ? await tx.botMessageDelivery.findFirst({
          where: {
            approvalEffectId: approvalEffect.id,
            spaceId: input.spaceId,
            userId: run.userId,
            state: "held",
          },
        })
      : null;
  if (
    approvalEffect?.kind === "peer_hold" &&
    (!peerHold ||
      input.answeredByUserId !== run.userId ||
      !["allow", "deny"].includes(input.answer))
  )
    return null;
  if (peerHold) {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${peerHold.recipientThreadId} FOR UPDATE`;
    if (input.answer === "allow") {
      const goal = peerHold.goalId
        ? await tx.teamGoal.findFirst({
            where: {
              id: peerHold.goalId,
              rootTaskId: peerHold.rootTaskId,
              spaceId: peerHold.spaceId,
              userId: peerHold.userId,
              status: "running",
              untilAt: { gt: new Date() },
            },
          })
        : null;
      const root = await tx.delegationRoot.findUnique({
        where: { rootTaskId: peerHold.rootTaskId },
      });
      const group = goal
        ? await tx.chatGroup.findFirst({
            where: {
              id: goal.groupId,
              spaceId: peerHold.spaceId,
              userId: peerHold.userId,
              archivedAt: null,
              coordinatorBotId: peerHold.senderBotId,
              members: { some: { botId: peerHold.recipientBotId, bot: { archivedAt: null } } },
            },
          })
        : null;
      const wakeLimit = goal
        ? await checkPeerWakeLimits(tx, {
            spaceId: peerHold.spaceId,
            userId: peerHold.userId,
            goalId: goal.id,
            now: new Date(),
          })
        : null;
      if (wakeLimit) {
        await recordPeerTrafficBlock(tx, {
          spaceId: peerHold.spaceId,
          userId: peerHold.userId,
          groupId: goal?.groupId,
          goalId: goal?.id,
          reason: wakeLimit,
          now: new Date(),
        });
        return null;
      }
      if (
        !goal ||
        !root ||
        !group ||
        peerHold.expiresAt <= new Date() ||
        root.cancelRequestedAt ||
        root.deadlineAt <= new Date() ||
        root.usedTokens >= Math.min(root.tokenLimit, goal.tokenLimit) ||
        (await peerTrafficPaused(tx, {
          spaceId: peerHold.spaceId,
          userId: peerHold.userId,
          groupId: goal.groupId,
        })) ||
        (await goalBotAuthorityFingerprint(tx, {
          spaceId: peerHold.spaceId,
          userId: peerHold.userId,
          goalId: goal.id,
          rootTaskId: root.rootTaskId,
          botId: peerHold.recipientBotId,
        })) !== peerHold.authorityFingerprint
      )
        return null;
      // An effect-bound hold approves only the exact digest-bound descriptor captured
      // when the hold was created. If the stored request or the delivery's descriptor
      // list no longer proves that binding, refuse the answer like any other stale
      // approval: the card stays pending and nothing is released.
      const boundHold = peerHoldBoundEffect(approvalEffect!.request);
      if (boundHold.kind === "invalid") return null;
      if (boundHold.kind === "bound") {
        const storedEffects = PeerEffectDescriptorsSchema.safeParse(peerHold.requestedEffects);
        const binding = storedEffects.success
          ? classifyPeerEffectBinding(storedEffects.data)
          : { kind: "preparation-only" as const };
        if (
          binding.kind !== "effect-bound" ||
          binding.effect.toolName !== boundHold.effect.toolName ||
          binding.effect.resourceRef !== boundHold.effect.resourceRef ||
          binding.effect.argsDigest !== boundHold.effect.argsDigest
        )
          return null;
      }
    }
  }

  if (peerHold && input.answer === "deny" && peerHold.delegationId)
    await finishDelegation(tx, peerHold.delegationId, "cancelled", "Peer request denied.");
  const queued = await tx.run.updateMany({
    where: {
      id: input.runId,
      spaceId: input.spaceId,
      threadId: runThreadId,
      status: "waiting_input",
    },
    data: {
      status: peerHold && input.answer === "deny" ? "cancelled" : "queued",
      turnCheckpoint: null,
      ...(peerHold && input.answer === "deny" ? { completedAt: new Date() } : {}),
      ...(choiceAsk ? { checkpoint: null } : {}),
    },
  });
  if (queued.count !== 1) return null;
  if (peerHold) {
    const deliveryState = input.answer === "allow" ? "delivered" : "denied";
    await tx.botMessageDelivery.update({
      where: { id: peerHold.id },
      data: {
        state: deliveryState,
        ...(deliveryState === "delivered"
          ? { deliveredAt: new Date(), wakeAdmittedAt: new Date() }
          : { outcome: "denied" }),
      },
    });
    await appendBotMessageAuditInTransaction(tx, peerHold, deliveryState);
    await tx.task.update({
      where: { id: run.taskId },
      data: { status: deliveryState === "denied" ? "cancelled" : "queued" },
    });
    for (const messageId of [peerHold.outboundMessageId, peerHold.inboundMessageId]) {
      if (!messageId) continue;
      const receipt = await tx.message.findUnique({ where: { id: messageId } });
      if (!receipt) continue;
      const receiptBlocks = (receipt.blocks as MessageBlock[]).map((block) =>
        (block.kind === "bot_message_sent" || block.kind === "bot_message_received") &&
        block.deliveryId === peerHold.id
          ? { ...block, deliveryState }
          : block,
      );
      await tx.message.update({ where: { id: messageId }, data: { blocks: receiptBlocks } });
      await appendEventInTransaction(tx, {
        spaceId: peerHold.spaceId,
        threadId: receipt.threadId,
        botId: peerHold.recipientBotId,
        type: "thread.message.updated",
        payload: { messageId, blocks: receiptBlocks },
      });
    }
  }

  const recordedAnswer = secretAsk ? "" : (selectedChoice?.id ?? input.answer);

  if (approvalAsk) {
    const allowed = input.answer === "allow" || input.answer === "always";
    await tx.externalEffect.update({
      where: { id: approvalEffect!.id },
      data: {
        status: allowed ? "approved" : "denied",
        decision: allowed ? "allow" : "deny",
        decisionByUserId: input.answeredByUserId,
        decisionAt: new Date(),
      },
    });
    if (input.answer === "always") {
      await setApprovalRule(
        tx,
        {
          spaceId: input.spaceId,
          createdByUserId: approvalUserId!,
          effect: "always_allow",
          matchKind: "tool",
          matchValue: approvalEffect!.kind,
        },
        { overridesBotId: run.botId },
      );
    }
  } else if (secretAsk) {
    await runSecretWriter!.store({
      botId: run.botId,
      credential: pendingAsk.credential,
      runId: input.runId,
      userId: run.userId,
      spaceId: input.spaceId,
      plaintext: input.answer,
      tx,
    });
    await tx.externalEffect.updateMany({
      where: {
        runId: input.runId,
        spaceId: input.spaceId,
        kind: "request_secret",
        status: "intended",
      },
      data: {
        status: "approved",
        ...(pendingAsk.credential ? { result: { credentialSaved: pendingAsk.credential } } : {}),
      },
    });
  } else if (selectedChoice?.id !== "remote-retry") {
    const resumeLabel = selectedChoice
      ? resumeChoiceLabel(selectedChoice, run.checkpoint)
      : undefined;
    const task = await tx.task.updateMany({
      where: { runs: { some: { id: input.runId } } },
      data: {
        prompt: selectedChoice
          ? `Selected choice ${selectedChoice.id}: ${resumeLabel}`
          : input.answer,
      },
    });
    if (task.count !== 1) throw new Error("Run task was not available to answer");
  }

  const blocks = parsed.data.map((block) =>
    block === pendingAsk
      ? {
          ...block,
          status: "answered" as const,
          answer: recordedAnswer,
        }
      : block,
  );
  await tx.message.update({ where: { id: message.id }, data: { blocks } });
  const updated = await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: run.botId,
    type: "thread.message.updated",
    runId: peerHold && input.answer === "deny" ? undefined : input.runId,
    payload: { messageId: message.id, role: "bot", blocks },
  });
  return { threadId: updated.threadId, seq: updated.seq };
}

export async function answerRunInput(
  prisma: PrismaClient,
  input: AnswerRunInput,
  realtime?: RealtimeFanout,
  runSecretWriter?: RunSecretWriter,
): Promise<boolean> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) =>
    commitAnswerRunInput(tx, input, runSecretWriter),
  );

  if (!committed) return false;
  await notifyRealtime(realtime, committed.threadId, committed.seq);
  return true;
}

/** Answer a waiting question ask with composer free-text. Approval and secret cards stay on the card path. */
export async function answerWaitingRunWithTextInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    runId: string;
    answeredByUserId: string;
    answer: string;
  },
): Promise<{ threadId: string; seq: number } | null> {
  const answer = input.answer.trim();
  if (!answer) return null;
  const found = await findPendingAsk(tx, input);
  if (!found) return null;
  if (isApprovalAskBlock(found.pendingAsk) || isSecretAskBlock(found.pendingAsk)) return null;
  return commitAnswerRunInput(tx, { ...input, messageId: found.messageId, answer });
}

export async function pauseRunForInput(
  prisma: PrismaClient,
  input: PauseRunForInput,
  realtime?: RealtimeFanout,
): Promise<boolean> {
  const committed = await withTransactionRetry(() => pauseRunForInputOnce(prisma, input));
  if (!committed) return false;
  await notifyRealtime(realtime, committed.threadId, committed.seq);
  if (committed.ownSeq !== undefined)
    await notifyRealtime(realtime, input.threadId, committed.ownSeq);
  return true;
}

async function pauseRunForInputOnce(prisma: PrismaClient, input: PauseRunForInput) {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const target = await delegationApprovalTarget(
      tx,
      input.runId,
      input.threadId,
      input.botId,
      input.blocks,
      input.helperDelegationId,
    );
    // Thread row first, then the delegated root task. clearThread and finalizeRun agree.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    // Read the held place before the run leaves `running`, which releases it, so the
    // pause card can still fill it below.
    const pausingRun = await tx.run.findUnique({
      where: { id: input.runId },
      select: { replySeq: true },
    });
    const paused = await tx.run.updateMany({
      where: {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      data: {
        status: "waiting_input",
        leaseOwner: null,
        leaseExpiresAt: null,
        turnCheckpoint: null,
        ...(input.offeredActions?.length
          ? { checkpoint: choiceAskCheckpoint(input.offeredActions) }
          : {}),
      },
    });
    if (paused.count !== 1) return null;

    const attempt = await tx.attempt.updateMany({
      where: {
        id: input.attemptId,
        runId: input.runId,
        fence: input.leaseFence,
        status: "running",
      },
      data: { status: "waiting_input", finishedAt: new Date() },
    });
    if (attempt.count !== 1) throw new Error("Active run attempt was not available to pause");

    const clientNonce = target.clientNonce ?? input.clientNonce;
    const existing = clientNonce
      ? await tx.message.findUnique({
          where: { threadId_clientNonce: { threadId: target.threadId, clientNonce } },
        })
      : null;
    const message =
      existing ??
      (await createThreadMessageInTransaction(tx, {
        clientNonce,
        threadId: target.threadId,
        role: "bot",
        blocks: target.blocks,
        botId: target.botId,
        runId: input.runId,
        // The card fills the reply's held place only when it lands on the run's own
        // thread; a delegated approval card lands on the coordinator thread.
        heldReplySeq:
          target.threadId === input.threadId ? (pausingRun?.replySeq ?? undefined) : undefined,
      }));
    await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      type: "thread.message.created",
      runId: input.runId,
      payload: { messageId: message.id, role: "bot", blocks: target.blocks },
    });
    const waitingRun = await tx.run.findUnique({ where: { id: input.runId } });
    const waitingDelegationId = input.helperDelegationId ?? waitingRun?.delegationId;
    if (waitingDelegationId) {
      const row = await tx.delegation.findUniqueOrThrow({ where: { id: waitingDelegationId } });
      // Acquire the coordinator thread before the root task, even for a worker thread.
      await lockDelegationRoot(tx, row.rootTaskId);
      await appendTaskEvent(
        tx,
        row,
        input.blocks.some(isApprovalAskBlock) ? "waiting-approval" : "blocked",
        "Waiting for a response",
        { action: "Open conversation" },
      );
    }
    const waitingEvent = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      type: "run.waiting_input",
      runId: input.runId,
      payload: {},
    });
    // The question can land on the coordinator's thread. The run's own thread waits too.
    const ownEvent =
      target.threadId === input.threadId
        ? undefined
        : await appendEventInTransaction(tx, {
            spaceId: input.spaceId,
            threadId: input.threadId,
            botId: input.botId,
            type: "run.waiting_input",
            runId: input.runId,
            payload: {},
          });
    // A room member that pauses to ask the person marks its coordination round
    // "waiting for you" instead of leaving the line pending.
    const memberDelegation = waitingRun?.delegationId
      ? await tx.delegation.findUnique({
          where: { id: waitingRun.delegationId },
          select: { actingBotId: true, actingName: true, admissionKey: true },
        })
      : null;
    const coordination = memberDelegation
      ? await recordGroupAskOutcomeInTransaction(tx, {
          spaceId: input.spaceId,
          threadId: input.threadId,
          delegation: memberDelegation,
          delegationStatus: "running",
          runStatus: "waiting_input",
        })
      : null;
    await tx.event.deleteMany({ where: { runId: input.runId, type: "thread.progress" } });
    return {
      threadId: waitingEvent.threadId,
      seq: coordination?.seq ?? waitingEvent.seq,
      ownSeq: ownEvent?.seq,
    };
  });
}

/**
 * What a release of the screen leaves on the run until the worker's next turn reads it.
 * Keep in step with TAKEOVER_RESUME_CHECKPOINTS in packages/adapters/src/takeover-resume.ts.
 */
const TAKEOVER_RELEASE_CHECKPOINTS = ["takeover", "takeover-skipped"];

export async function pauseRunForTakeover(
  prisma: PrismaClient,
  input: PauseRunForTakeover,
  realtime?: RealtimeFanout,
): Promise<boolean> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // A takeover pause serializes on the thread before run state changes.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    const paused = await tx.run.updateMany({
      where: {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
        // The person has just released the screen (Done, Skip or expiry) and this turn has not
        // been told yet. Asking again now would erase that decision, so the pause is refused;
        // the worker requeues and the next turn starts from the release. Spelled as OR because
        // a bare NOT IN is not true for a null checkpoint.
        OR: [{ checkpoint: null }, { checkpoint: { notIn: TAKEOVER_RELEASE_CHECKPOINTS } }],
      },
      data: {
        status: "waiting_takeover",
        leaseOwner: null,
        leaseExpiresAt: null,
        checkpoint: null,
      },
    });
    if (paused.count !== 1) return null;

    const attempt = await tx.attempt.updateMany({
      where: {
        id: input.attemptId,
        runId: input.runId,
        fence: input.leaseFence,
        status: "running",
      },
      data: { status: "waiting_takeover", finishedAt: new Date() },
    });
    if (attempt.count !== 1) throw new Error("Active run attempt was not available to pause");

    const now = new Date();
    // Serialize with concurrent computer/takeover grants that mutate the same row.
    await tx.$queryRaw`
      SELECT id FROM computers WHERE id = ${input.computerId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
    const computer = await tx.computer.findFirst({
      where: { id: input.computerId, spaceId: input.spaceId },
      select: {
        controlHolder: true,
        controlBotId: true,
        controlLeaseId: true,
        controlLeaseExpiresAt: true,
      },
    });
    const activeUserLease = Boolean(
      computer?.controlHolder === "user" &&
        computer.controlLeaseId &&
        computer.controlLeaseExpiresAt &&
        computer.controlLeaseExpiresAt.getTime() > now.getTime(),
    );
    // Keep an active same-bot user lease so Skip / I'm done appear immediately.
    // Preserve another bot's active lease — computer/takeover owns revocation. Do not attach
    // this run to that lease: release validates controlBotId and could clear the binding without
    // resuming the waiting run. The requesting bot's takeover flow binds it after revocation.
    // Otherwise clear stale control, but bind controlRunId so takeoverRequested is true.
    const retainControl = Boolean(activeUserLease && computer?.controlBotId === input.botId);
    const preserveForeignLease = Boolean(
      activeUserLease && computer?.controlBotId && computer.controlBotId !== input.botId,
    );
    const marked = await tx.computer.updateMany({
      where: { id: input.computerId, spaceId: input.spaceId },
      data: retainControl
        ? { state: "running", controlRunId: input.runId }
        : preserveForeignLease
          ? { state: "running" }
          : {
              state: "running",
              controlHolder: "none",
              controlLeaseId: null,
              controlLeaseExpiresAt: null,
              controlBotId: null,
              controlRunId: input.runId,
            },
    });
    if (marked.count !== 1) throw new Error("Computer was not available to mark for takeover");

    const waitingEvent = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "computer.takeover.requested",
      runId: input.runId,
      payload: {
        reason: input.reason,
        blocks: input.blocks,
        takeoverRequested: true,
        retainedControl: retainControl,
      },
    });
    await tx.event.deleteMany({ where: { runId: input.runId, type: "thread.progress" } });
    return { threadId: waitingEvent.threadId, seq: waitingEvent.seq };
  });

  if (!committed) return false;
  await notifyRealtime(realtime, committed.threadId, committed.seq);
  return true;
}

export async function finalizeComputerControlRelease(
  prisma: PrismaClient,
  input: FinalizeComputerControlReleaseInput,
  realtime?: RealtimeFanout,
): Promise<FinalizeComputerControlReleaseResult | false> {
  const committed = await withTransactionRetry(() =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const cleared = await tx.computer.updateMany({
        where: {
          id: input.computerId,
          spaceId: input.spaceId,
          controlBotId: input.botId,
          controlLeaseId: input.leaseId,
          controlRunId: input.runId,
        },
        data: {
          controlHolder: input.holder,
          controlLeaseId: null,
          controlLeaseExpiresAt: null,
          controlBotId: null,
          controlRunId: null,
        },
      });
      if (cleared.count !== 1) return null;

      const checkpoint =
        input.reason === "skipped" || input.reason === "expired" ? "takeover-skipped" : "takeover";
      const resumed = input.runId
        ? await tx.run.updateMany({
            where: {
              id: input.runId,
              spaceId: input.spaceId,
              botId: input.botId,
              status: "waiting_takeover",
            },
            data: {
              status: "queued",
              checkpoint,
            },
          })
        : { count: 0 };
      // A steered continue may already hold the run as leased/running. Stamp the
      // checkpoint without stealing the lease so the worker can restore tools.
      const stamped =
        input.runId && resumed.count !== 1
          ? await tx.run.updateMany({
              where: {
                id: input.runId,
                spaceId: input.spaceId,
                botId: input.botId,
                status: { in: ["leased", "running"] },
              },
              data: { checkpoint },
            })
          : { count: 0 };
      const runId = resumed.count === 1 || stamped.count === 1 ? input.runId : null;

      const bot = await tx.bot.findFirst({
        where: { id: input.botId, spaceId: input.spaceId },
        select: { thread: { select: { id: true } } },
      });
      if (!bot?.thread) return { threadId: null, seq: null, runId };
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: bot.thread.id,
        botId: input.botId,
        runId: runId ?? undefined,
        type: "computer.takeover.released",
        payload: {
          holder: input.holder,
          leaseId: input.leaseId,
          reason: input.reason,
        },
      });
      return { threadId: event.threadId, seq: event.seq, runId };
    }),
  );

  if (!committed) return false;
  if (committed.threadId && committed.seq !== null) {
    await notifyRealtime(realtime, committed.threadId, committed.seq);
  }
  return { runId: committed.runId };
}

export async function appendEvent(
  prisma: PrismaClient,
  input: AppendEventInput,
  realtime?: RealtimeFanout,
): Promise<ProductEvent> {
  const event = await prisma.$transaction((tx: Prisma.TransactionClient) =>
    appendEventInTransaction(tx, input),
  );
  const productEvent = mapProductEvent(event);
  await notifyRealtime(realtime, event.threadId, event.seq);
  return productEvent;
}

export async function finalizeRun(
  prisma: PrismaClient,
  input: FinalizeRunInput,
  realtime?: RealtimeFanout,
  jobs?: JobPublisher,
): Promise<FinalizeRunResult | false> {
  const committed = await withTransactionRetry(() => finalizeRunOnce(prisma, input));
  if (!committed) return false;
  try {
    input.onCommitted?.();
  } catch {
    /* Telemetry cannot invalidate a durable outcome. */
  }
  let continuationRunId = committed.continuationRunId;
  if (input.outcome === "completed" && !continuationRunId) {
    const run = await prisma.run.findUnique({
      where: { id: input.runId },
      select: { delegationRootTaskId: true },
    });
    const pending = run?.delegationRootTaskId
      ? await prisma.botMessageWake.findFirst({
          where: {
            rootTaskId: run.delegationRootTaskId,
            recipientBotId: input.botId,
            recipientThreadId: input.threadId,
            state: { in: ["pending", "sealed", "retry_wait"] },
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { id: true },
        })
      : null;
    if (pending) {
      const dispatched = await dispatchBotMessageWake(prisma, pending.id).catch((error) => {
        getLogger().error("peer wake admission after finalization", error);
        return null;
      });
      if (dispatched) {
        continuationRunId = dispatched.runId;
        committed.updatedThreads.push(...dispatched.updatedThreads);
      }
    }
  }
  await notifyRealtime(realtime, committed.threadId, committed.seq);
  if (committed.summary)
    await notifyRealtime(realtime, committed.summary.threadId, committed.summary.seq);
  for (const update of committed.updatedThreads)
    await notifyRealtime(realtime, update.threadId, update.seq);
  // The reply and continuation are already durable and visible. Evidence work is
  // optional background work and must never hold their delivery.
  if (jobs) {
    const enqueue = () => jobs.enqueue(evidenceSealJob(input.runId));
    void (
      input.deadlineAt ? beforeDeadline("evidence-enqueue", input.deadlineAt, enqueue) : enqueue()
    ).catch((error) => {
      if (error instanceof StepDeadlineExceeded)
        getLogger().warn("run.step.timed_out", { step: error.step });
      else getLogger().warn("evidence seal enqueue failed");
    });
  }
  return { continuationRunId };
}

/**
 * Reply text for readers that must not treat a reasoning summary or our own restart note as
 * something the bot said.
 */
export function replyTextFromBlocks(blocks: readonly MessageBlock[]): string {
  return blocks
    .flatMap((block) =>
      "text" in block &&
      !isReasoningSummaryBlock(block) &&
      block.kind !== "coordination" &&
      !(block.kind === "progress" && block.text === RESTART_SESSION_MESSAGE)
        ? [block.text]
        : [],
    )
    .join("\n");
}

/**
 * A peer-message run keeps each reasoning summary as its own record entry.
 * The reply bubble is everything else that has text, with the same redaction
 * the bubble had before summaries were stored.
 */
export function peerRunMessageBlocks(blocks: readonly MessageBlock[]): MessageBlock[] {
  const reasoning = blocks.flatMap((block) => {
    if (block.kind === "progress" && block.reasoning === true) {
      return [{ ...block, text: redactTaskValue(block.text) }];
    }
    return [];
  });
  const reply = redactTaskValue(replyTextFromBlocks(blocks));
  return [...reasoning, ...(reply.trim() ? [{ kind: "text" as const, text: reply }] : [])];
}

/** Stamps one turn-level wall-clock duration on the final tool block. */
export function completedRunBlocks(
  blocks: MessageBlock[],
  startedAt: Date | null,
  completedAt: Date,
): MessageBlock[] {
  if (!startedAt) return blocks;
  const durationMs = completedAt.getTime() - startedAt.getTime();
  if (!Number.isFinite(durationMs) || durationMs < 0) return blocks;
  const index = blocks.findLastIndex((block) => block.kind === "steps");
  if (index < 0) return blocks;
  return blocks.map((block, blockIndex) =>
    blockIndex === index && block.kind === "steps"
      ? { ...block, durationMs: Math.round(durationMs) }
      : block,
  );
}

async function finalizeRunOnce(
  prisma: PrismaClient,
  input: FinalizeRunInput,
): Promise<{
  threadId: string;
  seq: number;
  continuationRunId: string | null;
  summary?: { threadId: string; seq: number };
  updatedThreads: { threadId: string; seq: number }[];
} | null> {
  if (input.deadlineAt !== undefined && input.deadlineAt <= Date.now())
    throw new StepDeadlineExceeded("persist");
  const commit = async (tx: Prisma.TransactionClient) => {
    // Claiming and delivery take the bot before its thread. Completion may also
    // write the coordinator summary, so acquire the bot before either thread.
    await tx.$queryRaw`SELECT id FROM bots WHERE id = ${input.botId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
    const lineage = await tx.run.findUnique({
      where: { id: input.runId },
      select: { delegationRootTaskId: true },
    });
    if (lineage?.delegationRootTaskId) {
      const root = await tx.delegationRoot.findUnique({
        where: { rootTaskId: lineage.delegationRootTaskId },
        select: { coordinatorThreadId: true },
      });
      if (root && root.coordinatorThreadId !== input.threadId)
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${root.coordinatorThreadId} FOR UPDATE`;
    }
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    if (lineage?.delegationRootTaskId)
      await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${lineage.delegationRootTaskId} FOR UPDATE`;
    let writableRun:
      | {
          startedAt: Date | null;
          originDeviceGrantId: string | null;
          remoteRootTaskId: string | null;
          delegationId: string | null;
          delegationRootTaskId: string | null;
          replySeq: number | null;
        }
      | undefined;
    try {
      writableRun = await assertRunCanWriteHistory(tx, input.runId);
    } catch (error) {
      if (error instanceof RunHistoryWriteError) return null;
      throw error;
    }
    const now = new Date();
    const terminal = await tx.run.updateMany({
      where: {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        taskId: input.taskId,
        status: "running",
        cancelRequestedAt: null,
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      data: {
        status: input.outcome,
        error: input.outcome === "failed" ? input.error : null,
        completedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
    if (terminal.count !== 1) return null;

    const attempt = await tx.attempt.updateMany({
      where: {
        id: input.attemptId,
        runId: input.runId,
        fence: input.leaseFence,
        status: "running",
      },
      data: {
        status: input.outcome,
        error: input.outcome === "failed" ? input.error : null,
        finishedAt: now,
      },
    });
    if (attempt.count !== 1) throw new Error("Active run attempt was not available to finalize");

    const task = await tx.task.updateMany({
      where: {
        id: input.taskId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
      },
      data: { status: input.outcome },
    });
    if (task.count !== 1) throw new Error("Run task was not available to finalize");

    const pinProblem = input.outcome === "failed" ? input.runtimeProblem : undefined;
    const recordedSource = pinProblem
      ? (
          await tx.run.findUnique({
            where: { id: input.runId },
            select: { runtimePinSource: true },
          })
        )?.runtimePinSource
      : null;
    const groupSource = RuntimePinSourceSchema.safeParse(recordedSource).data;
    const failedGroupPin = pinProblem && groupSource?.kind === "group-member";
    if (failedGroupPin) {
      const bot = await tx.bot.findUnique({ where: { id: input.botId }, select: { name: true } });
      const blocks = [
        groupModelFailureNotice(pinProblem.code, bot?.name ?? null, pinProblem.reasonId),
      ];
      const notice = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        role: "system",
        blocks,
        botId: input.botId,
        runId: input.runId,
        clientNonce: `group-model-failed:${input.runId}`,
        markUnread: true,
      });
      await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        runId: input.runId,
        payload: { messageId: notice.id, role: "system", blocks },
      });
    }

    let finalMessageId: string | null = null;
    const delegation =
      writableRun?.delegationId && writableRun.delegationRootTaskId
        ? await tx.delegation.findFirst({
            where: { id: writableRun.delegationId, rootTaskId: writableRun.delegationRootTaskId },
            select: {
              id: true,
              kind: true,
              admissionKey: true,
              actingBotId: true,
              actingName: true,
            },
          })
        : null;
    const goalRoomAssignment =
      delegation?.kind === "group-handoff" && writableRun?.delegationRootTaskId
        ? Boolean(
            await tx.teamGoal.findFirst({
              where: {
                rootTaskId: writableRun.delegationRootTaskId,
                threadId: input.threadId,
              },
              select: { id: true },
            }),
          )
        : false;
    const peerMessageAssignment =
      delegation?.kind === "message" &&
      (delegation.admissionKey.startsWith("bot-message:") ||
        delegation.admissionKey.startsWith("message:"));
    // A bot created with a first task keeps its answer in its own chat too.
    const createdBotTask = delegation?.kind === "child";
    // A member asked by its room coordinator answers in the room under its own name.
    const groupAskAnswer = Boolean(delegation && parseGroupAskKey(delegation.admissionKey));
    const coordinationUpdates: { threadId: string; seq: number }[] = [];
    if (groupAskAnswer && delegation) {
      // The round's coordination line carries this member's outcome, so a member
      // that could not answer shows as one plain line instead of a raw error.
      const coordination = await recordGroupAskOutcomeInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        delegation,
        delegationStatus: input.outcome,
        runStatus: input.outcome,
        error: input.outcome === "failed" ? input.error : undefined,
        providerErrorKind: input.outcome === "failed" ? input.providerErrorKind : undefined,
        now,
      });
      if (coordination) coordinationUpdates.push(coordination);
    }
    if (
      input.outcome === "completed" &&
      (!writableRun?.delegationId ||
        goalRoomAssignment ||
        peerMessageAssignment ||
        createdBotTask ||
        groupAskAnswer)
    ) {
      const completedBlocks =
        peerMessageAssignment || createdBotTask
          ? peerRunMessageBlocks(input.blocks)
          : completedRunBlocks(input.blocks, writableRun?.startedAt ?? null, now);
      if (completedBlocks.length > 0) {
        const message = await createThreadMessageInTransaction(tx, {
          threadId: input.threadId,
          role: "bot",
          blocks: completedBlocks,
          botId: input.botId,
          runId: input.runId,
          markUnread: input.markUnread,
          // Read before the run left `running`, which released the place.
          heldReplySeq: writableRun?.replySeq,
        });
        finalMessageId = message.id;
        await appendEventInTransaction(tx, {
          spaceId: input.spaceId,
          threadId: input.threadId,
          botId: input.botId,
          type: "thread.message.created",
          runId: input.runId,
          payload: { messageId: message.id, role: "bot", blocks: completedBlocks },
        });
      }
    }
    if (input.outcome === "failed" && input.answer?.length && !writableRun?.delegationId) {
      const blocks = completedRunBlocks(input.answer, writableRun?.startedAt ?? null, now);
      const message = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        role: "bot",
        blocks,
        botId: input.botId,
        runId: input.runId,
        heldReplySeq: writableRun?.replySeq,
      });
      await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        runId: input.runId,
        payload: { messageId: message.id, role: "bot", blocks },
      });
    }
    let summary = writableRun?.delegationId
      ? await finishDelegation(
          tx,
          writableRun.delegationId,
          input.outcome,
          input.outcome === "completed" ? replyTextFromBlocks(input.blocks) : input.error,
          input.runId,
        )
      : undefined;
    if (peerMessageAssignment && writableRun?.delegationId) {
      const parent = await tx.botMessageDelivery.findFirst({
        where: {
          delegationId: writableRun.delegationId,
          rootTaskId: writableRun.delegationRootTaskId!,
        },
      });
      if (parent) {
        const result = await tx.delegation.findUniqueOrThrow({
          where: { id: writableRun.delegationId },
          select: { summaryMessageId: true },
        });
        const completed =
          input.outcome === "completed" && Boolean(finalMessageId && result.summaryMessageId);
        if (!parent.replyDeliveryId && completed) {
          const replyId = randomUUID();
          const goal = await tx.teamGoal.findFirst({
            where: {
              rootTaskId: parent.rootTaskId,
              spaceId: parent.spaceId,
              userId: parent.userId,
            },
            select: { id: true, groupId: true, untilAt: true },
          });
          if (goal) {
            const text = redactTaskValue(replyTextFromBlocks(input.blocks));
            const recipientAvailable = await tx.bot.findFirst({
              where: {
                id: parent.senderBotId,
                spaceId: parent.spaceId,
                userId: parent.userId,
                archivedAt: null,
              },
              select: { id: true },
            });
            const authorityFingerprint = recipientAvailable
              ? await goalBotAuthorityFingerprint(tx, {
                  spaceId: parent.spaceId,
                  userId: parent.userId,
                  goalId: goal.id,
                  rootTaskId: parent.rootTaskId,
                  botId: parent.senderBotId,
                })
              : "recipient-unavailable";
            const automaticReply = await tx.botMessageDelivery.create({
              data: {
                id: replyId,
                spaceId: parent.spaceId,
                userId: parent.userId,
                goalId: goal.id,
                rootTaskId: parent.rootTaskId,
                conversationId: parent.conversationId,
                inReplyToDeliveryId: parent.id,
                senderBotId: input.botId,
                recipientBotId: parent.senderBotId,
                pairKey: peerPairKey(input.botId, parent.senderBotId),
                senderThreadId: input.threadId,
                recipientThreadId: parent.senderThreadId,
                sourceRunId: input.runId,
                sourceDelegationId: writableRun.delegationId,
                usageRunIds: [input.runId],
                targetGroupId: goal.groupId,
                intent: "result",
                outboundMessageId: finalMessageId!,
                inboundMessageId: result.summaryMessageId!,
                state: "delivered",
                hop: parent.hop + 1,
                authorityFingerprint,
                requestFingerprint: createHash("sha256").update(text).digest("hex"),
                idempotencyKey: `auto-result:${writableRun.delegationId}`,
                expiresAt: new Date(Math.min(goal.untilAt.getTime(), now.getTime() + 3_600_000)),
                deliveredAt: now,
              },
            });
            await appendBotMessageAuditInTransaction(tx, automaticReply, "queued");
            await appendBotMessageAuditInTransaction(tx, automaticReply, "delivered");
            await tx.botMessageDelivery.update({
              where: { id: parent.id },
              data: {
                replyDeliveryId: replyId,
                state: "replied",
                repliedAt: now,
                outcome: "completed",
              },
            });
            await appendBotMessageAuditInTransaction(tx, parent, "replied");
            const receipt = await tx.message.findUniqueOrThrow({
              where: { id: result.summaryMessageId! },
            });
            const receiptBlock = (receipt.blocks as MessageBlock[]).find(
              (block) => block.kind === "bot_message_received",
            );
            if (receiptBlock?.kind !== "bot_message_received")
              throw new Error("Delegation receipt is unavailable.");
            const blocks = (receipt.blocks as MessageBlock[]).map((block) =>
              block.kind === "bot_message_received"
                ? { ...block, deliveryId: replyId, deliveryState: "delivered" as const }
                : block,
            );
            await tx.message.update({ where: { id: receipt.id }, data: { blocks } });
            const automaticPrompt = buildBotMessageWakePrompt({
              from: { id: input.botId, name: receiptBlock.fromBotName },
              text: receiptBlock.text,
              intent: receiptBlock.intent,
            });
            await appendBotMessageWakeInTransaction(
              tx,
              automaticReply,
              buildCompletionReviewPrompt(automaticPrompt).length,
              true,
            );
            await tx.delegation.updateMany({
              where: { id: writableRun.delegationId, coordinatorWokenAt: null },
              data: { coordinatorWokenAt: now },
            });
            summary = await appendEventInTransaction(tx, {
              spaceId: parent.spaceId,
              threadId: receipt.threadId,
              botId: parent.senderBotId,
              type: "thread.message.updated",
              payload: { messageId: receipt.id, blocks },
            });
          }
        } else if (!parent.replyDeliveryId) {
          await tx.botMessageDelivery.update({
            where: { id: parent.id },
            data: {
              state: "failed",
              outcome: input.outcome,
              failureCode: input.outcome === "failed" ? "run-failed" : "empty-result",
            },
          });
        } else {
          await tx.botMessageDelivery.update({
            where: { id: parent.id },
            data: { outcome: input.outcome },
          });
        }
        const receiptState = (
          await tx.botMessageDelivery.findUniqueOrThrow({
            where: { id: parent.id },
            select: { state: true },
          })
        ).state as "delivered" | "replied" | "failed";
        for (const messageId of [parent.outboundMessageId, parent.inboundMessageId]) {
          if (!messageId) continue;
          const projection = await tx.message.findUniqueOrThrow({ where: { id: messageId } });
          const blocks = (projection.blocks as MessageBlock[]).map((block) =>
            (block.kind === "bot_message_sent" || block.kind === "bot_message_received") &&
            block.deliveryId === parent.id
              ? { ...block, deliveryState: receiptState, queuedForBusy: false }
              : block,
          );
          await tx.message.update({ where: { id: messageId }, data: { blocks } });
          const event = await appendEventInTransaction(tx, {
            spaceId: parent.spaceId,
            threadId: projection.threadId,
            botId:
              projection.threadId === parent.senderThreadId
                ? parent.senderBotId
                : parent.recipientBotId,
            type: "thread.message.updated",
            payload: { messageId, blocks },
          });
          if (projection.threadId === parent.senderThreadId) summary = event;
        }
      }
    }
    await persistDispatchSummary(
      tx,
      { taskId: input.taskId, ...writableRun },
      input.outcome === "completed" ? "done" : "failed",
      finalMessageId,
    );
    const lastEvent = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: input.outcome === "completed" ? "run.completed" : "run.failed",
      runId: input.runId,
      payload:
        input.outcome === "completed"
          ? {}
          : {
              error: input.error,
              ...(input.providerErrorKind ? { providerErrorKind: input.providerErrorKind } : {}),
              ...(input.runtimeProblem
                ? {
                    runtimeProblem: groupSource
                      ? { ...input.runtimeProblem, source: groupSource }
                      : input.runtimeProblem,
                  }
                : {}),
            },
    });
    await tx.event.deleteMany({ where: { runId: input.runId, type: "thread.progress" } });
    const peerSettlement = await settleBotMessageWakesInTransaction(
      tx,
      input.runId,
      input.outcome === "completed",
      input.outcome === "failed" ? input.runtimeProblem?.code : undefined,
    );
    const quietUpdates = await settleQuietBotMessageClaimsInTransaction(
      tx,
      input.runId,
      input.leaseFence,
      input.outcome === "completed",
    );
    if (input.outcome === "completed") {
      await tx.steeringMessage.deleteMany({
        where: { runId: input.runId, claimedAt: { not: null } },
      });
      await tx.steeringMessage.updateMany({
        where: { runId: input.runId },
        data: { runId: null },
      });
    } else {
      const failing = await tx.run.findUniqueOrThrow({
        where: { id: input.runId },
        select: {
          clientNonce: true,
          sourceMessage: { select: { seq: true } },
        },
      });
      const batchSeq =
        isSteeringContinuationClientNonce(failing.clientNonce) && failing.sourceMessage
          ? failing.sourceMessage.seq
          : null;
      // Keep a follow-up's original batch out of the next continuation. Release
      // newer messages and adopted rows. An ordinary run releases every row.
      await tx.steeringMessage.updateMany({
        where: {
          runId: input.runId,
          ...(batchSeq == null
            ? {}
            : {
                OR: [{ adopted: true }, { message: { seq: { gt: batchSeq } } }],
              }),
        },
        data: { runId: null, claimedAt: null, adopted: false },
      });
    }
    const steeringContinuationRunId =
      peerSettlement.continuationRunId || (input.outcome === "failed" && input.runtimeProblem)
        ? null
        : await createSteeringContinuation(tx, input);
    if (input.outcome === "failed" && input.releaseUnclaimedSteering) {
      // Only fresh work can queue another follow-up. Give it the untouched batch
      // too, or leave the batch unassigned if none was queued. Keeping the batches
      // together prevents them from requeuing each other on repeated boot failures.
      await tx.steeringMessage.updateMany({
        where: { runId: input.runId, claimedAt: null },
        data: { runId: steeringContinuationRunId },
      });
    }
    const continuationRunId = peerSettlement.continuationRunId ?? steeringContinuationRunId;
    await tx.bot.update({ where: { id: input.botId }, data: { updatedAt: now } });
    coordinationUpdates.push(...peerSettlement.updatedThreads, ...quietUpdates);
    return {
      threadId: lastEvent.threadId,
      seq: lastEvent.seq,
      continuationRunId,
      summary,
      updatedThreads: coordinationUpdates,
    };
  };
  if (input.deadlineAt === undefined) return prisma.$transaction(commit);
  const remaining = input.deadlineAt - Date.now();
  if (remaining < 2) throw new StepDeadlineExceeded("persist");
  const maxWait = Math.min(5_000, Math.floor(remaining / 2));
  // Acquisition and transaction execution together fit the caller's deadline.
  return prisma.$transaction(commit, { maxWait, timeout: remaining - maxWait });
}

/**
 * Runs created by createSteeringContinuation carry this clientNonce prefix so a
 * failed follow-up can be told from an ordinary run. Its original batch alone
 * must never trigger another continuation.
 */
export const STEERING_CONTINUATION_CLIENT_NONCE_PREFIX = "steering-continuation:";

export function isSteeringContinuationClientNonce(clientNonce: string | null | undefined): boolean {
  return Boolean(clientNonce?.startsWith(STEERING_CONTINUATION_CLIENT_NONCE_PREFIX));
}

async function createSteeringContinuation(
  tx: Prisma.TransactionClient,
  input: FinalizeRunBase,
): Promise<string | null> {
  const active = await tx.run.findMany({
    where: {
      threadId: input.threadId,
      botId: input.botId,
      status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
    },
    select: {
      id: true,
      delegationId: true,
      trigger: true,
      outsideSource: true,
      sourceMessage: { select: { blocks: true } },
    },
  });
  // A queued desk peer or a run from outside cannot consume private steering and must not
  // suppress its reply.
  for (const run of active) {
    if (!startedOutside(run) && !(await isReadOnlyPeerRun(tx, run))) return null;
  }
  const pending = await tx.steeringMessage.findMany({
    where: {
      botId: input.botId,
      runId: null,
      message: { threadId: input.threadId },
    },
    include: { message: { select: { id: true, blocks: true, seq: true } } },
    orderBy: [{ message: { seq: "asc" } }, { id: "asc" }],
  });
  if (pending.length === 0) return null;
  const last = pending.at(-1)!;
  // The continuation answers on the finished run's behalf, so it carries the
  // run's goal scope: peer deliveries it takes over acknowledge against the
  // same recipient fence, and admission derives the same peer authority.
  const source = await tx.run.findUniqueOrThrow({
    where: { id: input.runId },
    select: { goalId: true, delegationRootTaskId: true, readPrivate: true },
  });
  const task = await tx.task.create({
    data: {
      spaceId: input.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      userId: pending[0]!.userId,
      prompt: "Respond to the user's steering context.",
      status: "queued",
    },
  });
  const run = await tx.run.create({
    data: {
      ...(await inheritedRemoteOrigin(tx, input.runId)),
      ...(source.goalId ? { goalId: source.goalId } : {}),
      ...(source.delegationRootTaskId ? { delegationRootTaskId: source.delegationRootTaskId } : {}),
      readPrivate: source.readPrivate,
      spaceId: input.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      taskId: task.id,
      userId: pending[0]!.userId,
      status: "queued",
      trigger: "follow_up",
      // One finalization creates at most one continuation, so the finishing run's
      // id keeps the nonce unique within the space.
      clientNonce: `${STEERING_CONTINUATION_CLIENT_NONCE_PREFIX}${input.runId}`,
      sourceMessageId: last.message.id,
    },
  });
  await tx.steeringMessage.updateMany({
    where: { id: { in: pending.map((item) => item.id) }, runId: null },
    data: { runId: run.id, claimedAt: null, adopted: false },
  });
  return run.id;
}

/** The active run of a bot in a thread that the owner's message joins. */
export async function findRunToJoin(
  tx: Prisma.TransactionClient,
  input: { threadId: string; botId: string },
) {
  const active = await tx.run.findMany({
    where: {
      threadId: input.threadId,
      botId: input.botId,
      status: { in: ["running", "queued", "leased", "waiting_input", "waiting_takeover"] },
    },
    select: {
      id: true,
      taskId: true,
      delegationId: true,
      status: true,
      trigger: true,
      outsideSource: true,
      sourceMessage: { select: { blocks: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const joinable: typeof active = [];
  for (const run of active) {
    if (!(await isReadOnlyPeerRun(tx, run))) joinable.push(run);
  }
  return runToJoin(joinable) ?? null;
}

async function isReadOnlyPeerRun(
  tx: Prisma.TransactionClient,
  run: { delegationId: string | null },
) {
  if (!run.delegationId) return false;
  const delegation = await tx.delegation.findUnique({
    where: { id: run.delegationId },
    select: { kind: true, card: true },
  });
  return Boolean(
    delegation?.kind === "message" &&
      delegation.card &&
      typeof delegation.card === "object" &&
      !Array.isArray(delegation.card) &&
      "peerMode" in delegation.card &&
      delegation.card.peerMode === "read-only",
  );
}

export async function appendEventInTransaction(
  tx: Prisma.TransactionClient,
  input: AppendEventInput,
  terminal?: { cancelledRunId: string },
) {
  const thread = await tx.thread.update({
    where: { id: input.threadId },
    data: { nextEventSeq: { increment: 1 } },
    select: { nextEventSeq: true },
  });
  if (isCommandEvent(input.type)) {
    const payload = CommandEventPayloadSchema.parse(input.payload);
    if (payload.block.runId !== input.runId)
      throw new Error("Command run does not match event run");
    // Redelivery is idempotent and an attempt's own first finish is final. Dedupe is scoped to
    // the attempt that wrote it: a lease-lost attempt's late finish is not the recovering
    // attempt's redelivery, so it is still stored as evidence rather than dropped or merged.
    const attemptId = payload.block.attemptId;
    const existing = await tx.event.findFirst({
      where: {
        threadId: input.threadId,
        runId: input.runId,
        type: input.type,
        AND: [
          { payload: { path: ["block", "commandId"], equals: payload.block.commandId } },
          ...(attemptId === null
            ? []
            : [{ payload: { path: ["block", "attemptId"], equals: attemptId } }]),
        ],
      },
    });
    if (existing) return existing;
  }
  const run =
    !terminal || input.type !== "run.cancelled"
      ? await assertRunCanWriteHistory(tx, input.runId)
      : undefined;
  if (input.type === "thread.progress" && input.runId && run && isStreamingReplyText(input.payload))
    await holdReplyPlace(tx, input.threadId, input.runId, run);
  // Unpaired UTF-16 surrogates (e.g. a split emoji high half) are invalid JSON for Postgres.
  const payload = sanitizeJsonValue(input.payload);
  const event = await tx.event.create({
    data: {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      seq: thread.nextEventSeq - 1,
      type: input.type,
      payload: payload as Prisma.InputJsonValue,
      runId: terminal?.cancelledRunId ?? input.runId,
    },
  });
  await materializeCommandEvent(tx, event);
  return event;
}

/**
 * Hold the thread place of a run's reply from its first visible text, not from when the
 * run ends, so anything the owner sends meanwhile lands below the saved reply. One place
 * per streamed draft: the bot message that saves the text fills it, and the run leaving
 * `running` by any path releases it (a trigger on runs), so a place is never held after
 * its draft is gone. The caller has locked the thread and read the run after that lock.
 */
async function holdReplyPlace(
  tx: Prisma.TransactionClient,
  threadId: string,
  runId: string,
  run: { threadId: string; status: string; replySeq: number | null },
) {
  if (run.status !== "running" || run.replySeq !== null || run.threadId !== threadId) return;
  const thread = await tx.thread.update({
    where: { id: threadId },
    data: { nextMessageSeq: { increment: 1 } },
    select: { nextMessageSeq: true },
  });
  await tx.run.update({ where: { id: runId }, data: { replySeq: thread.nextMessageSeq - 1 } });
}

/** Reply text the owner can already see, as opposed to tool activity lines. */
function isStreamingReplyText(payload: Record<string, unknown>): boolean {
  if (payload.streaming !== true) return false;
  return (
    (typeof payload.text === "string" && payload.text.length > 0) ||
    (typeof payload.delta === "string" && payload.delta.length > 0)
  );
}

async function notifyRealtime(
  realtime: RealtimeFanout | undefined,
  threadId: string,
  cursor: number,
): Promise<void> {
  await realtime?.publish(threadTopic(threadId), JSON.stringify({ cursor })).catch(() => undefined);
}

export async function eventsAfter(
  prisma: PrismaClient,
  threadId: string,
  cursor: number,
  limit?: number,
) {
  return prisma.event.findMany({
    where: { threadId, seq: { gt: cursor } },
    orderBy: { seq: "asc" },
    ...(limit ? { take: limit } : {}),
  });
}

export async function* followThreadEvents(
  prisma: PrismaClient,
  threadId: string,
  cursor: number,
  realtime?: RealtimeFanout,
  signal?: AbortSignal,
  catchUpMs = realtime ? PUSH_CATCH_UP_MS : POLL_ONLY_CATCH_UP_MS,
): AsyncGenerator<ProductEvent> {
  let seq = cursor;
  const latch = new ChangeLatch();
  const unsubscribe = realtime
    ? await realtime
        .subscribe(threadTopic(threadId), () => latch.notify())
        .catch(() => async () => {})
    : async () => {};
  try {
    while (!signal?.aborted) {
      const observedGeneration = latch.generation;
      let batchSize = 0;
      do {
        const events = await eventsAfter(prisma, threadId, seq, EVENT_BATCH_SIZE);
        batchSize = events.length;
        for (const event of events) {
          seq = event.seq;
          yield mapProductEvent(event);
        }
      } while (batchSize === EVENT_BATCH_SIZE && !signal?.aborted);
      if (signal?.aborted) break;
      await latch.waitForChange(observedGeneration, catchUpMs, signal);
    }
  } finally {
    await unsubscribe();
  }
}

function threadTopic(threadId: string): string {
  return `thread:${threadId}`;
}

function mapProductEvent(event: {
  id: string;
  spaceId: string;
  threadId: string;
  botId: string;
  seq: number;
  type: string;
  payload: unknown;
  runId: string | null;
  createdAt: Date;
}): ProductEvent {
  return {
    id: event.id,
    spaceId: event.spaceId,
    threadId: event.threadId,
    botId: event.botId,
    seq: event.seq,
    type: event.type as ProductEvent["type"],
    runId: event.runId ?? undefined,
    createdAt: event.createdAt.toISOString(),
    payload: clientPayload(event.type, event.payload as Record<string, unknown>),
  };
}

/** Only the server compares a tool call's argument digest; no reader of the thread receives it. */
function clientPayload(type: string, payload: Record<string, unknown>) {
  if (type !== "agent.tool.called" || typeof payload !== "object" || payload === null)
    return payload;
  const { argumentDigest: _digest, ...rest } = payload;
  return rest;
}

class ChangeLatch {
  generation = 0;
  private wake: (() => void) | undefined;

  notify(): void {
    this.generation += 1;
    this.wake?.();
  }

  async waitForChange(expected: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.generation !== expected || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        if (this.wake === finish) this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.wake = finish;
      signal?.addEventListener("abort", finish, { once: true });
      if (this.generation !== expected || signal?.aborted) finish();
    });
  }
}
