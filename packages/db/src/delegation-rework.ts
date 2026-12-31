import type { Actor } from "@ardurbot/contracts";
import { DELEGATION_LIMITS, delegationProblem, TaskCardSchema } from "@ardurbot/contracts";
import { redactTaskValue, taskCardPrompt } from "@ardurbot/core";
import type { Prisma } from "./client.js";
import {
  DelegationAdmissionError,
  delegationAttemptReservation,
  lockDelegationRoot,
} from "./delegation.js";
import { inheritedRemoteOrigin } from "./dispatch.js";
import { inheritedRunSource } from "./outside-source.js";
import { appendTaskEvent } from "./task-cards.js";

/** Rework keeps identity, authority and the pin; only the reservation and hop advance. */
export async function rejectDelegation(
  tx: Prisma.TransactionClient,
  { spaceId, userId }: Pick<Actor, "spaceId" | "userId">,
  id: string,
  coordinatorBotId: string,
  reason: string,
  /** The run that wrote the reason, unless a person did. */
  coordinatorRunId?: string,
) {
  const scope = { spaceId, userId };
  reason = redactTaskValue(reason).trim();
  if (!reason || reason.length > 2000)
    throw new Error("Give a rejection reason of at most 2,000 characters.");
  let row = await tx.delegation.findFirstOrThrow({ where: { id, ...scope } });
  await lockDelegationRoot(tx, row.rootTaskId);
  row = await tx.delegation.findUniqueOrThrow({ where: { id } });
  const root = await tx.delegationRoot.findFirstOrThrow({
    where: { rootTaskId: row.rootTaskId, coordinatorBotId, ...scope },
  });
  if (row.comparisonId) throw new Error("Start a new comparison to revise this frozen task.");
  if (row.status !== "completed")
    throw new Error("Only a completed task can be returned to its worker.");
  const refuse = (code: Parameters<typeof delegationProblem>[0]): never => {
    throw new DelegationAdmissionError(delegationProblem(code));
  };
  if (root.cancelRequestedAt || row.deadlineAt <= new Date() || root.deadlineAt <= new Date())
    refuse("deadline-passed");
  if (row.depth > root.maxDepth) refuse("depth-exceeded");
  if (row.hop >= root.maxHops) refuse("hops-exceeded");
  if (root.activeDescendants >= root.maxConcurrent || root.totalDescendants >= root.maxDescendants)
    refuse("descendants-exceeded");
  // The new attempt reserves at least what the previous attempt actually reserved, so a
  // worker whose model floor grew since admission keeps a reservation that covers one
  // request, and settlement later releases exactly this stored amount.
  const tokens = Math.max(DELEGATION_LIMITS.reservationTokens, delegationAttemptReservation(row));
  if (root.reservedTokens + root.usedTokens + tokens > root.tokenLimit) refuse("budget-exhausted");
  const old = await tx.run.findUniqueOrThrow({ where: { id: row.runId ?? row.parentRunId } });
  if (row.runId && !["completed", "failed", "cancelled"].includes(old.status))
    throw new Error("The worker is finishing; try again shortly.");
  const bot = await tx.bot.findFirstOrThrow({
    where: { id: row.actingBotId, ...scope, archivedAt: null },
    include: { thread: true },
  });
  const threadId = row.runId ? old.threadId : bot.thread?.id;
  if (!threadId) throw new Error("The worker has no conversation.");
  const card = TaskCardSchema.parse(row.card);
  card.reports = [];
  // usedTokens is cumulative; the new ceiling reserves exactly one additional attempt.
  card.budget = { ...card.budget, tokens: row.usedTokens + tokens };
  await tx.delegationRoot.update({
    where: { rootTaskId: row.rootTaskId },
    data: {
      activeDescendants: { increment: 1 },
      totalDescendants: { increment: 1 },
      reservedTokens: { increment: tokens },
    },
  });
  await appendTaskEvent(tx, row, "progress", reason, { card, action: "Revise the task" });
  const updated = await tx.delegation.findUniqueOrThrow({ where: { id } });
  const task = await tx.task.create({
    data: {
      ...scope,
      botId: row.actingBotId,
      threadId,
      status: "queued",
      prompt: taskCardPrompt(updated.card, row.actingName),
    },
  });
  if (row.runId) await tx.run.update({ where: { id: row.runId }, data: { delegationId: null } });
  const run = await tx.run.create({
    data: {
      ...scope,
      ...(await inheritedRemoteOrigin(tx, old.id)),
      ...(await inheritedRunSource(tx, [old.id, coordinatorRunId])),
      botId: row.actingBotId,
      threadId,
      taskId: task.id,
      status: "queued",
      trigger: "bot_message",
      delegationId: row.id,
      delegationRootTaskId: row.rootTaskId,
      runtimePin: card.snapshot.pin,
      ...(card.snapshot.pinSource ? { runtimePinSource: card.snapshot.pinSource } : {}),
      usageGroupId: old.usageGroupId,
      runtimeComputer: card.snapshot.computer,
      runtimeDestination: card.snapshot.destination,
    },
  });
  await tx.delegation.update({
    where: { id },
    data: {
      runId: run.id,
      status: "queued",
      hop: { increment: 1 },
      reservedTokens: card.budget.tokens,
      attemptReservedTokens: tokens,
      completedAt: null,
      result: null,
      cancelReason: null,
    },
  });
  return { ok: true as const, runId: run.id };
}
