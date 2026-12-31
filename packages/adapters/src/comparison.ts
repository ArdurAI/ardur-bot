import { isDeepStrictEqual } from "node:util";
import type { JobPublisher } from "@ardurbot/adapter-kit";
import { runContinueJob } from "@ardurbot/adapter-kit";
import type {
  Actor,
  ComparisonMerge,
  ComparisonParticipant,
  ComparisonStart,
} from "@ardurbot/contracts";
import {
  ComparisonMergeSchema,
  ComparisonSnapshotSchema,
  ComparisonStartSchema,
  DELEGATION_LIMITS,
  RunTriggerSchema,
  RuntimePinError,
  TaskCardSchema,
} from "@ardurbot/contracts";
import { redactTaskValue, taskCardRequest } from "@ardurbot/core";
import type { Prisma, PrismaClient } from "@ardurbot/db";
import {
  COMPARISON_MERGE_POSITION,
  comparisonMergeInput,
  DELEGATION_ADMISSION_TRANSACTION,
  delegationBotBinding,
  delegationModelBinding,
  deviceDigest,
  IsolationError,
  inheritedRunSource,
  lockDelegationRoot,
  readComparison,
  scopedLookup,
  withTransactionRetry,
} from "@ardurbot/db";
import { getLogger } from "@ardurbot/logging";
import type { DelegationResolver, PreparedDelegationTarget } from "./delegation.js";
import { delegationFloorForModel, prepareDelegation } from "./delegation.js";
import { destinationForModel } from "./model-locality.js";
import { hasBotPin, requestedBotPin } from "./pin-resolution.js";

type Scope = Pick<Actor, "spaceId" | "userId">;
/** A reason why a comparison cannot go on, written for the person who asked for it. */
export class ComparisonError extends Error {}

const MODEL_CHANGED =
  "The model or computer of a bot changed after this preview. Look at a new preview first.";

/** Somebody may have archived the bot since the window with the choices opened. */
async function presentBot<T>(query: Prisma.PrismaPromise<T>): Promise<T> {
  try {
    return await scopedLookup(query);
  } catch (error) {
    if (error instanceof IsolationError)
      throw new ComparisonError("A bot you chose is no longer there. Choose the bots again.");
    throw error;
  }
}

export type ComparisonDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  resolvePin: DelegationResolver;
};

export async function comparisonParticipants(
  deps: Pick<ComparisonDeps, "prisma" | "resolvePin">,
  scope: Scope,
  ids: string[],
) {
  return Promise.all(
    ids.map(async (id) => {
      const bot = await presentBot(
        deps.prisma.bot.findFirstOrThrow({
          where: { id, ...scope, archivedAt: null },
          include: { computer: true },
        }),
      );
      const modelBinding = await delegationModelBinding(
        deps.prisma,
        scope,
        hasBotPin(bot) ? requestedBotPin(bot) : null,
      );
      const selected = await deps.resolvePin(bot);
      if (selected.kind === "problem") throw new RuntimePinError(selected);
      const participant: ComparisonParticipant = {
        botId: bot.id,
        name: bot.name,
        executing: {
          pin: selected.pin,
          destination: destinationForModel(selected),
          computer: {
            id: bot.computerId,
            kind: bot.computer?.kind ?? null,
            mode: bot.computer?.scope === "dedicated" ? "dedicated" : "team",
          },
        },
      };
      // The reservation this run actually needs: one realistic request on its own pin.
      const reservation = Math.max(
        DELEGATION_LIMITS.reservationTokens,
        delegationFloorForModel(selected.pin, selected),
      );
      return { bot, selected, participant, reservation, modelBinding };
    }),
  );
}

async function queueComparisonRun(
  tx: Prisma.TransactionClient,
  scope: Scope,
  input: {
    comparisonId: string;
    parentRunId: string;
    position: number;
    participant: ComparisonParticipant;
    prompt: string;
    card: unknown;
    tokens: number;
    selectedRunIds?: string[];
    /** Notes and files are part of the input. */
    readsPrivate?: boolean;
    /** Runs whose texts are part of the input. */
    textFromRunIds?: readonly (string | null)[];
    frozenInput: Prisma.InputJsonValue;
  },
  target: PreparedDelegationTarget,
) {
  const bot = await presentBot(
    tx.bot.findFirstOrThrow({
      where: { id: input.participant.botId, ...scope, archivedAt: null },
      include: { thread: true },
    }),
  );
  if (!bot.thread)
    throw new ComparisonError("This bot has no conversation; open it and try again.");
  const admitted = await prepareDelegation(
    tx,
    {
      ...scope,
      comparisonId: input.comparisonId,
      parentRunId: input.parentRunId,
      actingBotId: bot.id,
      actingName: bot.name,
      kind: "message",
      admissionKey: `comparison:${input.comparisonId}:${input.position}`,
      prompt: input.prompt,
      card: input.card,
      tokens: input.tokens,
    },
    target,
  );
  if (!admitted.ok) throw new ComparisonError(admitted.error);
  if (!isDeepStrictEqual(admitted.record.snapshot, input.participant.executing))
    throw new ComparisonError(MODEL_CHANGED);
  const task = await tx.task.create({
    data: {
      ...scope,
      botId: bot.id,
      threadId: bot.thread.id,
      prompt: input.prompt,
      status: "queued",
    },
  });
  const inherited = await inheritedRunSource(tx, input.textFromRunIds ?? []);
  const run = await tx.run.create({
    data: {
      ...scope,
      ...admitted.runData,
      ...(input.readsPrivate || inherited.readPrivate ? { readPrivate: true } : {}),
      botId: bot.id,
      threadId: bot.thread.id,
      taskId: task.id,
      status: "queued",
      trigger: RunTriggerSchema.enum.comparison,
    },
  });
  await tx.delegation.update({ where: { id: admitted.record.id }, data: { runId: run.id } });
  await tx.comparisonExecution.create({
    data: {
      comparisonId: input.comparisonId,
      position: input.position,
      botId: bot.id,
      runId: run.id,
      delegationId: admitted.record.id,
      participant: input.participant,
      input: input.frozenInput,
      selectedRunIds: input.selectedRunIds ?? [],
    },
  });
  return run.id;
}

async function wake(deps: ComparisonDeps, runIds: string[]) {
  for (const runId of runIds)
    await deps.jobs
      .enqueue(runContinueJob(runId))
      .catch((error) => getLogger().error("comparison enqueue; reconciliation will retry", error));
}

/** All admissions and the optional merge hold commit together under the P2 root lock. */
export async function startComparison(deps: ComparisonDeps, scope: Scope, raw: ComparisonStart) {
  const input = ComparisonStartSchema.parse(raw);
  const existing = await deps.prisma.comparison.findUnique({
    where: { spaceId_userId_clientNonce: { ...scope, clientNonce: input.clientNonce } },
  });
  if (existing) {
    if (existing.requestHash !== deviceDigest(JSON.stringify(input)))
      throw new ComparisonError("This comparison request changed; start a new comparison.");
    return readComparison(deps.prisma, scope, existing.id);
  }
  const prepared = await comparisonParticipants(deps, scope, input.participantBotIds);
  if (
    input.expectedParticipants &&
    !isDeepStrictEqual(
      input.expectedParticipants,
      prepared.map((entry) => entry.participant),
    )
  )
    throw new ComparisonError(MODEL_CHANGED);
  const coordinator = prepared.find((entry) => entry.bot.id === input.coordinatorBotId)!;
  const admitted = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      // Serializes retries with the same coordinator before the new root exists.
      await tx.$queryRaw`SELECT id FROM bots WHERE id = ${coordinator.bot.id} FOR UPDATE`;
      const replay = await tx.comparison.findUnique({
        where: { spaceId_userId_clientNonce: { ...scope, clientNonce: input.clientNonce } },
      });
      if (replay) {
        if (replay.requestHash !== deviceDigest(JSON.stringify(input)))
          throw new ComparisonError("This comparison request changed; start a new comparison.");
        return { id: replay.id, runIds: [] };
      }
      const source = input.delegationId
        ? await scopedLookup(
            tx.delegation.findFirstOrThrow({ where: { id: input.delegationId, ...scope } }),
          )
        : null;
      const sourceCard = source ? TaskCardSchema.parse(source.card) : null;
      const card = sourceCard
        ? {
            goal: sourceCard.goal,
            inputs: sourceCard.inputs,
            doneWhen: sourceCard.doneWhen,
            deadlineAt: sourceCard.deadlineAt,
          }
        : taskCardRequest(input.text!);
      const text =
        input.text ??
        [
          card.goal,
          ...card.inputs.filter((item) => item.type === "text").map((item) => item.text),
        ].join("\n\n");
      const artifactIds = [
        ...new Set([
          ...input.artifactIds,
          ...card.inputs.flatMap((item) => (item.type === "file" ? [item.artifactId] : [])),
        ]),
      ];
      const artifacts = await Promise.all(
        artifactIds.map((id) =>
          scopedLookup(
            tx.artifact.findFirstOrThrow({
              where: { id, ...scope },
              select: { id: true, name: true, mimeType: true, hash: true },
            }),
          ),
        ),
      );
      const documents = await Promise.all(
        card.inputs
          .flatMap((item) => (item.type === "document" ? [item] : []))
          .map(async (item) => {
            const revision = await scopedLookup(
              tx.memoryRevision.findFirstOrThrow({
                where: {
                  documentId: item.documentId,
                  revision: item.revision,
                  deletedAt: null,
                  document: scope,
                },
              }),
            );
            return {
              documentId: item.documentId,
              revision: item.revision,
              content: redactTaskValue(revision.content),
            };
          }),
      );
      const snapshot = ComparisonSnapshotSchema.parse({
        documents,
        text: redactTaskValue(text),
        artifactIds,
        environmentNote: redactTaskValue(
          coordinator.bot.instructions ||
            `${coordinator.bot.name}: ${coordinator.bot.title}\n${coordinator.bot.description}`,
        ),
        capturedAt: new Date().toISOString(),
        artifacts,
        card: {
          ...card,
          inputs: [
            ...card.inputs.filter((item) => item.type !== "file"),
            ...artifactIds.map((artifactId) => ({ type: "file" as const, artifactId })),
          ],
        },
      });
      const thread = await tx.thread.findUniqueOrThrow({ where: { botId: coordinator.bot.id } });
      const task = await tx.task.create({
        data: {
          ...scope,
          botId: coordinator.bot.id,
          threadId: thread.id,
          prompt: snapshot.text,
          status: "completed",
        },
      });
      const parent = await tx.run.create({
        data: {
          ...scope,
          botId: coordinator.bot.id,
          threadId: thread.id,
          taskId: task.id,
          trigger: RunTriggerSchema.enum["comparison-coordinator"],
          status: "completed",
          completedAt: new Date(),
          runtimePin: coordinator.participant.executing.pin,
          runtimeComputer: coordinator.participant.executing.computer,
          runtimeDestination: coordinator.participant.executing.destination,
        },
      });
      const comparison = await tx.comparison.create({
        data: {
          ...scope,
          coordinatorBotId: coordinator.bot.id,
          rootTaskId: task.id,
          parentRunId: parent.id,
          clientNonce: input.clientNonce,
          requestHash: deviceDigest(JSON.stringify(input)),
          snapshot,
          participants: prepared.map((entry) => entry.participant),
          // Each run's reservation covers one realistic request on its own pinned model,
          // so the total the owner chose by choosing participants must sum the floors.
          budgetTokens:
            prepared.reduce((sum, entry) => sum + entry.reservation, 0) +
            (input.reserveMerge ? DELEGATION_LIMITS.reservationTokens : 0),
          mergeReserved: input.reserveMerge,
          mergeReservedTokens: input.reserveMerge ? DELEGATION_LIMITS.reservationTokens : null,
        },
      });
      await tx.delegationRoot.create({
        data: {
          ...scope,
          rootTaskId: task.id,
          coordinatorBotId: coordinator.bot.id,
          coordinatorThreadId: thread.id,
          // The owner chose this budget by choosing the participants; admit every run.
          tokenLimit:
            prepared.reduce((sum, entry) => sum + entry.reservation, 0) +
            (input.reserveMerge ? DELEGATION_LIMITS.reservationTokens : 0),
          reservedTokens: input.reserveMerge ? DELEGATION_LIMITS.reservationTokens : 0,
          deadlineAt: new Date(parent.createdAt.getTime() + DELEGATION_LIMITS.durationMs),
        },
      });
      const runIds: string[] = [];
      for (const [position, entry] of prepared.entries())
        runIds.push(
          await queueComparisonRun(
            tx,
            scope,
            {
              comparisonId: comparison.id,
              parentRunId: parent.id,
              position,
              participant: entry.participant,
              prompt: snapshot.text,
              card: snapshot.card,
              tokens: entry.reservation,
              frozenInput: snapshot,
              readsPrivate: documents.length > 0 || artifactIds.length > 0,
              textFromRunIds: [source?.parentRunId ?? null, source?.runId ?? null],
            },
            {
              selected: entry.selected,
              binding: { bot: delegationBotBinding(entry.bot), model: entry.modelBinding },
              computer: entry.participant.executing.computer,
            },
          ),
        );
      return { id: comparison.id, runIds };
    }, DELEGATION_ADMISSION_TRANSACTION),
  );
  await wake(deps, admitted.runIds);
  return readComparison(deps.prisma, scope, admitted.id);
}

export async function mergeComparison(deps: ComparisonDeps, scope: Scope, raw: ComparisonMerge) {
  const input = ComparisonMergeSchema.parse(raw);
  const entry = (await comparisonParticipants(deps, scope, [input.botId]))[0]!;
  if (input.expectedParticipant && !isDeepStrictEqual(input.expectedParticipant, entry.participant))
    throw new ComparisonError(MODEL_CHANGED);
  const runIds = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      const row = await scopedLookup(
        tx.comparison.findFirstOrThrow({ where: { id: input.id, ...scope } }),
      );
      await lockDelegationRoot(tx, row.rootTaskId);
      const comparison = await readComparison(tx, scope, row.id);
      if (comparison.merge) {
        if (
          comparison.merge.participant.botId !== input.botId ||
          JSON.stringify(comparison.merge.selectedRunIds) !== JSON.stringify(input.selectedRunIds)
        )
          throw new ComparisonError(
            "This comparison already has a merge; start another comparison to merge different outputs.",
          );
        return [];
      }
      const selected = comparison.results.filter((result) =>
        input.selectedRunIds.includes(result.runId),
      );
      if (
        selected.length !== input.selectedRunIds.length ||
        selected.some((result) => result.status !== "completed")
      )
        throw new ComparisonError("Select completed outputs from this comparison.");
      if (!row.mergeReserved && !input.reserveBudget)
        throw new ComparisonError(
          "Reserve one more run before merging; hosted providers may bill per run.",
        );
      // The merge run reserves what its own pin needs for one request. A comparison with a
      // held reservation releases exactly what it held (older rows held the legacy 10,000);
      // when the merge bot's floor exceeds the hold, only that difference extends the cap.
      const mergeReservation = Math.max(
        DELEGATION_LIMITS.reservationTokens,
        delegationFloorForModel(entry.participant.executing.pin, entry.selected),
      );
      const mergeHold = row.mergeReservedTokens ?? DELEGATION_LIMITS.legacyReservationTokens;
      if (row.mergeReserved)
        await tx.delegationRoot.update({
          where: { rootTaskId: row.rootTaskId },
          data: {
            reservedTokens: { decrement: mergeHold },
            ...(mergeReservation > mergeHold
              ? { tokenLimit: { increment: mergeReservation - mergeHold } }
              : {}),
          },
        });
      else
        await tx.delegationRoot.update({
          where: { rootTaskId: row.rootTaskId },
          data: { tokenLimit: { increment: mergeReservation } },
        });
      const frozenInput = comparisonMergeInput(selected, comparison.participants);
      const runId = await queueComparisonRun(
        tx,
        scope,
        {
          comparisonId: row.id,
          parentRunId: row.parentRunId,
          position: COMPARISON_MERGE_POSITION,
          participant: entry.participant,
          prompt: "Merge selected outputs and preserve disagreements and sources.",
          card: taskCardRequest("Merge selected outputs and preserve disagreements and sources."),
          tokens: mergeReservation,
          frozenInput,
          selectedRunIds: input.selectedRunIds,
          textFromRunIds: input.selectedRunIds,
        },
        {
          selected: entry.selected,
          binding: { bot: delegationBotBinding(entry.bot), model: entry.modelBinding },
          computer: entry.participant.executing.computer,
        },
      );
      await tx.comparison.update({
        where: { id: row.id },
        data: {
          mergeReserved: false,
          ...(!row.mergeReserved
            ? { budgetTokens: { increment: mergeReservation } }
            : mergeReservation > mergeHold
              ? { budgetTokens: { increment: mergeReservation - mergeHold } }
              : {}),
        },
      });
      return [runId];
    }, DELEGATION_ADMISSION_TRANSACTION),
  );
  await wake(deps, runIds);
  return readComparison(deps.prisma, scope, input.id);
}
