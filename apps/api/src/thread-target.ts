import { type JobPublisher, runContinueJob, type SandboxProvider } from "@ardurbot/adapter-kit";
import {
  cancelComputerRunWork,
  deploymentHostLabel,
  routeIncoming,
  screenLeaseIdForRun,
  toComputerRef,
  traceNow,
  tracePoint,
} from "@ardurbot/adapters";
import type { ChiefReceipt, ThreadSendResult } from "@ardurbot/contracts";
import {
  type Actor,
  ContextSnapshotSchema,
  canonicalDispatchJson,
  GROUP_MEMBER_MIN,
  type GroupMember,
  type MessageBlock,
  MessageBlock as MessageBlockSchema,
  type MessageReaction,
  RoutingRuleSchema,
  RunTriggerSchema,
  RuntimeInfoSchema,
  RuntimePinSchema,
  RuntimePinSourceSchema,
  type ThreadSnapshot,
} from "@ardurbot/contracts";
import { RunPlacementSchema } from "@ardurbot/contracts/fleet";
import {
  ACTIVE_RUN_STATUSES,
  chiefIntent,
  ownRuns,
  parseChiefCorrection,
  progressMessageId,
  projectMessages,
  runFailureError,
  runToJoin,
} from "@ardurbot/core";
import { localTaskClassifier } from "@ardurbot/core/effort-router";
import {
  groupMentionBotIds,
  groupMessageRecipientIds,
} from "@ardurbot/core/group-message-recipients";
import { deriveMessageQuote } from "@ardurbot/core/message-quote";
import type { createRepos } from "@ardurbot/db";
import {
  answerWaitingRunWithTextInTransaction,
  appendEventInTransaction,
  applyChiefCorrectionInTransaction,
  createChiefReceipt,
  createThreadMessageInTransaction,
  DeviceRequestError,
  deviceDigest,
  expireComputerExecutionLeases,
  findChiefCorrectionPlan,
  goalExhaustionReason,
  IsolationError,
  lockOwnedGroup,
  mapGroupMembers,
  type Prisma,
  type PrismaClient,
  readChiefReceipt,
  recordStoppedGroupAskOutcomesInTransaction,
  resolveReadableThreadTarget,
  saveChiefSelection,
  type ThreadEvents,
  touchGroupUpdatedAt,
} from "@ardurbot/db";
import { getLogger } from "@ardurbot/logging";
import { ORPCError } from "@orpc/server";
import {
  buildSendPrompt,
  buildUserMessageBlocks,
  resolveGroupSendAttachments,
  resolveSendAttachments,
} from "./artifacts.js";
import { resolveComposerReferences } from "./composer-references.js";
import { resolveBusyBotName, toComputerStatus } from "./computer-status.js";
import type { DeviceRoomContext } from "./device-room-context.js";
import { storedRunFailure } from "./run-failure-kind.js";
import { withSerializableRetry } from "./serializable-retry.js";
import { recordThreadFeedback } from "./thread-feedback.js";
import { loadMessagePage } from "./thread-message-pages.js";

export type ThreadTarget =
  | {
      kind: "bot";
      botId: string;
      threadId: string;
      bot: Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>;
    }
  | {
      kind: "group";
      groupId: string;
      threadId: string;
      groupName: string;
      groupRouting?: ThreadSnapshot["groupRouting"];
      members: GroupMember[];
      memberBotIds: string[];
    };

const THREAD_MESSAGE_PAGE_SIZE = 100;
const RUNS_NEEDING_CONTINUE = new Set(["queued", "waiting_takeover"]);

const STEERABLE_RUN_STATUSES = new Set(["queued", "leased", "running", "waiting_takeover"]);

type MentionTargetInput =
  | string
  | { kind: "bot" | "group" | "routine" | "connector" | "mcp" | "folder"; id: string };

function splitMentionTargets(mentions: MentionTargetInput[] | undefined) {
  const botMentionIds = new Set<string>();
  const groupMentionIds = new Set<string>();
  const routineMentionIds = new Set<string>();
  const connectorMentionIds = new Set<string>();
  for (const mention of mentions ?? []) {
    if (typeof mention === "string") {
      botMentionIds.add(mention);
      continue;
    }
    if (mention.kind === "bot") botMentionIds.add(mention.id);
    if (mention.kind === "group") groupMentionIds.add(mention.id);
    if (mention.kind === "routine") routineMentionIds.add(mention.id);
    if (mention.kind === "connector") connectorMentionIds.add(mention.id);
  }
  return {
    botMentionIds: [...botMentionIds],
    groupMentionIds: [...groupMentionIds],
    routineMentionIds: [...routineMentionIds],
    connectorMentionIds: [...connectorMentionIds],
  };
}

async function resolveOwnedConnectorDisplayNames(
  tx: Prisma.TransactionClient,
  actor: Actor,
  connectionIds: string[],
) {
  if (!connectionIds.length) return [];
  const rows = await tx.connection.findMany({
    where: {
      id: { in: connectionIds },
      spaceId: actor.spaceId,
      userId: actor.userId,
      status: "connected",
    },
    select: { id: true, displayName: true },
  });
  if (rows.length !== connectionIds.length) throw new IsolationError();
  const byId = new Map(rows.map((row) => [row.id, row.displayName]));
  return connectionIds.map((id) => byId.get(id) ?? "connector");
}

function sendRunClientNonce(
  clientNonce: string | undefined,
  messageId: string,
  botId?: string,
): string | undefined {
  if (!clientNonce) return undefined;
  return botId ? `send:${messageId}:${botId}` : `send:${messageId}`;
}

async function enqueueRunsNeedingContinue(
  { prisma, jobs }: { prisma: PrismaClient; jobs: JobPublisher },
  messageId: string,
  runs: Array<{ id: string; status: string }>,
) {
  async function wake(runId: string, status: string) {
    const job = runContinueJob(runId);
    try {
      await jobs.enqueue(job);
    } catch (error) {
      if (status !== "waiting_takeover") {
        // The queued run is durable; the reconciler repairs a missed immediate wake
        // and honours a recorded provider retry time, which a retry here would not.
        getLogger().error("thread send enqueue", error);
        return;
      }
      void retrySteeringWake(error).catch((failure) =>
        getLogger().error("thread send enqueue", failure),
      );
    }

    async function retrySteeringWake(firstError: unknown) {
      const retry = { ...job, preserveRunAt: true };
      let lastError = firstError;
      for (const delayMs of [250, 1_000]) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs).unref();
        });
        try {
          // A takeover can wait without a control lease to expire. Only wake this
          // pending reply, since the run may have moved on to a new ask or hold.
          const pending = await prisma.steeringMessage.findFirst({
            where: { messageId, runId, claimedAt: null, run: { status, cancelRequestedAt: null } },
            select: { id: true },
          });
          if (!pending) break;
          await jobs.enqueue(retry);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError;
    }
  }

  await Promise.all(
    runs
      .filter((run) => RUNS_NEEDING_CONTINUE.has(run.status))
      .map((run) => wake(run.id, run.status)),
  );
}

async function findSendReceipt(prisma: PrismaClient, threadId: string, clientNonce: string) {
  return prisma.message.findUnique({
    where: { threadId_clientNonce: { threadId, clientNonce } },
    include: { sourceRuns: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
  });
}

async function replayExistingSend(
  deps: { prisma: PrismaClient; events: ThreadEvents; jobs: JobPublisher },
  threadId: string,
  clientNonce: string | undefined,
) {
  if (!clientNonce) return null;
  const message = await findSendReceipt(deps.prisma, threadId, clientNonce);
  if (!message) return null;
  const chiefReceipt = await readChiefReceipt(deps.prisma, threadId, message.id);
  if (chiefReceipt && ["greeting", "exclude-member", "change-task"].includes(chiefReceipt.key))
    return sendResult(message, [], chiefReceipt);
  const receiptEvent = await deps.prisma.event.findFirst({
    where: {
      threadId,
      type: "thread.message.created",
      payload: { path: ["messageId"], equals: message.id },
    },
    orderBy: { seq: "desc" },
    select: { payload: true },
  });
  const receiptRunIds = sendEventRunIds(receiptEvent?.payload);
  const receiptRuns = receiptRunIds.length
    ? await deps.prisma.run.findMany({ where: { id: { in: receiptRunIds } } })
    : [];
  const receiptRunById = new Map(receiptRuns.map((run) => [run.id, run]));
  const orderedReceiptRuns = receiptRunIds.flatMap((id) => {
    const run = receiptRunById.get(id);
    return run ? [run] : [];
  });
  const linkedRun =
    message.sourceRuns[0] ??
    (message.runId ? await deps.prisma.run.findUnique({ where: { id: message.runId } }) : null);
  if (!linkedRun && orderedReceiptRuns.length === 0) return null;
  const runs = orderedReceiptRuns.length
    ? orderedReceiptRuns
    : message.sourceRuns.length
      ? message.sourceRuns
      : [linkedRun!];
  if (chiefReceipt) void enqueueRunsNeedingContinue(deps, message.id, runs);
  else await enqueueRunsNeedingContinue(deps, message.id, runs);
  const latestEvent = await deps.prisma.event.findFirst({
    where: { threadId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  if (latestEvent) {
    const notify = deps.events.notify(threadId, latestEvent.seq).catch((error) => {
      // Subscribers catch up from the durable event cursor after a missed realtime wake.
      getLogger().error("thread send realtime notification", error);
    });
    if (!chiefReceipt) await notify;
  }
  return sendResult(message, runs, chiefReceipt);
}

function sendEventRunIds(payload: Prisma.JsonValue | undefined): string[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const runIds = (payload as { runIds?: unknown }).runIds;
  return Array.isArray(runIds) ? runIds.filter((id): id is string => typeof id === "string") : [];
}

function sendResult(
  message: { seq: number },
  runs: Array<{ id: string; taskId: string }>,
  receipt?: ChiefReceipt,
): ThreadSendResult {
  const first = runs[0];
  if (!first && receipt) return { kind: "receipt-only", seq: message.seq, receipt };
  if (!first) throw new IsolationError("Send did not create a run");
  return {
    kind: "work",
    taskId: first.taskId,
    runId: first.id,
    seq: message.seq,
    runIds: runs.map((run) => run.id),
    ...(receipt ? { receipt } : {}),
  };
}

export async function cancelSupersededQueuedRuns(
  tx: Prisma.TransactionClient,
  input: { threadId: string; botIds: string[]; keepRunIds: string[] },
) {
  const superseded = await tx.run.findMany({
    where: {
      threadId: input.threadId,
      botId: { in: input.botIds },
      status: "queued",
      OR: [{ trigger: "user", sourceMessage: { role: "user" } }, { trigger: "reaction" }],
      id: { notIn: input.keepRunIds },
    },
    select: { id: true, taskId: true },
  });
  if (superseded.length === 0) return;
  const now = new Date();
  await tx.run.updateMany({
    where: { id: { in: superseded.map((run) => run.id) } },
    data: { status: "cancelled", completedAt: now },
  });
  await tx.task.updateMany({
    where: { id: { in: superseded.map((run) => run.taskId) } },
    data: { status: "cancelled" },
  });
}

async function lockAndLoadGroupMembers(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Extract<ThreadTarget, { kind: "group" }>,
) {
  await lockOwnedGroup(tx, actor, target.groupId);
  const group = await tx.chatGroup.findFirst({
    where: {
      id: target.groupId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      archivedAt: null,
      thread: { id: target.threadId },
    },
    include: {
      members: {
        where: { bot: { archivedAt: null } },
        include: { bot: { select: { id: true, name: true, color: true } } },
        // Same order as the room snapshot, so the previewed default is the one that answers.
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    },
  });
  if (!group || group.members.length < GROUP_MEMBER_MIN) throw new IsolationError();
  return group.members.map((member) => ({
    botId: member.bot.id,
    name: member.bot.name,
    color: member.bot.color,
  }));
}

export async function resolveThreadTarget(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string; threadId?: string },
): Promise<ThreadTarget> {
  const target = await resolveReadableThreadTarget(prisma, actor, input);
  if (target.kind === "bot") return target;
  if (target.kind === "group") {
    const { group } = target;
    const members = mapGroupMembers(group.members);
    return {
      kind: "group",
      groupId: group.id,
      threadId: group.thread.id,
      groupName: group.name,
      groupRouting: {
        coordinatorBotId: members.some((member) => member.botId === group.coordinatorBotId)
          ? group.coordinatorBotId
          : null,
        defaultBotId:
          routeIncoming({
            text: "",
            bots: members.map((member) => ({
              botId: member.botId,
              name: member.name,
              threadId: group.thread!.id,
            })),
            groupCoordinatorId: group.coordinatorBotId,
            lastActiveThread: group.thread.runs?.[0]
              ? { botId: group.thread.runs[0].botId, threadId: group.thread.id }
              : null,
            spaceCoordinatorId: group.space?.coordinatorBotId,
          })?.botId ?? null,
      },
      members,
      memberBotIds: members.map((member) => member.botId),
    };
  }
  throw new IsolationError();
}

export async function threadHead(prisma: PrismaClient, target: ThreadTarget) {
  const latest = await prisma.event.findFirst({
    where: { threadId: target.threadId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  return { threadId: target.threadId, cursor: latest?.seq ?? -1 };
}

export async function threadSnapshot(
  deps: { prisma: PrismaClient },
  target: ThreadTarget,
): Promise<ThreadSnapshot> {
  // Lock the thread row so messages, the event cursor, active runs, and live
  // progress are read from one consistent commit. A torn Promise.all can
  // otherwise advance the client cursor past thread.message.created while the
  // ask message page still omits it — leaving waiting_input with no AskCard.
  if (target.kind === "bot") {
    const [busyBotName, hostLabel, core] = await Promise.all([
      resolveBusyBotName(deps.prisma, {
        computerId: target.bot.computer?.id,
        botId: target.botId,
        botName: target.bot.name,
      }),
      // Named like the Team board and Fleet settings, and only once there is a computer to name.
      target.bot.computer ? deploymentHostLabel(deps.prisma) : Promise.resolve(undefined),
      deps.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR SHARE`;
        const [messagePage, last, activeRuns, busyOrFailed, contextRun] = await Promise.all([
          loadMessagePage(tx, target.threadId, undefined, THREAD_MESSAGE_PAGE_SIZE),
          tx.event.findFirst({
            where: { threadId: target.threadId },
            orderBy: { seq: "desc" },
            select: { seq: true },
          }),
          // Several runs can be active: one from outside waits beside the owner's own work.
          tx.run.findMany({
            where: {
              botId: target.botId,
              threadId: target.threadId,
              status: { in: [...ACTIVE_RUN_STATUSES] },
              // Include waiting peer runs so their ask cards stay answerable.
              OR: [
                { trigger: { not: "bot_message" } },
                { status: { in: ["waiting_input", "waiting_takeover"] } },
              ],
            },
            include: { sourceMessage: { select: { blocks: true } } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          }),
          tx.run.findFirst({
            where: {
              botId: target.botId,
              threadId: target.threadId,
              // Hide peer bot_message busy/failed noise; waiting is handled above.
              trigger: { not: "bot_message" },
              status: { in: [...ACTIVE_RUN_STATUSES, "failed"] },
            },
            // The id tiebreak keeps ordering deterministic under equal
            // timestamps, matching the supersession probe below.
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          }),
          tx.run.findFirst({
            where: { threadId: target.threadId, comparisonId: null },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          }),
        ]);
        const run = headlineRun(activeRuns, busyOrFailed);
        // A failed run is only the thread's word while it is still the newest
        // terminal run; otherwise a stale failure would resurface in the
        // composer error strip on every load, forever. Instead of comparing
        // timestamps (equal createdAt values reverse under gt/gte), ask for
        // the newest terminal run under the same deterministic ordering and
        // check whether it is this failure.
        const newestTerminal =
          run?.status === "failed"
            ? await tx.run.findFirst({
                where: {
                  botId: target.botId,
                  threadId: target.threadId,
                  // Peer bot_message failures must not bury a user-visible failure.
                  trigger: { not: "bot_message" },
                  status: { in: ["failed", "completed", "cancelled"] },
                },
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                select: { id: true },
              })
            : null;
        const outdated = run?.status === "failed" && newestTerminal?.id !== run.id;
        const currentRun = outdated ? headlineRun(activeRuns, null as typeof busyOrFailed) : run;
        const liveEvents =
          activeRuns.length > 0
            ? await tx.event.findMany({
                where: {
                  threadId: target.threadId,
                  runId: { in: activeRuns.map((active) => active.id) },
                  type: { in: [...LIVE_EVENT_TYPES] },
                },
                orderBy: { seq: "asc" },
              })
            : [];
        return {
          contextRun,
          messagePage,
          last,
          run: currentRun,
          activeRuns,
          liveEvents,
          failure: await storedRunFailure(tx, currentRun),
        };
      }),
    ]);
    return {
      botId: target.botId,
      threadId: target.threadId,
      contextRun: core.contextRun ? mapRun(core.contextRun) : null,
      cursor: core.last?.seq ?? -1,
      messages: messagesWithLiveEvents(core.messagePage.messages, core.liveEvents, core.activeRuns),
      olderCursor: core.messagePage.olderCursor,
      run: core.run
        ? {
            ...mapRun(core.run),
            ...core.failure,
          }
        : null,
      // Only when `run` does not tell the whole story, so every waiting card can be answered.
      ...(core.activeRuns.some((active) => active.id !== core.run?.id)
        ? { activeRuns: core.activeRuns.map(mapRun) }
        : {}),
      computer: toComputerStatus(target.botId, target.bot.computer, busyBotName, hostLabel),
    };
  }

  const core = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR SHARE`;
    const [messagePage, last, activeRuns, recentTerminals] = await Promise.all([
      loadMessagePage(tx, target.threadId, undefined, THREAD_MESSAGE_PAGE_SIZE),
      tx.event.findFirst({
        where: { threadId: target.threadId },
        orderBy: { seq: "desc" },
        select: { seq: true },
      }),
      tx.run.findMany({
        where: {
          threadId: target.threadId,
          status: { in: [...ACTIVE_RUN_STATUSES] },
          // Include waiting peer runs so their ask cards stay answerable.
          OR: [
            { trigger: { not: "bot_message" } },
            { status: { in: ["waiting_input", "waiting_takeover"] } },
          ],
        },
        orderBy: { createdAt: "desc" },
      }),
      // Recently updated terminals (completion bumps updatedAt). pickLatestTerminalRun then
      // ranks by completedAt ?? createdAt so null timestamps cannot revive a stale failure.
      tx.run.findMany({
        where: {
          threadId: target.threadId,
          trigger: { not: "bot_message" },
          status: { in: ["failed", "completed", "cancelled"] },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: 50,
      }),
    ]);
    const liveEvents =
      activeRuns.length > 0
        ? await tx.event.findMany({
            where: {
              threadId: target.threadId,
              runId: { in: activeRuns.map((run) => run.id) },
              type: { in: [...LIVE_EVENT_TYPES] },
            },
            orderBy: { seq: "asc" },
          })
        : [];
    const terminalRun = pickLatestTerminalRun(recentTerminals);
    return {
      messagePage,
      last,
      activeRuns,
      failure: await storedRunFailure(tx, terminalRun),
      terminalRun,
      liveEvents,
    };
  });
  const primaryActiveRun = pickPrimaryActiveRun(core.activeRuns);
  return {
    groupId: target.groupId,
    groupName: target.groupName,
    groupRouting: target.groupRouting,
    members: target.members,
    threadId: target.threadId,
    cursor: core.last?.seq ?? -1,
    messages: messagesWithLiveEvents(core.messagePage.messages, core.liveEvents, core.activeRuns),
    olderCursor: core.messagePage.olderCursor,
    // Match the live reducer: a failed latest terminal stays in run even while siblings are
    // still active or start late. A newer completed/cancelled terminal clears it.
    run:
      core.terminalRun?.status === "failed"
        ? {
            ...mapRun(core.terminalRun),
            ...core.failure,
          }
        : primaryActiveRun
          ? mapRun(primaryActiveRun)
          : null,
    contextRun: primaryActiveRun
      ? mapRun(primaryActiveRun)
      : core.terminalRun
        ? mapRun(core.terminalRun)
        : null,
    activeRuns: core.activeRuns.map(mapRun),
  };
}

/**
 * The one run a chat with a single bot shows first. The owner's own waiting run wins, then a run
 * that holds the bot's computer until somebody hands it back, then what is in progress or failed.
 * A question from outside comes last: its card stays answerable through `activeRuns`.
 */
function headlineRun<
  A extends {
    id: string;
    status: string;
    trigger: string;
    outsideSource: unknown;
    sourceMessage?: { blocks: unknown } | null;
  },
  B extends { id: string; status: string },
>(activeRuns: readonly A[], latest: B | null): A | B | null {
  const waiting = activeRuns.filter(isWaitingRun);
  return (
    ownRuns(waiting)[0] ??
    waiting.find((run) => run.status === "waiting_takeover") ??
    (latest && !isWaitingRun(latest) ? latest : undefined) ??
    activeRuns.find((run) => !isWaitingRun(run)) ??
    waiting[0] ??
    latest
  );
}

function isWaitingRun(run: { status: string }): boolean {
  return run.status === "waiting_input" || run.status === "waiting_takeover";
}

/**
 * Prefer a waiting ask/takeover over a merely-busy run for the group's headline
 * `run` field, even when the busy run started more recently — createdAt-desc
 * ordering alone would let a fresh busy run for one bot bury an older waiting
 * card for another. `activeRuns` still carries every active run regardless of
 * which one is picked here, so nothing is hidden from the client, only the
 * single-run summary field.
 */
function pickPrimaryActiveRun<T extends { status: string }>(runs: readonly T[]): T | undefined {
  return runs.find(isWaitingRun) ?? runs[0];
}

/** Latest terminal by end time (completedAt, else createdAt), then createdAt, then id. */
function pickLatestTerminalRun<T extends { id: string; createdAt: Date; completedAt: Date | null }>(
  runs: T[],
): T | null {
  if (runs.length === 0) return null;
  return runs.reduce((best, run) => {
    const bestEnd = (best.completedAt ?? best.createdAt).getTime();
    const runEnd = (run.completedAt ?? run.createdAt).getTime();
    if (runEnd !== bestEnd) return runEnd > bestEnd ? run : best;
    if (run.createdAt.getTime() !== best.createdAt.getTime()) {
      return run.createdAt > best.createdAt ? run : best;
    }
    return run.id > best.id ? run : best;
  });
}

/** What the live message of an active run is made of, and the pause that ends it. */
const LIVE_EVENT_TYPES = [
  "thread.progress",
  "thread.subagent",
  "agent.tool.called",
  "agent.tool.completed",
  "run.waiting_input",
];

/** Drop reply text the run already saved. Tool activity on that draft stays. */
function withoutSavedReplyText<T extends { blocks: MessageBlock[] }>(message: T): T | null {
  const blocks = message.blocks.filter(
    (block) => block.kind !== "text" && !(block.kind === "progress" && block.activity !== true),
  );
  if (blocks.length === 0) return null;
  return { ...message, blocks };
}

/**
 * Saved messages with the active runs' live messages after them. A draft whose reply text
 * is on screen sits at the place its run holds instead, above anything sent after that text
 * appeared, which is where its saved reply lands. Once that place is released, the saved
 * narration is the reply: the live draft keeps only tool activity.
 */
function messagesWithLiveEvents(
  persisted: ThreadSnapshot["messages"],
  liveEvents: Parameters<typeof projectMessages>[0],
  runs: ReadonlyArray<{ id: string; replySeq: number | null }>,
) {
  const replySeqByRun = new Map(runs.map((run) => [run.id, run.replySeq]));
  const live = projectMessages(liveEvents)
    .flatMap((message) => {
      const replySeq = message.runId ? replySeqByRun.get(message.runId) : undefined;
      // Only a run whose place was released (replySeq null) has saved its narration.
      // A missing run, or a place still held (including seq 0), keeps the live text.
      if (replySeq !== null || message.id !== progressMessageId({ runId: message.runId })) {
        return [message];
      }
      const stripped = withoutSavedReplyText(message);
      return stripped ? [stripped] : [];
    })
    .filter((message) => {
      if (message.blocks.some((block) => block.kind === "progress" || block.kind === "steps")) {
        return true;
      }
      if (!message.id.startsWith("subagent:")) return false;
      return !persisted.some((row) =>
        row.blocks.some(
          (block) => block.kind === "subagent" && message.id === `subagent:${block.agentId}`,
        ),
      );
    });
  const heldDrafts = runs
    .flatMap((run) => {
      const draft = live.find((message) => message.id === progressMessageId({ runId: run.id }));
      return draft && run.replySeq != null ? [{ seq: run.replySeq, draft }] : [];
    })
    .sort((left, right) => left.seq - right.seq);
  const placed = new Set<(typeof live)[number]>();
  const messages: Array<(typeof persisted)[number] | (typeof live)[number]> = [];
  for (const row of persisted) {
    for (const { seq, draft } of heldDrafts) {
      if (seq < row.seq && !placed.has(draft)) {
        messages.push(draft);
        placed.add(draft);
      }
    }
    messages.push(row);
  }
  return [...messages, ...live.filter((message) => !placed.has(message))];
}

function mapRun(run: {
  id: string;
  botId: string;
  threadId: string;
  taskId: string;
  status: string;
  trigger: string;
  routineId: string | null;
  modelProvider: string | null;
  modelId: string | null;
  runtimePin?: unknown;
  runtimePinSource?: unknown;
  placement?: unknown;
  runtimeInfo?: unknown;
  contextSnapshot?: unknown;
  routingRule?: unknown;
  error: string | null;
  providerRetryAt: Date | null;
  turnCheckpoint?: string | null;
  leaseOwner?: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: run.id,
    botId: run.botId,
    threadId: run.threadId,
    taskId: run.taskId,
    // Peer parking is an internal queue distinction; the public run contract
    // presents both waiting states as queued until the request is released.
    status: (run.status === "peer_paused" || run.status === "peer_ready"
      ? "queued"
      : run.status) as never,
    trigger: RunTriggerSchema.parse(run.trigger),
    routineId: run.routineId ?? null,
    contextSnapshot: ContextSnapshotSchema.safeParse(run.contextSnapshot).data ?? null,
    routingRule: RoutingRuleSchema.safeParse(run.routingRule).data ?? null,
    runtimeInfo: RuntimeInfoSchema.safeParse(run.runtimeInfo).data ?? null,
    runtimePin: RuntimePinSchema.safeParse(run.runtimePin).data ?? null,
    ...(RuntimePinSourceSchema.safeParse(run.runtimePinSource).success
      ? { runtimePinSource: RuntimePinSourceSchema.parse(run.runtimePinSource) }
      : {}),
    ...(RunPlacementSchema.safeParse(run.placement).success
      ? { placement: RunPlacementSchema.parse(run.placement) }
      : {}),
    modelProvider: run.modelProvider,
    modelId: run.modelId,
    // Same display clamp as live run.failed events so a huge stored error cannot bypass it.
    error:
      run.status === "failed"
        ? runFailureError({ type: "run.failed", payload: { error: run.error } })
        : run.error,
    providerRetryAt: run.providerRetryAt?.toISOString() ?? null,
    restarting: run.status === "running" && Boolean(run.turnCheckpoint) && run.leaseOwner === null,
    startedAt: run.startedAt?.toISOString() ?? null,
    completedAt: run.completedAt?.toISOString() ?? null,
    createdAt: run.createdAt.toISOString(),
  };
}

export async function sendThreadMessage(
  deps: {
    prisma: PrismaClient;
    events: ThreadEvents;
    jobs: JobPublisher;
  },
  actor: Actor,
  target: ThreadTarget,
  input: {
    board?: { workspaceId: string; itemId: string; closeWhenDone: boolean };
    text?: string;
    artifactIds?: string[];
    mentions?: MentionTargetInput[];
    replyToMessageId?: string;
    replyQuote?: string;
    clientNonce?: string;
  },
  deviceContext?: DeviceRoomContext,
) {
  const traceStarted = traceNow();
  const deviceRequestFingerprint = deviceContext
    ? deviceDigest(canonicalDispatchJson({ text: input.text }))
    : undefined;
  const verifyDeviceReplay = async () => {
    if (!deviceContext) return;
    if (
      target.kind !== "group" ||
      !input.clientNonce ||
      !input.text ||
      input.board ||
      input.artifactIds?.length ||
      input.mentions?.length ||
      input.replyToMessageId
    )
      throw new DeviceRequestError("This action is unavailable from this device.");
    await deps.prisma.$transaction(async (tx) => {
      const live = await deviceContext.verify(tx, actor);
      await lockAndLoadGroupMembers(tx, actor, target);
      await deviceContext.replay(tx, live, target.threadId, input.clientNonce!, input.text!);
    });
  };
  await verifyDeviceReplay();
  const existing = await replayExistingSend(deps, target.threadId, input.clientNonce);
  if (existing) {
    if (existing.kind !== "receipt-only") tracePoint(existing.runId, "admission.replayed");
    return existing;
  }
  const requestedReplyQuote = input.replyQuote?.trim() || undefined;
  if (requestedReplyQuote && !input.replyToMessageId) {
    throw new ORPCError("BAD_REQUEST", { message: "replyQuote requires replyToMessageId." });
  }

  const commit = () =>
    deps.prisma.$transaction(async (tx) => {
      const deviceGrant = deviceContext ? await deviceContext.verify(tx, actor) : undefined;
      const contextReferences = (input.mentions ?? []).flatMap((mention) =>
        typeof mention !== "string" && (mention.kind === "mcp" || mention.kind === "folder")
          ? [{ kind: mention.kind, id: mention.id }]
          : [],
      );
      const composerContext = contextReferences.length
        ? await resolveComposerReferences(
            tx,
            actor,
            contextReferences,
            target.kind === "bot" ? target.bot.computer : undefined,
          )
        : { note: "", blocks: [] };
      const promptText = [input.text, composerContext.note].filter(Boolean).join("\n\n");
      let replyQuote: string | undefined;
      if (input.replyToMessageId) {
        const reply = await tx.message.findFirst({
          where: { id: input.replyToMessageId, threadId: target.threadId },
          select: { id: true, blocks: true, role: true },
        });
        if (!reply) throw new IsolationError();
        // Persist only text derived from the authoritative parent. A mismatch
        // still sends a plain reply so quote verification cannot lose a message.
        if (requestedReplyQuote) {
          const parsedBlocks = MessageBlockSchema.array().safeParse(reply.blocks);
          if (parsedBlocks.success) {
            replyQuote = deriveMessageQuote(
              parsedBlocks.data,
              requestedReplyQuote,
              reply.role === "user" ? "plain-text" : "markdown",
            );
          }
        }
      }

      if (target.kind === "bot") {
        const mentionTargets = splitMentionTargets(input.mentions);
        const { blocks: attachmentBlocks, artifacts } = await resolveSendAttachments(
          { prisma: tx },
          actor,
          target.botId,
          input.artifactIds,
        );
        const connectorNames = await resolveOwnedConnectorDisplayNames(
          tx,
          actor,
          mentionTargets.connectorMentionIds,
        );
        const blocks: MessageBlock[] = [
          ...buildUserMessageBlocks(input.text, attachmentBlocks),
          ...composerContext.blocks,
        ];
        const message = await createThreadMessageInTransaction(tx, {
          threadId: target.threadId,
          role: "user",
          origin: "human-typed",
          actorId: actor.userId,
          blocks,
          replyToMessageId: input.replyToMessageId,
          replyQuote,
          clientNonce: input.clientNonce,
        });
        const activeRuns = await tx.run.findMany({
          where: {
            threadId: target.threadId,
            botId: target.botId,
            status: { in: [...ACTIVE_RUN_STATUSES] },
          },
          select: {
            id: true,
            taskId: true,
            status: true,
            trigger: true,
            outsideSource: true,
            sourceMessage: { select: { blocks: true } },
          },
          orderBy: { createdAt: "asc" },
        });
        // An unanswered card of a run from outside is not work in progress.
        if (
          input.board &&
          (ownRuns(activeRuns).length || activeRuns.some((run) => run.status !== "waiting_input"))
        )
          throw new ORPCError("CONFLICT", {
            message: "This bot is already working. Try again when it finishes.",
          });
        // A typed answer is for the owner's own work, not for the card of a run from outside.
        const steerableRuns = ownRuns(activeRuns);
        const waitingRuns = steerableRuns.filter((run) => run.status === "waiting_input");
        if (waitingRuns.length) {
          const answerText = input.text?.trim();
          if (!answerText) {
            throw new ORPCError("CONFLICT", {
              message: "Answer the bot's question first, then send your message.",
            });
          }
          for (const run of waitingRuns) {
            const answered = await answerWaitingRunWithTextInTransaction(tx, {
              spaceId: actor.spaceId,
              threadId: target.threadId,
              runId: run.id,
              answeredByUserId: actor.userId,
              answer: answerText,
            });
            if (!answered) {
              throw new ORPCError("CONFLICT", {
                message: "Answer the bot's question first, then send your message.",
              });
            }
          }
          const answered = waitingRuns.map((run) => ({ ...run, status: "queued" }));
          const primary = answered[0];
          if (!primary) throw new IsolationError();
          await tx.message.update({ where: { id: message.id }, data: { runId: primary.id } });
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            runId: primary.id,
            payload: {
              messageId: message.id,
              role: "user",
              origin: "human-typed",
              actorId: actor.userId,
              blocks,
              runIds: answered.map((run) => run.id),
              replyToMessageId: input.replyToMessageId,
              replyQuote,
            },
          });
          return { message, runs: answered, eventSeq: event.seq };
        }
        if (steerableRuns.some((run) => !STEERABLE_RUN_STATUSES.has(run.status))) {
          throw new ORPCError("CONFLICT", {
            message: "Answer the bot's question first, then send your message.",
          });
        }
        const active = runToJoin(steerableRuns);
        if (active) {
          await tx.steeringMessage.create({
            data: {
              messageId: message.id,
              botId: target.botId,
              userId: actor.userId,
              runId: active.id,
            },
          });
          await tx.message.update({ where: { id: message.id }, data: { runId: active.id } });
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            runId: active.id,
            payload: {
              messageId: message.id,
              role: "user",
              origin: "human-typed",
              actorId: actor.userId,
              blocks,
              replyToMessageId: input.replyToMessageId,
              replyQuote,
            },
          });
          return { message, runs: [active], eventSeq: event.seq };
        }
        const task = await tx.task.create({
          data: {
            spaceId: actor.spaceId,
            botId: target.botId,
            threadId: target.threadId,
            userId: actor.userId,
            prompt: buildSendPrompt(promptText, artifacts, connectorNames),
            status: "queued",
          },
        });
        const run = await tx.run.create({
          data: {
            spaceId: actor.spaceId,
            botId: target.botId,
            threadId: target.threadId,
            taskId: task.id,
            userId: actor.userId,
            status: "queued",
            trigger: "user",
            ...(input.board
              ? {
                  boardWorkspaceId: input.board.workspaceId,
                  boardItemId: input.board.itemId,
                  boardCloseWhenDone: input.board.closeWhenDone,
                }
              : {}),
            clientNonce: sendRunClientNonce(input.clientNonce, message.id),
            sourceMessageId: message.id,
          },
        });
        await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
        await cancelSupersededQueuedRuns(tx, {
          threadId: target.threadId,
          botIds: [target.botId],
          keepRunIds: [run.id],
        });
        const event = await appendEventInTransaction(tx, {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          botId: target.botId,
          type: "thread.message.created",
          runId: run.id,
          payload: {
            messageId: message.id,
            role: "user",
            origin: "human-typed",
            actorId: actor.userId,
            blocks,
            runIds: [run.id],
            replyToMessageId: input.replyToMessageId,
            replyQuote,
          },
        });
        return { message, runs: [run], eventSeq: event.seq };
      }

      const members = await lockAndLoadGroupMembers(tx, actor, target);
      const intent = chiefIntent({
        text: input.text ?? "",
        taskType: localTaskClassifier.classify({
          text: input.text ?? "",
          hasAttachments: Boolean(input.artifactIds?.length),
        }).taskType,
        hasAttachments: Boolean(input.artifactIds?.length),
        hasContextReferences: Boolean(input.mentions?.length || input.board),
        reply: Boolean(input.replyToMessageId),
      });
      const memberBotIds = members.map((member) => member.botId);
      const mentionTargets = splitMentionTargets(input.mentions);
      const [groupRouting, spaceRouting, replyTarget, lastRun, candidateGoal] = await Promise.all([
        tx.chatGroup.findUnique({
          where: { id: target.groupId },
          select: { coordinatorBotId: true },
        }),
        tx.space.findUnique({ where: { id: actor.spaceId }, select: { coordinatorBotId: true } }),
        input.replyToMessageId
          ? tx.message.findFirst({
              where: { id: input.replyToMessageId, threadId: target.threadId },
              select: { botId: true },
            })
          : Promise.resolve(null),
        tx.run.findFirst({
          where: { threadId: target.threadId, spaceId: actor.spaceId, userId: actor.userId },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        }),
        tx.teamGoal?.findFirst({
          where: {
            groupId: target.groupId,
            spaceId: actor.spaceId,
            userId: actor.userId,
            status: "running",
          },
          select: {
            id: true,
            rootTaskId: true,
            coordinatorBotId: true,
            untilAt: true,
            tokenLimit: true,
          },
        }),
      ]);
      const root = candidateGoal
        ? await tx.delegationRoot.findUnique({
            where: { rootTaskId: candidateGoal.rootTaskId },
            select: {
              usedTokens: true,
              tokenLimit: true,
              deadlineAt: true,
              cancelRequestedAt: true,
            },
          })
        : null;
      const activeGoal =
        candidateGoal && root && !goalExhaustionReason(candidateGoal, root, new Date())
          ? candidateGoal
          : null;
      const correction = parseChiefCorrection({
        text: input.text ?? "",
        members: members.map((member) => ({ id: member.botId, name: member.name })),
      });
      const correctionPlan =
        correction && !input.board && !input.artifactIds?.length
          ? await findChiefCorrectionPlan(tx, {
              ...actor,
              threadId: target.threadId,
              replyToMessageId: input.replyToMessageId,
            })
          : undefined;
      const mentionBotIds = groupMentionBotIds({
        text: input.text ?? "",
        members: members.map((member) => ({ id: member.botId, name: member.name })),
        explicitMentions: mentionTargets.botMentionIds,
      });
      const explicit = members.filter((member) => mentionBotIds.includes(member.botId));
      const routed = routeIncoming({
        text: input.text ?? "",
        bots: members.map((member) => ({
          botId: member.botId,
          name: member.name,
          threadId: target.threadId,
        })),
        mentionBotIds: explicit.map((member) => member.botId),
        replyTo: replyTarget?.botId
          ? { botId: replyTarget.botId, threadId: target.threadId }
          : null,
        groupCoordinatorId: groupRouting?.coordinatorBotId,
        lastActiveThread: lastRun ? { botId: lastRun.botId, threadId: target.threadId } : null,
        spaceCoordinatorId: spaceRouting?.coordinatorBotId,
      });
      if (!routed) throw new IsolationError("Group send did not resolve a target");
      const targetBotIds = groupMessageRecipientIds({
        text: input.text ?? "",
        members: members.map((member) => ({ id: member.botId, name: member.name })),
        explicitMentions: mentionTargets.botMentionIds,
        replyBotId: replyTarget?.botId,
        coordinatorBotId: groupRouting?.coordinatorBotId,
        defaultBotId: routed.botId,
      });
      if (deviceContext && deviceGrant) {
        if (correction && correctionPlan)
          throw new DeviceRequestError("This action is unavailable from this device.");
        for (const botId of targetBotIds) await deviceContext.authority(tx, deviceGrant, botId);
      }
      const { blocks: attachmentBlocks, artifacts } = await resolveGroupSendAttachments(
        { prisma: tx },
        actor,
        target.groupId,
        memberBotIds,
        input.artifactIds,
      );
      const connectorNames = await resolveOwnedConnectorDisplayNames(
        tx,
        actor,
        mentionTargets.connectorMentionIds,
      );
      const blocks: MessageBlock[] = [
        ...buildUserMessageBlocks(input.text, attachmentBlocks),
        ...composerContext.blocks,
      ];
      const message = await createThreadMessageInTransaction(tx, {
        threadId: target.threadId,
        role: "user",
        origin: "human-typed",
        actorId: actor.userId,
        blocks,
        replyToMessageId: input.replyToMessageId,
        replyQuote,
        clientNonce: input.clientNonce,
      });
      const chiefBotId = groupRouting?.coordinatorBotId;
      if (correction && correctionPlan && chiefBotId === correctionPlan.chiefBotId) {
        const applied = await applyChiefCorrectionInTransaction(tx, {
          ...actor,
          plan: correctionPlan,
          correction,
          ownerMessageId: message.id,
        });
        await appendEventInTransaction(tx, {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          botId: chiefBotId,
          type: "thread.message.created",
          payload: {
            messageId: message.id,
            role: "user",
            origin: "human-typed",
            actorId: actor.userId,
            blocks,
            runIds: [],
            ...(deviceRequestFingerprint ? { deviceRequestFingerprint } : {}),
          },
        });
        const { receipt, eventSeq } = await createChiefReceipt(tx, {
          ...actor,
          threadId: target.threadId,
          chiefBotId,
          requestMessageId: message.id,
          key: correction.kind === "exclude" ? "exclude-member" : "change-task",
          ...(correction.kind === "exclude" ? { memberName: correction.memberName } : {}),
        });
        await touchGroupUpdatedAt(tx, target.groupId);
        return {
          message,
          runs: [],
          eventSeq,
          receipt,
          correctionRunIds: applied.runIds,
          correctionPlanId: correctionPlan.id,
        };
      }
      const chiefSend = Boolean(
        chiefBotId &&
          memberBotIds.includes(chiefBotId) &&
          (intent.receiptOnly || (targetBotIds.length === 1 && targetBotIds[0] === chiefBotId)),
      );
      if (chiefSend && chiefBotId && intent.receiptOnly) {
        await appendEventInTransaction(tx, {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          botId: chiefBotId,
          type: "thread.message.created",
          payload: {
            messageId: message.id,
            role: "user",
            origin: "human-typed",
            actorId: actor.userId,
            blocks,
            runIds: [],
            ...(deviceRequestFingerprint ? { deviceRequestFingerprint } : {}),
          },
        });
        const { receipt, eventSeq } = await createChiefReceipt(tx, {
          ...actor,
          threadId: target.threadId,
          chiefBotId,
          requestMessageId: message.id,
          key: intent.key,
        });
        await touchGroupUpdatedAt(tx, target.groupId);
        return { message, runs: [], eventSeq, receipt };
      }
      const activeRuns = await tx.run.findMany({
        where: {
          threadId: target.threadId,
          botId: { in: targetBotIds },
          status: { in: [...ACTIVE_RUN_STATUSES] },
        },
        select: {
          id: true,
          taskId: true,
          botId: true,
          status: true,
          trigger: true,
          outsideSource: true,
          sourceMessage: { select: { blocks: true } },
          goalId: true,
          delegationRootTaskId: true,
        },
        orderBy: { createdAt: "asc" },
      });
      const goalIds = activeRuns.flatMap((run) => (run.goalId ? [run.goalId] : []));
      const rootTaskIds = activeRuns.flatMap((run) =>
        run.delegationRootTaskId ? [run.delegationRootTaskId] : [],
      );
      const runGoals =
        goalIds.length || rootTaskIds.length
          ? await tx.teamGoal.findMany({
              where: { OR: [{ id: { in: goalIds } }, { rootTaskId: { in: rootTaskIds } }] },
              select: { id: true, rootTaskId: true, status: true, untilAt: true, tokenLimit: true },
            })
          : [];
      const runRoots = runGoals.length
        ? await tx.delegationRoot.findMany({
            where: { rootTaskId: { in: runGoals.map((goal) => goal.rootTaskId) } },
            select: {
              rootTaskId: true,
              usedTokens: true,
              tokenLimit: true,
              deadlineAt: true,
              cancelRequestedAt: true,
            },
          })
        : [];
      const goalsById = new Map(runGoals.map((goal) => [goal.id, goal]));
      const goalsByRoot = new Map(runGoals.map((goal) => [goal.rootTaskId, goal]));
      const rootsById = new Map(runRoots.map((root) => [root.rootTaskId, root]));
      const routableRuns = activeRuns.filter((run) => {
        const goal =
          (run.goalId ? goalsById.get(run.goalId) : undefined) ??
          (run.delegationRootTaskId ? goalsByRoot.get(run.delegationRootTaskId) : undefined);
        if (!goal) return !run.goalId;
        return (
          goal.status === "running" &&
          !goalExhaustionReason(goal, rootsById.get(goal.rootTaskId) ?? null, new Date())
        );
      });
      const activeByBotId = new Map<string, (typeof activeRuns)[number]>();
      const answeredByBotId = new Map<string, Array<(typeof activeRuns)[number]>>();
      for (const run of ownRuns(routableRuns)) {
        if (run.status === "waiting_input") {
          const answerText = input.text?.trim();
          if (!answerText) {
            throw new ORPCError("CONFLICT", {
              message: "Answer the bot's question first, then send your message.",
            });
          }
          const answered = await answerWaitingRunWithTextInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            runId: run.id,
            answeredByUserId: actor.userId,
            answer: answerText,
          });
          if (!answered) {
            throw new ORPCError("CONFLICT", {
              message: "Answer the bot's question first, then send your message.",
            });
          }
          const queuedRun = { ...run, status: "queued" };
          const queuedForBot = answeredByBotId.get(run.botId);
          if (queuedForBot) queuedForBot.push(queuedRun);
          else answeredByBotId.set(run.botId, [queuedRun]);
          continue;
        }
        if (!STEERABLE_RUN_STATUSES.has(run.status)) {
          throw new ORPCError("CONFLICT", {
            message: "Answer the bot's question first, then send your message.",
          });
        }
        const chosen = activeByBotId.get(run.botId);
        activeByBotId.set(run.botId, chosen ? (runToJoin([chosen, run]) ?? run) : run);
      }
      const runs: Array<{ id: string; taskId: string; botId: string; status: string }> = [];
      for (const botId of targetBotIds) {
        const answered = answeredByBotId.get(botId);
        if (answered) {
          runs.push(...answered);
          continue;
        }
        const active = activeByBotId.get(botId);
        if (active) {
          await tx.steeringMessage.create({
            data: { messageId: message.id, botId, userId: actor.userId, runId: active.id },
          });
          runs.push(active);
          continue;
        }
        const task = await tx.task.create({
          data: {
            spaceId: actor.spaceId,
            botId,
            threadId: target.threadId,
            userId: actor.userId,
            prompt: buildSendPrompt(promptText, artifacts, connectorNames),
            status: "queued",
          },
        });
        const run = await tx.run.create({
          data: {
            spaceId: actor.spaceId,
            botId,
            threadId: target.threadId,
            taskId: task.id,
            userId: actor.userId,
            status: "queued",
            trigger: "user",
            routingRule: routed.rule,
            clientNonce: sendRunClientNonce(input.clientNonce, message.id, botId),
            sourceMessageId: message.id,
            ...(activeGoal &&
            activeGoal.coordinatorBotId === botId &&
            activeGoal.coordinatorBotId === groupRouting?.coordinatorBotId
              ? { goalId: activeGoal.id, delegationRootTaskId: activeGoal.rootTaskId }
              : {}),
          },
        });
        runs.push(run);
      }
      const firstRun = runs[0];
      if (deviceContext && deviceGrant) {
        for (const run of runs) {
          await deviceContext.bindRun(
            tx,
            deviceGrant,
            run,
            input.clientNonce!,
            input.text!,
            target.threadId,
            activeByBotId.has(run.botId) || answeredByBotId.has(run.botId),
          );
        }
      }
      const eventBotId = firstRun?.botId ?? targetBotIds[0];
      if (!eventBotId) throw new IsolationError("Group send did not resolve a target");
      if (firstRun) {
        await tx.message.update({ where: { id: message.id }, data: { runId: firstRun.id } });
        const createdRuns = runs.filter(
          (run) => !activeByBotId.has(run.botId) && !answeredByBotId.has(run.botId),
        );
        if (createdRuns.length && !deviceContext) {
          await cancelSupersededQueuedRuns(tx, {
            threadId: target.threadId,
            botIds: createdRuns.map((run) => run.botId),
            keepRunIds: createdRuns.map((run) => run.id),
          });
        }
      }
      await touchGroupUpdatedAt(tx, target.groupId);
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId: eventBotId,
        type: "thread.message.created",
        runId: firstRun?.id ?? activeRuns[0]?.id,
        payload: {
          messageId: message.id,
          role: "user",
          origin: "human-typed",
          actorId: actor.userId,
          blocks,
          runIds: runs.map((run) => run.id),
          ...(deviceRequestFingerprint ? { deviceRequestFingerprint } : {}),
          replyToMessageId: input.replyToMessageId,
          replyQuote,
        },
      });
      if (chiefSend && chiefBotId && firstRun) {
        const selection = await saveChiefSelection(tx, {
          spaceId: actor.spaceId,
          userId: actor.userId,
          groupId: target.groupId,
          threadId: target.threadId,
          chiefBotId,
          sourceMessageId: message.id,
          sourceRunId: firstRun.id,
          taskId: firstRun.taskId,
          operation: intent.operation,
        });
        const { receipt, eventSeq } = await createChiefReceipt(tx, {
          ...actor,
          threadId: target.threadId,
          chiefBotId,
          requestMessageId: message.id,
          key: intent.key,
          selection,
        });
        return { message, runs, eventSeq, receipt };
      }
      return { message, runs, eventSeq: event.seq };
    });

  const committed = await withSerializableRetry(commit).catch(async (error) => {
    await verifyDeviceReplay();
    const winner = await replayExistingSend(deps, target.threadId, input.clientNonce);
    if (winner) return { replay: winner } as const;
    throw error;
  });
  if ("replay" in committed) {
    if (committed.replay.kind !== "receipt-only")
      tracePoint(committed.replay.runId, "admission.replayed");
    return committed.replay;
  }
  for (const run of committed.runs) {
    if (!("sourceMessageId" in run) || run.sourceMessageId !== committed.message.id) continue;
    if (traceStarted !== undefined)
      tracePoint(run.id, "admission.started", undefined, traceStarted);
    tracePoint(run.id, "admission.committed");
  }
  const publication = deps.events.notify(target.threadId, committed.eventSeq).catch((error) => {
    // Subscribers catch up from the durable event cursor after a missed realtime wake.
    getLogger().error("thread send realtime notification", error);
  });
  const receipt = "receipt" in committed ? committed.receipt : undefined;
  if ("correctionRunIds" in committed && committed.correctionRunIds && committed.correctionPlanId) {
    tracePoint(committed.correctionPlanId, "correction.committed");
    for (const runId of committed.correctionRunIds) {
      tracePoint(runId, "correction.stop-requested");
      void deps.jobs
        .enqueue(runContinueJob(runId))
        .catch((error) => getLogger().error("chief selective stop enqueue", error));
    }
  }
  // A slow wake must not hold the accepted chief receipt behind runtime scheduling.
  if (receipt) {
    void publication;
    void enqueueRunsNeedingContinue(deps, committed.message.id, committed.runs);
  } else {
    await publication;
    await enqueueRunsNeedingContinue(deps, committed.message.id, committed.runs);
  }
  return sendResult(committed.message, committed.runs, receipt);
}

/**
 * Append an emoji reply to the conversation so the next AI turn sees its target.
 * Clients render it beneath that message; the reaction itself does not start an AI turn.
 */
export async function reactToThreadMessage(
  deps: { prisma: PrismaClient },
  actor: Actor,
  target: ThreadTarget,
  input: {
    messageId: string;
    reaction: MessageReaction;
    reason?: string;
    retract?: boolean;
    clientNonce: string;
  },
) {
  return deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
    const parent = await tx.message.findFirst({
      where: { id: input.messageId, threadId: target.threadId },
      select: { id: true, role: true },
    });
    if (!parent) throw new IsolationError();
    if (parent.role === "bot" && (input.reaction === "👍" || input.reaction === "👎")) {
      return recordThreadFeedback(tx, actor, target.threadId, input);
    }
    const existing = await tx.message.findUnique({
      where: {
        threadId_clientNonce: { threadId: target.threadId, clientNonce: input.clientNonce },
      },
      select: { id: true },
    });
    if (existing) return { eventSeq: null };
    const botId = target.kind === "bot" ? target.botId : target.memberBotIds[0];
    if (!botId) throw new IsolationError();
    const blocks: MessageBlock[] = [{ kind: "text", text: input.reaction }];
    const message = await createThreadMessageInTransaction(tx, {
      threadId: target.threadId,
      role: "user",
      origin: "human-typed",
      actorId: actor.userId,
      blocks,
      replyToMessageId: parent.id,
      clientNonce: input.clientNonce,
    });
    if (target.kind === "group") await touchGroupUpdatedAt(tx, target.groupId);
    const event = await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: target.threadId,
      botId,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "user", blocks, replyToMessageId: parent.id },
    });
    return { eventSeq: event.seq };
  });
}

export async function stopThreadRuns(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
  },
  actor: Actor,
  target: ThreadTarget,
) {
  // A run writing its last events can hold its run row while waiting for this thread row, so
  // Postgres may abort this side as a deadlock. Nothing commits then, so a retry is safe.
  const { runIds, computers, leases } = await withSerializableRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
      const cancelled = await tx.run.updateManyAndReturn({
        where: {
          threadId: target.threadId,
          status: { in: [...ACTIVE_RUN_STATUSES] },
        },
        data: { status: "cancelled", completedAt: new Date() },
        select: { id: true, botId: true, delegationId: true },
      });
      for (const run of cancelled) {
        await appendEventInTransaction(
          tx,
          {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: run.botId,
            type: "run.cancelled",
            payload: { runId: run.id, source: "human", reason: "stop", actorId: actor.userId },
          },
          { cancelledRunId: run.id },
        );
      }
      // A stopped ask member never finalizes, so mark its round stopped here or
      // the coordination line would pulse pending forever.
      await recordStoppedGroupAskOutcomesInTransaction(
        tx,
        cancelled.map((run) => ({
          delegationId: run.delegationId,
          threadId: target.threadId,
          spaceId: actor.spaceId,
        })),
      );
      const ids = cancelled.map((run) => run.id);
      await tx.steeringMessage.deleteMany({
        where: {
          botId: { in: target.kind === "bot" ? [target.botId] : target.memberBotIds },
          message: { threadId: target.threadId },
        },
      });
      // Snapshot teardown coordinates before commit. Once cancellation becomes
      // visible, a worker can release its lease / execution columns immediately; a
      // later lookup would then miss the sandbox work this request must stop.
      // Team ownership lives on ComputerExecutionLease; Computer.executionRunId is
      // only a legacy secondary path and is not written by current acquisition.
      const leases = ids.length
        ? await tx.computerExecutionLease.findMany({
            where: { runId: { in: ids } },
            select: { computerId: true, botId: true, runId: true, fence: true },
          })
        : [];
      const leaseComputerIds = [...new Set(leases.map((lease) => lease.computerId))];
      const computers = ids.length
        ? await tx.computer.findMany({
            where:
              leaseComputerIds.length > 0
                ? {
                    OR: [{ id: { in: leaseComputerIds } }, { executionRunId: { in: ids } }],
                  }
                : { executionRunId: { in: ids } },
            select: {
              id: true,
              homeKey: true,
              kind: true,
              providerRef: true,
              connectionId: true,
              imageProfile: true,
              networkEgress: true,
              executionBotId: true,
              executionRunId: true,
            },
          })
        : [];
      return { runIds: ids, computers, leases };
    }),
  );
  // Keep the DB lease until after teardown so a replacement run cannot claim the
  // screen while we still need the cancelled run's screenLeaseId to release it.
  const computerById = new Map(computers.map((computer) => [computer.id, computer]));
  const teardownTargets: Array<{
    computer: (typeof computers)[number];
    botId: string;
    runId: string;
    lease: (typeof leases)[number] | null;
  }> = [];
  const seenTargets = new Set<string>();
  for (const lease of leases) {
    const computer = computerById.get(lease.computerId);
    if (!computer) continue;
    const key = `${computer.id}:${lease.runId}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    teardownTargets.push({
      computer,
      botId: lease.botId,
      runId: lease.runId,
      lease,
    });
  }
  const cancelledRunIds = new Set(runIds);
  for (const computer of computers) {
    if (!computer.executionBotId || !computer.executionRunId) continue;
    // Computers may enter the snapshot via a cancelled lease while
    // Computer.executionRunId still points at an unrelated live run. Only treat
    // the legacy columns as a teardown target when they belong to a run we
    // cancelled in this transaction.
    if (!cancelledRunIds.has(computer.executionRunId)) continue;
    const key = `${computer.id}:${computer.executionRunId}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    teardownTargets.push({
      computer,
      botId: computer.executionBotId,
      runId: computer.executionRunId,
      lease: null,
    });
  }
  await Promise.all(
    teardownTargets.map(async ({ computer, botId, runId, lease }) => {
      if (!computer.providerRef) return;
      const context = {
        operationId: "stop",
        traceId: "stop",
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        runId,
        screenLeaseId: screenLeaseIdForRun(lease, runId),
        cancelRunWork: true,
        signal: new AbortController().signal,
      };
      const ref = toComputerRef(computer);
      await cancelComputerRunWork(deps.sandbox, ref, computer.id, runId, context);
      await deps.sandbox.releaseScreen?.(ref, context).catch(() => undefined);
    }),
  );
  await expireComputerExecutionLeases(deps.prisma, { runId: { in: runIds } });
  await deps.prisma.computer.updateMany({
    where: { executionRunId: { in: runIds } },
    data: {
      executionRunId: null,
      executionBotId: null,
      executionLeaseExpiresAt: null,
    },
  });
  await deps.prisma.event.deleteMany({
    where: {
      type: "thread.progress",
      runId: { in: runIds },
    },
  });
  return runIds;
}

export async function setThreadUnreadState(
  prisma: PrismaClient,
  actor: Actor,
  target: ThreadTarget,
  unread: boolean,
) {
  const result = await prisma.thread.updateMany({
    where: {
      id: target.threadId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      unread: { not: unread },
    },
    data: { unread },
  });
  if (result.count > 1) throw new IsolationError();
}
