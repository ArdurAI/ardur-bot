import type {
  Actor,
  Comparison,
  ComparisonParticipant,
  ComparisonResult,
} from "@ardurbot/contracts";
import {
  ComparisonParticipantSchema,
  ComparisonSchema,
  ComparisonSnapshotSchema,
  DELEGATION_LIMITS,
  MessageBlock,
  RuntimeInfoSchema,
} from "@ardurbot/contracts";
import { redactTaskValue } from "@ardurbot/core";
import type { Prisma, PrismaClient } from "./client.js";
import { scopedLookup } from "./scope.js";

type Scope = Pick<Actor, "spaceId" | "userId">;

/** The answers of a comparison use positions 0 to 3; its merge comes after them. */
export const COMPARISON_MERGE_POSITION = 4;

/** Results are projected from ordinary runs, delegations and usage; participant order is immutable. */
export async function readComparison(
  prisma: PrismaClient | Prisma.TransactionClient,
  scope: Scope,
  id: string,
): Promise<Comparison> {
  const row = await scopedLookup(
    prisma.comparison.findFirstOrThrow({
      where: { id, ...scope },
      include: { executions: { orderBy: { position: "asc" } } },
    }),
  );
  const runIds = row.executions.map((execution) => execution.runId);
  const [runs, messages, delegations, usage, artifacts, root] = await Promise.all([
    prisma.run.findMany({ where: { ...scope, id: { in: runIds } } }),
    prisma.message.findMany({
      where: { runId: { in: runIds }, thread: scope, role: "bot" },
      orderBy: { seq: "asc" },
    }),
    prisma.delegation.findMany({
      where: { ...scope, runId: { in: runIds }, status: { in: ["completed", "accepted"] } },
      select: { runId: true, result: true },
    }),
    prisma.usageRecord.findMany({
      where: { ...scope, runId: { in: runIds } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.artifact.findMany({ where: { ...scope, runId: { in: runIds } } }),
    prisma.delegationRoot.findFirstOrThrow({ where: { ...scope, rootTaskId: row.rootTaskId } }),
  ]);
  const result = (execution: (typeof row.executions)[number]): ComparisonResult => {
    const run = runs.find((run) => run.id === execution.runId);
    const ownMessages = messages.filter((message) => message.runId === execution.runId);
    const parsed = ownMessages.map((message) => ({
      ...message,
      blocks: MessageBlock.array().parse(message.blocks),
    }));
    const approvals = parsed.flatMap((message) =>
      message.blocks.flatMap((block) =>
        block.kind === "ask" && block.status === "pending"
          ? [{ messageId: message.id, block }]
          : [],
      ),
    );
    const outputs = parsed.filter((message) =>
      message.blocks.some((block) => block.kind === "text"),
    );
    // A delegated run answers through its delegation and writes no chat message of its own.
    const output =
      outputs
        .flatMap((message) =>
          message.blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])),
        )
        .join("\n\n") ||
      (delegations.find((delegation) => delegation.runId === execution.runId)?.result ?? "");
    const spent = usage.filter((item) => item.runId === execution.runId);
    const info = RuntimeInfoSchema.safeParse(run?.runtimeInfo);
    const status: ComparisonResult["status"] = !run
      ? "incomplete"
      : run.status === "waiting_input"
        ? "waiting-approval"
        : run.status === "completed"
          ? output
            ? "completed"
            : "incomplete"
          : run.status === "failed"
            ? "failed"
            : run.status === "cancelled"
              ? "cancelled"
              : run.status === "running"
                ? "running"
                : run.status === "queued" || run.status === "leased"
                  ? "queued"
                  : "incomplete";
    return {
      botId: execution.botId,
      runId: execution.runId,
      delegationId: execution.delegationId,
      status,
      output,
      outputMessageIds: outputs.map((message) => message.id),
      outputArtifactIds: artifacts
        .filter((item) => item.runId === execution.runId)
        .map((item) => item.id),
      citations: [...new Set(output.match(/https?:\/\/[^\s<>"\])]+/gu) ?? [])],
      usage: {
        inputTokens: spent.reduce((n, item) => n + item.inputTokens, 0),
        outputTokens: spent.reduce((n, item) => n + item.outputTokens, 0),
        reported: spent.length > 0,
        costs: spent.flatMap((item) =>
          item.cost !== null && item.pricingProvenance
            ? [
                {
                  amount: item.cost,
                  provenance: redactTaskValue(JSON.stringify(item.pricingProvenance)),
                },
              ]
            : [],
        ),
      },
      durationMs: run?.startedAt
        ? Math.max(0, (run.completedAt ?? new Date()).getTime() - run.startedAt.getTime())
        : null,
      startedAt: run?.startedAt?.toISOString() ?? null,
      completedAt: run?.completedAt?.toISOString() ?? null,
      failure: run?.error ? redactTaskValue(run.error) : null,
      provenance: {
        reportedModel: info.success ? (info.data.reportedModel ?? null) : null,
        reportedModelVersion: info.success ? (info.data.reportedModelVersion ?? null) : null,
        effortAttested: info.success ? info.data.effortAttested : undefined,
        effortAttestationReason: info.success ? info.data.effortAttestationReason : undefined,
        memoryRead: false,
        memoryDiffered: false,
        ambientHistory: false,
        toolsRestricted: true,
      },
      approvals,
    };
  };
  const participants = ComparisonParticipantSchema.array().parse(row.participants);
  const results = row.executions
    .filter((execution) => execution.position < participants.length)
    .map(result);
  const merged = row.executions.find(
    (execution) => execution.position === COMPARISON_MERGE_POSITION,
  );
  const done =
    results.length === participants.length &&
    results.every((item) =>
      ["completed", "failed", "cancelled", "incomplete"].includes(item.status),
    );
  return ComparisonSchema.parse({
    id: row.id,
    spaceId: row.spaceId,
    requesterUserId: row.userId,
    coordinatorBotId: row.coordinatorBotId,
    rootTaskId: row.rootTaskId,
    snapshot: ComparisonSnapshotSchema.parse(row.snapshot),
    participants,
    results,
    budget: {
      tokens: row.budgetTokens,
      perRunTokens: DELEGATION_LIMITS.reservationTokens,
      mergeReserved: row.mergeReserved,
      deadlineAt: root.deadlineAt.toISOString(),
    },
    status: done
      ? results.every((item) => item.status === "completed")
        ? "completed"
        : "incomplete"
      : "running",
    merge: merged
      ? {
          participant: ComparisonParticipantSchema.parse(merged.participant),
          selectedRunIds: merged.selectedRunIds,
          result: result(merged),
        }
      : null,
    createdAt: row.createdAt.toISOString(),
  });
}

export async function listComparisons(prisma: PrismaClient, scope: Scope) {
  const rows = await prisma.comparison.findMany({
    where: scope,
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { id: true },
  });
  return Promise.all(rows.map((row) => readComparison(prisma, scope, row.id)));
}

export function comparisonMergeInput(
  selected: ComparisonResult[],
  participants: ComparisonParticipant[],
) {
  // Two bots may share a name. A number keeps their answers apart for the reader.
  const sourceName = (participant: ComparisonParticipant) => {
    const sameName = participants.filter((item) => item.name === participant.name);
    return sameName.length > 1
      ? `${participant.name} (${sameName.indexOf(participant) + 1})`
      : participant.name;
  };
  return {
    instruction:
      "Merge only these selected outputs. Preserve sources, uncertainty and disagreements explicitly; do not rank the sources or invent agreement. Refer to a source by its bot name, never by an id.",
    // The model reads this. It gets the bot and model names, not the records behind them.
    sources: selected.map((result) => {
      const participant = participants.find((item) => item.botId === result.botId)!;
      return {
        bot: sourceName(participant),
        model: participant.executing.pin.modelId,
        outputMessageIds: result.outputMessageIds,
        outputArtifactIds: result.outputArtifactIds,
        output: result.output,
        citations: result.citations,
        provenance: result.provenance,
      };
    }),
  };
}
