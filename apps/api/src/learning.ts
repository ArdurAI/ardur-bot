import { randomUUID } from "node:crypto";
import type { JobPublisher } from "@ardurbot/adapter-kit";
import type { BoardService, EncryptedSecretStore } from "@ardurbot/adapters";
import {
  allowInsightTool,
  createLearningApplyService,
  createLearningGrants,
  enqueueLearningReview,
  hydrateAgentSkills,
  InsightRuleRefusedError,
  learningMember,
  listLearningInsights,
  observeLearningRevision,
  proposalView,
  reviewerDestination,
  settleLearningInsight,
  skillDocumentContext,
} from "@ardurbot/adapters";
import type { Actor, SpaceLearningConfig } from "@ardurbot/contracts";
import {
  CuratorReportSchema,
  ProposalEvidenceSchema,
  ReviewExecutionSchema,
  type RuntimePin,
  RuntimePinSchema,
  type SetLearningReviewerInput,
  SpaceLearningConfigInput,
} from "@ardurbot/contracts";
import { learningJourney } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { IsolationError, Prisma } from "@ardurbot/db";
import { getLogger } from "@ardurbot/logging";
import type { MemoryService } from "@ardurbot/memory";
import { ORPCError } from "@orpc/server";
import { attachHermesSettingsSnapshot } from "./group-model-pin.js";
import { requireSpaceOwner } from "./memory-provider-config.js";

function learningProposalRowId(row: { id?: string; body?: unknown }) {
  if (typeof row.id === "string" && row.id.length > 0) return row.id;
  const body = row.body;
  if (body && typeof body === "object" && "id" in body && typeof body.id === "string") {
    return body.id;
  }
  return "";
}
export function createLearningService(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  memoryDocuments?: MemoryService;
  secrets?: EncryptedSecretStore;
  boardService?: BoardService;
}) {
  async function settings(actor: Actor): Promise<SpaceLearningConfig> {
    const member = await learningMember(deps.prisma, {
      spaceId: actor.spaceId,
      userId: actor.userId,
    });
    const row = await deps.prisma.spaceLearningConfig.findUnique({
      where: { spaceId: actor.spaceId },
    });
    const config = SpaceLearningConfigInput.parse(
      row
        ? {
            enabled: row.enabled,
            consolidationEnabled: row.consolidationEnabled,
            insightsEnabled: row.insightsEnabled,
            reviewerPin: row.reviewerPin,
            budgets: {
              botDailyTokens: row.botDailyTokens,
              spaceDailyTokens: row.spaceDailyTokens,
              maxProposals: row.maxProposals,
              timeoutMs: row.timeoutMs,
              maxOutputTokens: row.maxOutputTokens,
              maxOutputChars: row.maxOutputChars,
            },
          }
        : {},
    );
    return {
      ...config,
      insightsEnabled: config.insightsEnabled ?? true,
      canConfigure: member.role
        .split(",")
        .map((role) => role.trim())
        .includes("owner"),
      destination: await reviewerDestination(
        deps.prisma,
        { spaceId: actor.spaceId, userId: row?.configuredBy ?? actor.userId },
        config.reviewerPin,
      ),
    };
  }
  const identity = (actor: Actor) => ({ spaceId: actor.spaceId, userId: actor.userId });
  async function summary(actor: Actor, botId?: string) {
    await learningMember(deps.prisma, { spaceId: actor.spaceId, userId: actor.userId }, botId);
    const where = { spaceId: actor.spaceId, userId: actor.userId, ...(botId ? { botId } : {}) };
    const [pendingCount, appliedThisWeek, insights] = await Promise.all([
      deps.prisma.learningProposal.count({
        where: { ...where, status: "pending", expiresAt: { gt: new Date() } },
      }),
      deps.prisma.learningProposal.count({
        where: {
          ...where,
          status: "applied",
          appliedAt: { gte: new Date(Date.now() - 7 * 86400000) },
        },
      }),
      listLearningInsights(deps.prisma, identity(actor), botId),
    ]);
    return { pendingCount, appliedThisWeek, insightCount: insights.length };
  }
  /**
   * Board items carry a filing outcome. A pending close stays visible until it finishes, and says
   * it could not be closed once its notice was sent.
   */
  async function withBoardOutcomes(spaceId: string, proposals: ReturnType<typeof proposalView>[]) {
    const ids = proposals
      .filter((proposal) => proposal.type === "board-item")
      .map((proposal) => proposal.id);
    if (!ids.length) return proposals;
    const filings = await deps.prisma.botBoardFiling.findMany({
      where: { spaceId, learningProposalId: { in: ids } },
      select: {
        learningProposalId: true,
        closedAt: true,
        outcome: true,
        closePending: true,
        closeNoticeAt: true,
      },
    });
    const byProposal = new Map(filings.map((filing) => [filing.learningProposalId, filing]));
    return proposals.map((proposal) => {
      const filing = byProposal.get(proposal.id);
      const boardClosing = Boolean(filing?.closePending);
      const closing = boardClosing
        ? { boardClosing: true, ...(filing?.closeNoticeAt ? { boardCloseFailed: true } : {}) }
        : {};
      if (!(proposal.status === "applied" && proposal.appliedBoardItem))
        return boardClosing ? { ...proposal, ...closing } : proposal;
      const outcome: "completed" | "closed" | "closed-other" | null =
        filing?.outcome === "completed" ||
        filing?.outcome === "closed" ||
        filing?.outcome === "closed-other"
          ? filing.outcome
          : null;
      const closeReason = proposal.appliedBoardItem?.closeReason?.trim() || null;
      return {
        ...proposal,
        ...closing,
        boardOutcome: {
          closedAt: filing?.closedAt?.toISOString() ?? null,
          outcome,
          closeReason: outcome === "closed-other" || outcome === "closed" ? closeReason : null,
        },
      };
    });
  }
  const grants = createLearningGrants(deps.prisma);
  const apply = () => {
    if (!deps.secrets) throw new Error("Learning changes are unavailable.");
    return createLearningApplyService({ ...deps, secretStore: deps.secrets });
  };
  async function observation(actor: Actor, documentId: string, revision: number) {
    await learningMember(deps.prisma, identity(actor));
    if (!deps.memoryDocuments) throw new Error("Document storage is unavailable.");
    const history = await deps.memoryDocuments.history(
      documentId,
      { cursor: revision + 1, limit: 1 },
      skillDocumentContext(identity(actor)),
    );
    const selected = history.items.find((r) => r.revision === revision);
    if (!selected) throw new IsolationError();
    return observeLearningRevision(deps.prisma, selected);
  }
  async function journeyData(actor: Actor, botId?: string) {
    await learningMember(deps.prisma, identity(actor), botId);
    const bundle = await deps.memoryDocuments?.exportBundle(skillDocumentContext(identity(actor)));
    const revisions = (bundle?.documents ?? [])
      .flatMap((d) => d.revisions)
      .filter((r) => !botId || (r.scopeKey.kind === "bot" && r.scopeKey.botId === botId));
    const audits = await deps.prisma.learningAudit.findMany({
      where: { ...identity(actor), ...(botId ? { scopeKey: `bot:${botId}` } : {}) },
      orderBy: { createdAt: "desc" },
    });
    return { entries: learningJourney(revisions, audits), revisions };
  }
  async function journey(actor: Actor, botId?: string) {
    return (await journeyData(actor, botId)).entries;
  }
  async function exportLearning(actor: Actor, botId: string) {
    const { entries, revisions } = await journeyData(actor, botId);
    const ids = new Set(entries.flatMap((e) => (e.revisionId ? [e.revisionId] : [])));
    const observations = [];
    for (const revision of revisions.filter((r) => ids.has(`${r.documentId}:${r.revision}`)))
      observations.push(await observeLearningRevision(deps.prisma, revision));
    return { journey: entries, observations };
  }
  return {
    observation,
    journey,
    exportLearning,
    async proposal(actor: Actor, proposalId: string) {
      await learningMember(deps.prisma, identity(actor));
      const row = await deps.prisma.learningProposal.findFirst({
        where: { id: proposalId, ...identity(actor) },
      });
      if (!row) throw new IsolationError();
      await learningMember(deps.prisma, identity(actor), row.botId);
      const proposal = proposalView(row);
      if (proposal.status === "pending" && new Date(proposal.expiresAt) <= new Date())
        proposal.status = "expired";
      return (await withBoardOutcomes(actor.spaceId, [proposal]))[0]!;
    },
    assertBot: (actor: Actor, botId: string) => learningMember(deps.prisma, identity(actor), botId),
    async curator(actor: Actor) {
      await requireSpaceOwner(deps.prisma, actor);
      const [reports, learned] = await Promise.all([
        deps.prisma.learningCuratorRun.findMany({
          where: { spaceId: actor.spaceId },
          orderBy: { startedAt: "desc" },
          take: 20,
        }),
        deps.prisma.agentSkill.findMany({
          where: { ...identity(actor), origin: "learned" },
        }),
      ]);
      // A deleted skill keeps its row. Only its document says that it is gone.
      const skills = deps.memoryDocuments
        ? await hydrateAgentSkills(deps.prisma, deps.memoryDocuments, identity(actor), learned)
        : learned;
      return {
        reports: reports.map((r) =>
          CuratorReportSchema.parse({
            ...r,
            startedAt: r.startedAt.toISOString(),
            completedAt: r.completedAt?.toISOString() ?? null,
          }),
        ),
        skills: skills.map(({ id, name, staleAt, lifecycleTag }) => ({
          id,
          name,
          lifecycleTag,
          staleAt: staleAt?.toISOString() ?? null,
        })),
      };
    },
    async curate(actor: Actor) {
      await requireSpaceOwner(deps.prisma, actor);
      if (
        !(await deps.prisma.spaceLearningConfig.findUnique({ where: { spaceId: actor.spaceId } }))
      )
        await deps.prisma.spaceLearningConfig.create({
          data: { spaceId: actor.spaceId, configuredBy: actor.userId },
        });
      await deps.jobs.enqueue({
        name: "learning.curate",
        payload: { spaceId: actor.spaceId, requestedBy: actor.userId, requestId: randomUUID() },
        replaceKey: `learning.curate:${actor.spaceId}`,
      });
      return { ok: true as const };
    },
    async skillCare(
      actor: Actor,
      skillId: string,
      lifecycleTag: "normal" | "recovery" | "troubleshooting",
    ) {
      await learningMember(deps.prisma, identity(actor));
      const updated = await deps.prisma.agentSkill.updateMany({
        where: { id: skillId, ...identity(actor), origin: "learned" },
        data: { lifecycleTag, staleAt: null },
      });
      if (updated.count !== 1) throw new IsolationError();
      return { ok: true as const };
    },
    summary,
    settings,
    grants: (actor: Actor) => grants.list({ spaceId: actor.spaceId, userId: actor.userId }),
    createGrant: (actor: Actor, input: Parameters<typeof grants.create>[1]) =>
      grants.create(identity(actor), input),
    revokeGrant: (actor: Actor, id: string) => grants.revoke(identity(actor), id),
    declineGrant: (actor: Actor, input: Parameters<typeof grants.decline>[1]) =>
      grants.decline(identity(actor), input),
    approve: (...args: Parameters<ReturnType<typeof createLearningApplyService>["approve"]>) =>
      apply().approve(args[0], identity(args[1] as Actor), args[2]),
    reject: (...args: Parameters<ReturnType<typeof createLearningApplyService>["reject"]>) =>
      apply().reject(args[0], identity(args[1] as Actor), args[2]),
    edit: (...args: Parameters<ReturnType<typeof createLearningApplyService>["edit"]>) =>
      apply().edit(args[0], identity(args[1] as Actor), args[2]),
    revert: (...args: Parameters<ReturnType<typeof createLearningApplyService>["revert"]>) =>
      apply().revert(args[0], identity(args[1] as Actor)),
    async evidence(actor: Actor, proposalId: string, evidenceId: string) {
      await learningMember(deps.prisma, { spaceId: actor.spaceId, userId: actor.userId });
      const row = await deps.prisma.learningProposal.findFirst({
        where: { id: proposalId, spaceId: actor.spaceId, userId: actor.userId },
      });
      if (!row || !proposalView(row).evidenceIds.includes(evidenceId)) throw new IsolationError();
      const source = await deps.prisma.thread.findFirst({
        where: {
          id: row.threadId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          historyCompactionGeneration: row.historyGeneration,
        },
      });
      const evidence =
        source &&
        (await deps.prisma.proposalEvidence.findFirst({
          where: {
            id: evidenceId,
            spaceId: actor.spaceId,
            userId: actor.userId,
            threadId: row.threadId,
            historyGeneration: row.historyGeneration,
          },
        }));
      if (!evidence) throw new IsolationError();
      return ProposalEvidenceSchema.parse(evidence.body);
    },
    async setReviewer(actor: Actor, target: SetLearningReviewerInput) {
      await requireSpaceOwner(deps.prisma, actor);
      return deps.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${actor.spaceId} FOR UPDATE`;
        const config = await tx.spaceLearningConfig.findUnique({
          where: { spaceId: actor.spaceId },
        });
        const storedPin = config?.reviewerPin ? RuntimePinSchema.parse(config.reviewerPin) : null;
        const savedRevision = storedPin?.revision ?? 0;
        const storedHermesConfig =
          storedPin?.runtimeKind === "hermes" ? (storedPin.runtimeConfig ?? null) : null;
        const selected = attachHermesSettingsSnapshot(target.pin, storedHermesConfig);
        if (!selected) {
          throw new ORPCError("BAD_REQUEST", { message: "Choose a reviewer." });
        }

        const sameChoice =
          storedPin?.provider === selected.provider &&
          storedPin.modelId === selected.modelId &&
          storedPin.credentialId === selected.credentialId &&
          storedPin.effort === selected.effort &&
          storedPin.runtimeKind === selected.runtimeKind &&
          storedPin.runtimeConfigHash === selected.runtimeConfigHash;

        if (sameChoice) {
          return settings(actor);
        }

        if (savedRevision !== target.expectedRevision) {
          throw new ORPCError("CONFLICT", {
            message: "The reviewer was changed in another window.",
          });
        }

        if (savedRevision >= 2_147_483_647) {
          throw new ORPCError("CONFLICT", {
            message: "This member's model revision cannot advance.",
          });
        }

        const revision = savedRevision + 1;
        const nextPin = RuntimePinSchema.parse({ ...selected, revision });
        const data = {
          enabled: config?.enabled ?? false,
          consolidationEnabled: config?.consolidationEnabled ?? false,
          insightsEnabled: config?.insightsEnabled ?? true,
          reviewerPin: nextPin,
          configuredBy: actor.userId,
        };
        await tx.spaceLearningConfig.upsert({
          where: { spaceId: actor.spaceId },
          create: { spaceId: actor.spaceId, ...data },
          update: data,
        });
        return settings(actor);
      });
    },

    async configure(
      actor: Actor,
      input: unknown,
      validateModelPin?: (
        pin: RuntimePin,
        options: { placeholderEffort: boolean },
      ) => Promise<Omit<RuntimePin, "revision">>,
    ) {
      await requireSpaceOwner(deps.prisma, actor);
      const config = SpaceLearningConfigInput.parse(input);

      const refreshInsights = await deps.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${actor.spaceId} FOR UPDATE`;
        const previous = await tx.spaceLearningConfig.findUnique({
          where: { spaceId: actor.spaceId },
        });

        const storedPin = previous?.reviewerPin
          ? RuntimePinSchema.parse(previous.reviewerPin)
          : null;
        let pin = config.enabled
          ? await reviewerDestination(deps.prisma, actor, config.reviewerPin)
          : config.reviewerPin;

        // A missing pin, including the schema default, never clears a reviewer another window saved.
        if (pin == null) {
          pin = storedPin;
        } else if (storedPin && pin.revision <= storedPin.revision) {
          pin = storedPin;
        } else if (validateModelPin) {
          // Until a reviewer is saved, the pin is the default destination, whose effort
          // nobody chose. A model that does not offer it must not block the setting.
          const validated = await validateModelPin(pin, {
            placeholderEffort: storedPin === null && pin.revision === 0,
          });
          pin = RuntimePinSchema.parse({ ...validated, revision: pin.revision });
        }

        if (config.enabled && !previous?.enabled) {
          if (!pin?.provider || !pin.modelId || !pin.credentialId) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Connect a model, then choose it as the reviewer.",
            });
          }
        }

        const insights =
          config.insightsEnabled === undefined
            ? (previous?.insightsEnabled ?? true)
            : config.insightsEnabled;

        const data = {
          enabled: config.enabled,
          consolidationEnabled: config.consolidationEnabled,
          insightsEnabled: insights,
          ...(pin !== undefined ? { reviewerPin: pin ? pin : Prisma.DbNull } : {}),
          configuredBy: actor.userId,
          ...config.budgets,
        };

        const storedPinForCompare = previous?.reviewerPin
          ? RuntimePinSchema.parse(previous.reviewerPin)
          : null;
        const newPinForCompare =
          data.reviewerPin === Prisma.DbNull ? null : (data.reviewerPin as RuntimePin | undefined);
        const samePin =
          data.reviewerPin === undefined ||
          (storedPinForCompare?.provider === newPinForCompare?.provider &&
            storedPinForCompare?.modelId === newPinForCompare?.modelId &&
            storedPinForCompare?.credentialId === newPinForCompare?.credentialId &&
            storedPinForCompare?.effort === newPinForCompare?.effort &&
            storedPinForCompare?.runtimeKind === newPinForCompare?.runtimeKind &&
            storedPinForCompare?.runtimeConfigHash === newPinForCompare?.runtimeConfigHash);

        const same =
          previous &&
          previous.enabled === data.enabled &&
          previous.consolidationEnabled === data.consolidationEnabled &&
          previous.insightsEnabled === data.insightsEnabled &&
          samePin &&
          previous.botDailyTokens === data.botDailyTokens &&
          previous.spaceDailyTokens === data.spaceDailyTokens &&
          previous.maxProposals === data.maxProposals &&
          previous.timeoutMs === data.timeoutMs &&
          previous.maxOutputTokens === data.maxOutputTokens &&
          previous.maxOutputChars === data.maxOutputChars;

        if (same) return false;

        await tx.spaceLearningConfig.upsert({
          where: { spaceId: actor.spaceId },
          create: { spaceId: actor.spaceId, ...data },
          update: data,
        });

        return insights && previous?.insightsEnabled === false;
      });
      if (refreshInsights) {
        try {
          await deps.jobs.enqueue({
            name: "learning.insights",
            payload: { spaceId: actor.spaceId },
            replaceKey: `learning.insights:${actor.spaceId}`,
          });
        } catch (error) {
          getLogger().error("learning.insights enqueue error", error);
        }
      }
      return settings(actor);
    },
    async list(actor: Actor, botId?: string) {
      await learningMember(deps.prisma, { spaceId: actor.spaceId, userId: actor.userId }, botId);
      const where = { spaceId: actor.spaceId, userId: actor.userId, ...(botId ? { botId } : {}) };
      const [reviews, recent, pendingRows, counts] = await Promise.all([
        deps.prisma.reviewExecution.findMany({
          where: { ...where, completedAt: { not: null } },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        deps.prisma.learningProposal.findMany({ where, orderBy: { createdAt: "desc" }, take: 100 }),
        // The newest page can be decided items. Older pending items still have to be reviewable.
        deps.prisma.learningProposal.findMany({
          where: { ...where, status: "pending", expiresAt: { gt: new Date() } },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        summary(actor, botId),
      ]);
      const seen = new Set<string>();
      const proposals = [...recent, ...pendingRows].filter((row) => {
        const id = learningProposalRowId(row);
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      const bots = await deps.prisma.bot.findMany({
        where: { spaceId: actor.spaceId, userId: actor.userId },
        select: { id: true, name: true },
      });
      return {
        botNames: Object.fromEntries(bots.map((bot) => [bot.id, bot.name])),
        reviews: reviews.map((row) => ReviewExecutionSchema.parse(row)),
        proposals: await withBoardOutcomes(
          actor.spaceId,
          proposals.map((row) => {
            const proposal = proposalView(row);
            if (proposal.status === "pending" && new Date(proposal.expiresAt) <= new Date())
              proposal.status = "expired";
            return proposal;
          }),
        ),
        ...counts,
      };
    },
    async insights(actor: Actor, botId?: string) {
      await learningMember(deps.prisma, identity(actor), botId);
      return { insights: await listLearningInsights(deps.prisma, identity(actor), botId) };
    },
    async dismissInsight(actor: Actor, insightId: string) {
      await settleLearningInsight(deps.prisma, identity(actor), insightId, "dismissed");
      return { ok: true as const };
    },
    async actOnInsight(actor: Actor, insightId: string) {
      await settleLearningInsight(deps.prisma, identity(actor), insightId, "acted");
      return { ok: true as const };
    },
    /** The confirmed "Always allow": the server re-checks that the stored tool only reads. */
    async allowInsightTool(actor: Actor, insightId: string) {
      try {
        await allowInsightTool(deps.prisma, identity(actor), insightId);
      } catch (error) {
        if (error instanceof InsightRuleRefusedError) throw new ORPCError("FORBIDDEN");
        throw error;
      }
      return { ok: true as const };
    },
    async review(actor: Actor, runId: string) {
      const run = await deps.prisma.run.findFirst({
        where: { id: runId, spaceId: actor.spaceId, userId: actor.userId },
      });
      if (!run) throw new IsolationError();
      await enqueueLearningReview(deps, run.id);
      return { ok: true as const };
    },
  };
}
