import { rm } from "node:fs/promises";
import type {
  AdapterContext,
  AgentHomeStore,
  ArtifactStore,
  JobPublisher,
  SandboxProvider,
} from "@ardurbot/adapter-kit";
import { routineJobKey, runContinueJob, runJobKey } from "@ardurbot/adapter-kit";
import type { Actor, Bot, ComputerMode, DelegationSnapshot } from "@ardurbot/contracts";
import { delegationProblem, GROUP_MEMBER_MIN } from "@ardurbot/contracts";
import { ACTIVE_RUN_STATUSES, redactTaskValue, taskCardPrompt } from "@ardurbot/core";
import type { Prisma, PrismaClient } from "@ardurbot/db";
import {
  cancelRunsInTransaction,
  computerScopeKey,
  createRepos,
  DelegationAdmissionError,
  expireComputerExecutionLeases,
  finishDelegation,
  lockPeerTrafficPolicy,
  recordStoppedGroupAskOutcomesInTransaction,
  withTransactionRetry,
} from "@ardurbot/db";
import { getLogger } from "@ardurbot/logging";
import { endHostComputerWork } from "./computer-idle.js";
import { toComputerRef } from "./computer-support.js";
import { checkpointAndRecordComputerWorkspace } from "./computer-workspace.js";
import { delegationFailure, prepareDelegation } from "./delegation.js";
import { wakeGoalAfterDelegation } from "./goal-wake.js";
import { resolveAgentHomePath } from "./home.js";
import { enqueueLearningInsights } from "./learning-queue.js";
import { removePiBotSessions } from "./pi-session.js";

export function confirmSpawnedBotName(confirmName: string, botName: string) {
  if (confirmName !== botName) {
    return {
      ok: false as const,
      error: "confirm_name must exactly match the bot's name. Refusing to archive.",
    };
  }
  return { ok: true as const };
}

/** Work for a new bot is work between bots, so the owner's pause holds it like the rest. */
class FirstTaskPausedError extends Error {}

export async function spawnBot(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    sandbox: Pick<SandboxProvider, "describe">;
  },
  input: {
    spawnedBy: {
      id: string;
      name: string;
      spaceId: string;
      userId: string;
    };
    runId: string;
    spawnKey: string;
    name: string;
    title?: string;
    instructions?: string;
    prompt?: string;
    card?: unknown;
    computerMode?: ComputerMode;
  },
) {
  const name = input.name.trim();
  if (!name) return { error: "Bot name is required." };

  const actor: Actor = {
    userId: input.spawnedBy.userId,
    spaceId: input.spawnedBy.spaceId,
    email: "",
    isDeploymentOwner: false,
  };
  let duplicate = false;
  let created: Pick<Bot, "id" | "name" | "title" | "threadId">;
  try {
    created = await createRepos(deps.prisma, {
      sandboxProvider: deps.sandbox.describe().kind ?? "none",
    }).createBot(actor, {
      name,
      title: (input.title ?? "").trim(),
      description: "",
      instructions: (input.instructions ?? "").trim(),
      notifyOnFinish: true,
      parentBotId: input.spawnedBy.id,
      spawnKey: input.spawnKey,
      computerMode: input.computerMode,
      beforeCreate: async (tx) => {
        if (!input.prompt?.trim()) return;
        const source = await tx.run.findUnique({
          where: { id: input.runId },
          select: { thread: { select: { groupId: true } } },
        });
        // The lock keeps a pause that is saved at the same moment from missing this task.
        if (
          await lockPeerTrafficPolicy(tx, {
            spaceId: actor.spaceId,
            userId: actor.userId,
            groupId: source?.thread.groupId,
          })
        )
          throw new FirstTaskPausedError();
      },
      onCreated: async (tx, botId, threadId) => {
        const admission = await prepareDelegation(tx, {
          spaceId: actor.spaceId,
          userId: actor.userId,
          parentRunId: input.runId,
          actingBotId: botId,
          actingName: name,
          kind: "child",
          newChild: true,
          admissionKey: `child:${input.spawnKey}`,
          prompt: redactTaskValue(input.prompt ?? ""),
          card: input.card,
        });
        if (!admission.ok) throw new Error(admission.error);
        // prepareDelegation copies the parent's admitted run snapshot: its pin and
        // computer already passed canBotRun. Never substitute an unadmitted draft here.
        const snapshot = admission.record.snapshot as unknown as DelegationSnapshot;
        if (input.computerMode && input.computerMode !== snapshot.computer.mode)
          throw new DelegationAdmissionError(delegationProblem("authority-exceeded"));
        await tx.bot.update({
          where: { id: botId },
          data: {
            modelProvider: snapshot.pin.provider,
            modelId: snapshot.pin.modelId,
            thinkingLevel: snapshot.pin.effort,
            modelCredentialId: snapshot.pin.credentialId,
            modelPinRevision: snapshot.pin.revision,
            computerId: snapshot.computer.id,
          },
        });
        if (input.prompt?.trim()) {
          const task = await tx.task.create({
            data: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId,
              threadId,
              prompt: admission.record.card
                ? taskCardPrompt(admission.record.card, name)
                : redactTaskValue(input.prompt.trim()),
              status: "queued",
            },
          });
          const run = await tx.run.create({
            data: {
              ...admission.runData,
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId,
              threadId,
              taskId: task.id,
              status: "queued",
              trigger: "spawn",
              clientNonce: `spawn:${input.spawnKey}`,
            },
          });
          await tx.delegation.update({
            where: { id: admission.record.id },
            data: { runId: run.id },
          });
        } else await finishDelegation(tx, admission.record.id, "completed", `Created ${name}.`);
      },
      initialMessage: {
        role: "system",
        blocks: [{ kind: "meta", text: `Created by ${input.spawnedBy.name}` }],
        runId: input.runId,
      },
    });
  } catch (error) {
    const existing = await deps.prisma.bot.findUnique({
      where: {
        spaceId_spawnKey: {
          spaceId: input.spawnedBy.spaceId,
          spawnKey: input.spawnKey,
        },
      },
      include: { thread: true },
    });
    if (!existing && error instanceof FirstTaskPausedError)
      return {
        error:
          "Team messages are paused, so a new bot cannot start work. Nothing was created. Create it without a prompt, or tell the user.",
      };
    if (!existing) return delegationFailure(error);
    if (!existing.thread) throw new Error(`Spawned bot ${existing.id} is missing its thread`);
    duplicate = true;
    created = {
      id: existing.id,
      name: existing.name,
      title: existing.title,
      threadId: existing.thread.id,
    };
  }

  const prompt = (input.prompt ?? "").trim();
  if (prompt) {
    const run = await deps.prisma.run.findUniqueOrThrow({
      where: {
        spaceId_clientNonce: { spaceId: actor.spaceId, clientNonce: `spawn:${input.spawnKey}` },
      },
    });
    await deps.jobs
      .enqueue(runContinueJob(run.id))
      .catch((error) => getLogger().error("spawned bot enqueue", error));
  }

  return {
    ok: true as const,
    ...(duplicate ? { duplicate: true as const } : {}),
    botId: created.id,
    name: created.name,
    title: created.title,
    threadId: created.threadId,
  };
}

type BotLifecycleDeps = {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  dataDir?: string;
  artifacts?: ArtifactStore;
};

type LifecycleBot = {
  id: string;
  spaceId: string;
  name: string;
  userId?: string;
  archivedAt: Date | null;
  computerId?: string | null;
  webhookSecretId?: string | null;
};

export async function archiveSpawnedBot(
  deps: BotLifecycleDeps,
  input: {
    spawnedByBotId: string;
    userId: string;
    spaceId: string;
    confirmName: string;
    botId?: string;
  },
  context: AdapterContext,
) {
  const confirmName = input.confirmName.trim();
  if (!confirmName) {
    return { error: "confirm_name is required. Refusing to archive." };
  }

  const spawned = await deps.prisma.bot.findMany({
    where: {
      parentBotId: input.spawnedByBotId,
      userId: input.userId,
      spaceId: input.spaceId,
    },
  });
  const matches = input.botId
    ? spawned.filter((bot) => bot.id === input.botId)
    : spawned.filter((bot) => bot.name === confirmName);

  if (input.botId && matches.length === 0) {
    return { error: "That bot was not created by this bot. Refusing to archive." };
  }
  if (!input.botId && matches.length === 0) {
    return { error: `This bot did not create a bot named "${confirmName}". Refusing to archive.` };
  }
  if (!input.botId && matches.length > 1) {
    return {
      error: `More than one bot is named "${confirmName}". Pass bot_id as well as confirm_name.`,
    };
  }

  const target = matches[0]!;
  const confirmed = confirmSpawnedBotName(confirmName, target.name);
  if (!confirmed.ok) return confirmed;
  if (target.id === input.spawnedByBotId) {
    return { error: "A bot cannot archive itself with archive_bot." };
  }

  await archiveBot(deps, target, context);
  return { ok: true as const, botId: target.id, name: target.name };
}

export async function archiveBot(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  context: AdapterContext,
) {
  const [dedicated, activeRoutines] = await Promise.all([
    deps.prisma.computer.findUnique({
      where: { scopeKey: computerScopeKey("dedicated", bot.spaceId, bot.id) },
    }),
    deps.prisma.routine.findMany({
      where: { botId: bot.id, active: true },
      select: { id: true },
    }),
  ]);
  const now = new Date();
  const { activeRuns, cancelledGoalMessages } = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      // Delivery locks this row before queueing. Archive must select runs only
      // after this update has acquired the same lock.
      await tx.bot.update({
        where: { id: bot.id },
        data: { archivedAt: bot.archivedAt ?? now, pinned: false },
      });
      const runs = await tx.run.findMany({
        where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        select: { id: true, delegationId: true },
      });
      const runIds = runs.map((run) => run.id);
      const messages = runs.some((run) => run.delegationId)
        ? await tx.delegation.findMany({
            where: {
              runId: { in: runIds },
              actingBotId: bot.id,
              kind: "message",
              status: { in: ["queued", "running", "cancel-requested"] },
            },
            select: { id: true, runId: true, rootTaskId: true, spaceId: true, userId: true },
          })
        : [];
      const goals = messages.length
        ? await tx.teamGoal.findMany({
            where: { rootTaskId: { in: messages.map((message) => message.rootTaskId) } },
            select: { rootTaskId: true, threadId: true, spaceId: true, userId: true },
          })
        : [];
      const goalByRoot = new Map(goals.map((goal) => [goal.rootTaskId, goal]));
      const cancelledGoalMessages = messages
        .filter((message) => {
          const goal = goalByRoot.get(message.rootTaskId);
          return goal && goal.spaceId === message.spaceId && goal.userId === message.userId;
        })
        .sort(
          (left, right) =>
            left.rootTaskId.localeCompare(right.rootTaskId) || left.id.localeCompare(right.id),
        );
      const coordinatorThreads = [
        ...new Set(
          cancelledGoalMessages.map((message) => goalByRoot.get(message.rootTaskId)!.threadId),
        ),
      ].sort();
      for (const threadId of coordinatorThreads)
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
      for (const message of cancelledGoalMessages)
        await finishDelegation(
          tx,
          message.id,
          "cancelled",
          "The recipient was archived before finishing.",
          message.runId,
        );
      await tx.run.updateMany({
        where: { id: { in: runIds } },
        data: { status: "cancelled", completedAt: now },
      });
      await tx.task.updateMany({
        where: { runs: { some: { id: { in: runIds } } } },
        data: { status: "cancelled" },
      });
      await tx.routine.updateMany({
        where: { botId: bot.id },
        data: { active: false, nextRunAt: null },
      });
      await expireComputerExecutionLeases(tx, { botId: bot.id });
      await tx.computer.updateMany({
        where: {
          OR: [{ controlBotId: bot.id }, { executionBotId: bot.id }],
        },
        data: releasedComputerLease(),
      });
      if (dedicated) {
        // After a failure its own files can be newer than the saved ones, so that stays visible.
        await tx.computer.updateMany({
          where: { id: dedicated.id, state: { notIn: ["running", "error"] } },
          data: { state: "stopped" },
        });
      }
      return {
        activeRuns: runs,
        cancelledGoalMessages: cancelledGoalMessages.map((row) => row.id),
      };
    }),
  );
  await Promise.all(
    cancelledGoalMessages.map((id) =>
      wakeGoalAfterDelegation({ prisma: deps.prisma, jobs: deps.jobs }, id).catch((error) => {
        // The terminal card is durable; reconciliation can retry its wake.
        getLogger().error("goal wake after recipient archive", error);
      }),
    ),
  );
  await Promise.allSettled([
    ...activeRuns.map((run) => deps.jobs.cancel(runJobKey(run.id))),
    ...activeRoutines.map((routine) => deps.jobs.cancel(routineJobKey(routine.id))),
  ]);
  await releaseTeamComputerScreen(deps, bot, dedicated?.id, context);
  const currentDedicated = dedicated
    ? await deps.prisma.computer.findUnique({ where: { id: dedicated.id } })
    : null;
  if (currentDedicated?.providerRef && currentDedicated.state === "running") {
    const ref = toComputerRef(currentDedicated);
    await checkpointAndRecordComputerWorkspace(deps, currentDedicated, ref, context);
    await endHostComputerWork(deps.sandbox, ref, currentDedicated.id, context);
    await deps.sandbox.stop(ref, context);
    await deps.prisma.computer.updateMany({
      where: {
        id: currentDedicated.id,
        state: "running",
        providerRef: currentDedicated.providerRef,
      },
      data: { state: "stopped" },
    });
  }
}

export async function destroyBot(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  context: AdapterContext,
  options: { deleteMemories: boolean },
) {
  const [dedicated, activeRuns, routines] = await Promise.all([
    deps.prisma.computer.findUnique({
      where: { scopeKey: computerScopeKey("dedicated", bot.spaceId, bot.id) },
    }),
    deps.prisma.run.findMany({
      where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true },
    }),
    deps.prisma.routine.findMany({ where: { botId: bot.id }, select: { id: true } }),
  ]);
  const runIds = activeRuns.map((run) => run.id);
  await deps.prisma.run.updateMany({
    where: { id: { in: runIds } },
    data: { status: "cancelled", completedAt: new Date() },
  });
  await Promise.allSettled([
    ...activeRuns.map((run) => deps.jobs.cancel(runJobKey(run.id))),
    ...routines.map((routine) => deps.jobs.cancel(routineJobKey(routine.id))),
  ]);
  await releaseTeamComputerScreen(deps, bot, dedicated?.id, context);
  if (dedicated?.providerRef) {
    const ref = toComputerRef(dedicated);
    await endHostComputerWork(deps.sandbox, ref, dedicated.id, context);
    await deps.sandbox.destroy(ref, context).catch(() => undefined);
  }
  // Keep the bot deletion transaction from committing if raw transcript cleanup fails.
  await removePiBotSessions(deps.dataDir, bot.userId, bot.id);
  const deletion = await retryGroupMembershipSnapshot(() =>
    withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        const lockedGroups = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT groups.id
        FROM chat_groups AS groups
        INNER JOIN chat_group_members AS members ON members."groupId" = groups.id
        WHERE members."botId" = ${bot.id}
        ORDER BY groups.id
        FOR UPDATE OF groups
      `;
        const locked = await tx.$queryRaw<Array<{ id: string; webhookSecretId: string | null }>>`
        SELECT id, "webhookSecretId"
        FROM bots
        WHERE id = ${bot.id} AND "spaceId" = ${bot.spaceId}
        FOR UPDATE
      `;
        const webhookSecretId = locked[0]?.webhookSecretId ?? bot.webhookSecretId ?? null;
        const botArtifacts = await tx.artifact.findMany({
          where: { botId: bot.id, groupId: null, spaceId: bot.spaceId },
          select: { storageKey: true },
        });
        await tx.artifact.deleteMany({
          where: { botId: bot.id, groupId: null, spaceId: bot.spaceId },
        });
        const groupCleanup = await detachBotFromGroups(
          tx,
          bot.id,
          lockedGroups.map((group) => group.id),
        );
        await tx.computerExecutionLease.deleteMany({ where: { botId: bot.id } });
        await tx.computer.updateMany({
          where: {
            ...(dedicated ? { id: { not: dedicated.id } } : {}),
            OR: [{ controlBotId: bot.id }, { executionBotId: bot.id }],
          },
          data: releasedComputerLease(),
        });
        if (!options.deleteMemories) {
          const directory = archivedMemoryDirectory(bot.name, bot.id);
          await tx.$executeRaw`
          UPDATE "memory_documents"
          SET "botId" = NULL,
              "scope" = 'user',
              "path" = ${directory} || '/' || "path",
              "updatedAt" = CURRENT_TIMESTAMP
          WHERE "botId" = ${bot.id}
        `;
        }
        await tx.botDeletion.create({
          data: {
            id: bot.id,
            spaceId: bot.spaceId,
            name: bot.name,
            deletedByUserId: context.userId,
            memoriesPreserved: !options.deleteMemories,
          },
        });
        await tx.bot.delete({ where: { id: bot.id } });
        // Insights about this bot, and any request text they quote, go with it.
        await tx.learningInsight.deleteMany({ where: { spaceId: bot.spaceId, botId: bot.id } });
        // Suggestions from a group chat would outlive the bot, and nobody could apply or undo them.
        await tx.learningProposal.deleteMany({ where: { spaceId: bot.spaceId, botId: bot.id } });
        // A learned skill follows the memories. A kept one belongs to the person from here on; it
        // stays off, because the other bots never had it.
        const learnedSkills = { spaceId: bot.spaceId, botId: bot.id };
        if (options.deleteMemories) await tx.agentSkill.deleteMany({ where: learnedSkills });
        else
          await tx.agentSkill.updateMany({
            where: learnedSkills,
            data: { botId: null, enabled: false },
          });
        if (webhookSecretId) {
          await tx.secret.deleteMany({
            where: { id: webhookSecretId, kind: "webhook", spaceId: bot.spaceId },
          });
        }
        if (dedicated) await tx.computer.delete({ where: { id: dedicated.id } });
        return {
          artifactKeys: [
            ...botArtifacts.map((artifact) => artifact.storageKey),
            ...groupCleanup.artifactKeys,
          ],
          cancelledGroupRuns: groupCleanup.cancelledRuns,
        };
      }),
    ),
  );
  await Promise.allSettled(
    deletion.cancelledGroupRuns.map((run) => deps.jobs.cancel(runJobKey(run.id))),
  );
  // Bots belong to one person; insights are that person's. A bot without a recorded owner falls
  // back to whoever deleted it.
  await enqueueLearningInsights(
    deps,
    { spaceId: bot.spaceId, userId: bot.userId ?? context.userId },
    { immediate: true },
  ).catch((error) => getLogger().error("learning.insights enqueue error", error));
  const stoppedGroupBots = [
    ...new Map(
      deletion.cancelledGroupRuns.map((run) => [
        run.botId,
        { id: run.botId, computer: run.computer },
      ]),
    ).values(),
  ];
  await Promise.all(
    stoppedGroupBots.map(async (stoppedBot) => {
      if (!stoppedBot.computer?.providerRef) return;
      await deps.sandbox
        .releaseScreen?.(toComputerRef(stoppedBot.computer), {
          ...context,
          operationId: `destroy-group-run:${stoppedBot.id}`,
          botId: stoppedBot.id,
        })
        .catch(() => undefined);
    }),
  );
  if (dedicated) {
    await rm(resolveAgentHomePath(deps.home, dedicated.homeKey, deps.dataDir ?? "./data"), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }
  const artifactStore = deps.artifacts;
  if (artifactStore) {
    await removeStoredArtifacts(artifactStore, deletion.artifactKeys, context);
  }
}

class GroupMembershipChangedError extends Error {}

async function retryGroupMembershipSnapshot<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof GroupMembershipChangedError) || attempt === 2) throw error;
    }
  }
  throw new Error("Group membership changed during bot deletion.");
}

async function detachBotFromGroups(
  tx: Prisma.TransactionClient,
  botId: string,
  lockedGroupIds: string[],
) {
  const affectedGroups = await tx.chatGroup.findMany({
    where: { members: { some: { botId } } },
    include: {
      members: {
        select: { botId: true, bot: { select: { archivedAt: true } } },
      },
      thread: { select: { id: true } },
    },
  });
  const currentGroupIds = affectedGroups.map((group) => group.id).sort();
  if (currentGroupIds.join("\0") !== lockedGroupIds.join("\0")) {
    throw new GroupMembershipChangedError("Group membership changed during bot deletion.");
  }
  const dissolvedGroupIds: string[] = [];
  for (const group of affectedGroups) {
    const activeMembersAfterDeletion = group.members.filter(
      (member) => member.botId !== botId && member.bot.archivedAt === null,
    ).length;
    if (activeMembersAfterDeletion < GROUP_MEMBER_MIN) {
      dissolvedGroupIds.push(group.id);
    }
  }
  const dissolvedGroupIdSet = new Set(dissolvedGroupIds);
  const dissolvedThreadIds = affectedGroups
    .filter((group) => dissolvedGroupIdSet.has(group.id))
    .flatMap((group) => (group.thread ? [group.thread.id] : []));
  const activeRuns = dissolvedThreadIds.length
    ? await tx.run.findMany({
        where: {
          threadId: { in: dissolvedThreadIds },
          status: { in: [...ACTIVE_RUN_STATUSES] },
        },
        select: {
          id: true,
          taskId: true,
          botId: true,
          delegationId: true,
          threadId: true,
          spaceId: true,
          bot: {
            select: {
              computer: {
                select: {
                  homeKey: true,
                  kind: true,
                  providerRef: true,
                  connectionId: true,
                  imageProfile: true,
                  networkEgress: true,
                },
              },
            },
          },
        },
      })
    : [];
  if (activeRuns.length) {
    const now = new Date();
    const runIds = activeRuns.map((run) => run.id);
    await cancelRunsInTransaction(tx, activeRuns, now);
    await recordStoppedGroupAskOutcomesInTransaction(tx, activeRuns, now);
    await expireComputerExecutionLeases(tx, { runId: { in: runIds } });
    await tx.computer.updateMany({
      where: { executionRunId: { in: runIds } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
  }
  if (affectedGroups.length) {
    await tx.chatGroupMember.deleteMany({ where: { botId } });
  }
  const groupArtifacts = dissolvedGroupIds.length
    ? await tx.artifact.findMany({
        where: { groupId: { in: dissolvedGroupIds } },
        select: { storageKey: true },
      })
    : [];
  if (dissolvedGroupIds.length) {
    await tx.chatGroup.deleteMany({ where: { id: { in: dissolvedGroupIds } } });
  }
  return {
    artifactKeys: groupArtifacts.map((artifact) => artifact.storageKey),
    cancelledRuns: activeRuns.map((run) => ({
      id: run.id,
      botId: run.botId,
      computer: run.bot.computer,
    })),
  };
}

async function removeStoredArtifacts(
  artifacts: ArtifactStore | undefined,
  storageKeys: string[],
  context: AdapterContext,
) {
  if (!artifacts) return;
  const results = await Promise.allSettled(
    [...new Set(storageKeys)].map((storageKey) => artifacts.remove(storageKey, context)),
  );
  for (const result of results) {
    if (result.status === "rejected") getLogger().error("group artifact cleanup", result.reason);
  }
}

function archivedMemoryDirectory(name: string, botId: string) {
  const safeName = name.replace(/[\\/]/g, "-").trim() || "Bot";
  return `Archived bots/${safeName} (${botId})`;
}

function releasedComputerLease() {
  return {
    controlHolder: "none" as const,
    controlLeaseId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
    controlRunId: null,
    executionRunId: null,
    executionBotId: null,
    executionLeaseExpiresAt: null,
  };
}

async function releaseTeamComputerScreen(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  dedicatedId: string | undefined,
  context: AdapterContext,
) {
  if (!bot.computerId || bot.computerId === dedicatedId) return;
  const computer = await deps.prisma.computer.findUnique({ where: { id: bot.computerId } });
  if (!computer?.providerRef) return;
  await deps.sandbox.releaseScreen?.(toComputerRef(computer), context).catch(() => undefined);
}
