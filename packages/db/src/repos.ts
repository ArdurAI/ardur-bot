import { randomUUID } from "node:crypto";
import type {
  Actor,
  Bot,
  BotSection,
  MessageBlock,
  NewBotLocation,
  SpaceBot,
} from "@ardurbot/contracts";
import {
  BOT_COLORS,
  ComputerConnectionSettingsSchema,
  computerExecutionKind,
  computerKindFacts,
  defaultNewBotLocation,
  IsolatedComputerUnavailableError,
  NewBotHostUnavailableError,
  NewBotTeamLocationConflictError,
  newBotSandboxAvailable,
  newBotTeamLocation,
  newBotTeamLocationConflict,
  RuntimeKindSchema,
  recommendedContainer,
} from "@ardurbot/contracts";
import type { HistoricalHermesRuntimeConfig } from "@ardurbot/contracts/runtime-config";
import { userVisibleMessages } from "@ardurbot/core";
import { decodeHistoricalHermesRuntimeConfig } from "@ardurbot/core/runtime-config";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import type { ComputerMode } from "./computers.js";
import { ensureComputerRecord, newSharingComputerKind, parseComputerMode } from "./computers.js";
import { DELEGATION_ADMISSION_TRANSACTION } from "./delegation.js";
import { createThreadMessageInTransaction } from "./messages.js";
import { BotSectionNameConflictError, IsolationError } from "./scope.js";
import { lockSpaceForContentCreation } from "./spaces.js";
import { activeRunSelection, previewFromMessage } from "./thread-listing.js";
import { withTransactionRetry } from "./transaction-retry.js";

/** Read the owned, active bot using the same rule as thread access. */
export async function getOwnedBot(
  prisma: Pick<Prisma.TransactionClient, "bot">,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  options: { includeArchived?: boolean } = {},
) {
  const bot = await prisma.bot.findFirst({
    where: {
      id: botId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      ...(options.includeArchived ? {} : { archivedAt: null }),
    },
    include: { thread: true, computer: true },
  });
  if (!bot) throw new IsolationError();
  return bot;
}

/** Newest messages loaded for sidebar preview; enough to skip a short peer-run tail. */
const SIDEBAR_PREVIEW_MESSAGE_WINDOW = 16;

type ListedMessage = {
  seq: number;
  runId: string | null;
  blocks: unknown;
  origin: string;
  createdAt: Date;
};

/**
 * What a list shows for each bot: the text and time of the newest message its owner can see.
 * Traffic between bots does not count. Every list uses this, so a bot looks the same in all of
 * them. The runs of the messages already loaded are looked up once for all bots.
 */
async function newestVisibleMessages(
  prisma: PrismaClient,
  bots: Array<{ thread: { id: string; messages: ListedMessage[] } | null }>,
) {
  const peerRunIds = new Set<string>();
  // Remembers ordinary runs too, so none is looked up twice.
  const checkedRunIds = new Set<string>();
  const checkRuns = async (messages: ListedMessage[]) => {
    const runIds = [
      ...new Set(messages.flatMap((message) => (message.runId ? [message.runId] : []))),
    ].filter((runId) => !checkedRunIds.has(runId));
    if (!runIds.length) return;
    const peers = await prisma.run.findMany({
      where: { id: { in: runIds }, trigger: "bot_message" },
      select: { id: true },
    });
    for (const run of peers) peerRunIds.add(run.id);
    for (const runId of runIds) checkedRunIds.add(runId);
  };
  await checkRuns(bots.flatMap((bot) => bot.thread?.messages ?? []));
  return async (bot: (typeof bots)[number]) => {
    let messages = bot.thread?.messages ?? [];
    let preview = "";
    let lastMessageAt: Date | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      await checkRuns(messages);
      const visible = userVisibleMessages(
        messages.map((message) => ({
          ...message,
          blocks: message.blocks as MessageBlock[],
          runId: message.runId ?? undefined,
        })),
        { knownPeerRunIds: peerRunIds, includeDelegatedReplyText: false },
      );
      preview = previewFromMessage(visible[0]);
      lastMessageAt ??= visible[0]?.createdAt ?? null;
      const oldest = messages.at(-1);
      if (preview || !oldest || !bot.thread || attempt === 4) break;
      messages = await prisma.message.findMany({
        where: { threadId: bot.thread.id, seq: { lt: oldest.seq } },
        orderBy: { seq: "desc" },
        take: SIDEBAR_PREVIEW_MESSAGE_WINDOW,
      });
      if (messages.length === 0) break;
    }
    return { preview, lastMessageAt };
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

function isSpawnKeyConflict(error: unknown): boolean {
  if (!isUniqueViolation(error)) return false;
  const target = (error as { meta?: { target?: string[] | string } }).meta?.target;
  if (target == null) return true;
  const fields = Array.isArray(target) ? target : [target];
  return fields.some((field) => field === "spawnKey" || field.includes("spawnKey"));
}

function mapBot(
  bot: {
    id: string;
    spaceId: string;
    name: string;
    title: string;
    description: string;
    instructions: string;
    color: string;
    notifyOnFinish: boolean;
    concurrentRuns?: number | null;
    pinned: boolean;
    sectionId: string | null;
    archivedAt: Date | null;
    parentBotId: string | null;
    memoryScope: string | null;
    createdAt: Date;
    updatedAt: Date;
    thread: { id: string; unread: boolean } | null;
    computer: { scope: string } | null;
    voiceId?: string | null;
    autoSpeak?: boolean;
    modelCredentialId?: string | null;
    modelPinRevision?: number;
    runtimeKind?: string;
    runtimeConfig?: unknown;
    runtimeExperimental?: boolean;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: string | null;
    teamChatAmbientEnabled?: boolean;
    teamChatRules?: string;
    webhookSecretId?: string | null;
    spawnKey?: string | null;
  },
  preview = "",
  status = "idle",
  groupModelOverrideCount = 0,
  lastMessageAt?: Date | null,
): Bot {
  if (!bot.thread) {
    throw new IsolationError("Bot is missing its thread");
  }
  return {
    id: bot.id,
    spaceId: bot.spaceId,
    name: bot.name,
    title: bot.title,
    description: bot.description,
    instructions: bot.instructions,
    color: bot.color,
    notifyOnFinish: bot.notifyOnFinish,
    concurrentRuns: bot.concurrentRuns ?? null,
    pinned: bot.pinned,
    sectionId: bot.sectionId,
    archivedAt: bot.archivedAt?.toISOString() ?? null,
    unread: bot.thread.unread,
    parentBotId: bot.parentBotId,
    memoryScope: bot.memoryScope as "isolated" | "shared" | null,
    threadId: bot.thread.id,
    preview,
    lastMessageAt: lastMessageAt === undefined ? undefined : (lastMessageAt?.toISOString() ?? null),
    status,
    computerMode: bot.computer ? parseComputerMode(bot.computer.scope) : "team",
    createdAt: bot.createdAt.toISOString(),
    updatedAt: bot.updatedAt.toISOString(),
    voiceId: bot.voiceId ?? null,
    autoSpeak: bot.autoSpeak ?? false,
    modelProvider: bot.modelProvider ?? null,
    modelId: bot.modelId ?? null,
    thinkingLevel: (bot.thinkingLevel as Bot["thinkingLevel"]) ?? null,
    modelCredentialId: bot.modelCredentialId ?? null,
    modelPinRevision: bot.modelPinRevision ?? 0,
    ...(groupModelOverrideCount > 0 ? { groupModelOverrideCount } : {}),
    runtimeKind: RuntimeKindSchema.parse(bot.runtimeKind ?? "pi"),
    runtimeConfig:
      bot.runtimeConfig == null || bot.runtimeConfig === Prisma.DbNull
        ? null
        : decodeHistoricalHermesRuntimeConfig(bot.runtimeConfig),
    runtimeExperimental: bot.runtimeExperimental ?? false,
    teamChatAmbientEnabled: bot.teamChatAmbientEnabled ?? false,
    teamChatRules: bot.teamChatRules ?? "",
    webhookConfigured: Boolean(bot.webhookSecretId),
    spawnKey: bot.spawnKey ?? null,
  };
}

export function createRepos(
  prisma: PrismaClient,
  options?: { hostAvailable?: (actor: Actor) => Promise<boolean>; sandboxProvider: string },
) {
  function deploymentProvider() {
    if (!options?.sandboxProvider)
      throw new Error("Creating a computer requires a resolved sandbox provider.");
    return options.sandboxProvider;
  }

  async function listBotSectionsForSpaces(
    actor: Actor,
    spaceIds: string[],
  ): Promise<Array<BotSection & { spaceId: string }>> {
    if (spaceIds.length === 0) return [];
    const sections = await prisma.botSection.findMany({
      where: { spaceId: { in: spaceIds }, userId: actor.userId },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    });
    return sections.map((section) => ({
      id: section.id,
      spaceId: section.spaceId,
      name: section.name,
      position: section.position,
      createdAt: section.createdAt.toISOString(),
      updatedAt: section.updatedAt.toISOString(),
    }));
  }

  async function listSpaceBotsForSpaces(actor: Actor, spaceIds: string[]): Promise<SpaceBot[]> {
    if (spaceIds.length === 0) return [];
    const bots = await prisma.bot.findMany({
      where: {
        spaceId: { in: spaceIds },
        userId: actor.userId,
        archivedAt: null,
      },
      select: {
        id: true,
        spaceId: true,
        name: true,
        title: true,
        color: true,
        notifyOnFinish: true,
        pinned: true,
        sectionId: true,
        updatedAt: true,
        parentBotId: true,
        thread: {
          select: {
            id: true,
            unread: true,
            messages: {
              orderBy: { seq: "desc" },
              take: SIDEBAR_PREVIEW_MESSAGE_WINDOW,
              select: { seq: true, runId: true, blocks: true, origin: true, createdAt: true },
            },
          },
        },
        runs: activeRunSelection,
      },
      orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
    });
    const newest = await newestVisibleMessages(prisma, bots);
    return Promise.all(
      bots.map(async (bot) => {
        if (!bot.thread) throw new IsolationError("Bot is missing its thread");
        const { preview, lastMessageAt } = await newest(bot);
        return {
          id: bot.id,
          spaceId: bot.spaceId,
          name: bot.name,
          title: bot.title,
          color: bot.color,
          notifyOnFinish: bot.notifyOnFinish,
          pinned: bot.pinned,
          sectionId: bot.sectionId,
          unread: bot.thread.unread,
          parentBotId: bot.parentBotId,
          preview,
          lastMessageAt: lastMessageAt?.toISOString() ?? null,
          status: bot.runs[0]?.status ?? "idle",
          updatedAt: bot.updatedAt.toISOString(),
        };
      }),
    );
  }

  return {
    async listBotSections(actor: Actor): Promise<BotSection[]> {
      return listBotSectionsForSpaces(actor, [actor.spaceId]);
    },

    listBotSectionsForSpaces,

    async createBotSection(
      actor: Actor,
      input: { botId?: string; groupId?: string; name: string },
    ) {
      const { name } = input;
      return prisma.$transaction(async (tx) => {
        const target = input.botId
          ? await tx.bot.findFirst({
              where: {
                id: input.botId,
                spaceId: actor.spaceId,
                userId: actor.userId,
                archivedAt: null,
              },
              select: { id: true },
            })
          : await tx.chatGroup.findFirst({
              where: {
                id: input.groupId,
                spaceId: actor.spaceId,
                userId: actor.userId,
                archivedAt: null,
              },
              select: { id: true },
            });
        if (!target) throw new IsolationError();

        const aggregate = await tx.botSection.aggregate({
          where: { spaceId: actor.spaceId, userId: actor.userId },
          _max: { position: true },
        });
        await tx.botSection.createMany({
          data: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            name,
            position: (aggregate._max.position ?? -1) + 1,
          },
          skipDuplicates: true,
        });
        const section = await tx.botSection.findUniqueOrThrow({
          where: {
            spaceId_userId_name: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              name,
            },
          },
        });
        if (input.botId) {
          await tx.bot.update({ where: { id: target.id }, data: { sectionId: section.id } });
        } else {
          await tx.chatGroup.update({
            where: { id: target.id },
            data: { sectionId: section.id },
          });
        }
        return {
          id: section.id,
          name: section.name,
          position: section.position,
          createdAt: section.createdAt.toISOString(),
          updatedAt: section.updatedAt.toISOString(),
        } satisfies BotSection;
      });
    },

    async updateBotSection(actor: Actor, input: { sectionId: string; name: string }) {
      const existing = await prisma.botSection.findFirst({
        where: {
          id: input.sectionId,
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
      });
      if (!existing) throw new IsolationError();
      if (existing.name === input.name) {
        return {
          id: existing.id,
          name: existing.name,
          position: existing.position,
          createdAt: existing.createdAt.toISOString(),
          updatedAt: existing.updatedAt.toISOString(),
        } satisfies BotSection;
      }
      try {
        const section = await prisma.botSection.update({
          where: { id: existing.id },
          data: { name: input.name },
        });
        return {
          id: section.id,
          name: section.name,
          position: section.position,
          createdAt: section.createdAt.toISOString(),
          updatedAt: section.updatedAt.toISOString(),
        } satisfies BotSection;
      } catch (error) {
        if (isUniqueViolation(error)) throw new BotSectionNameConflictError();
        throw error;
      }
    },

    async listBots(actor: Actor, options: { archived?: boolean } = {}): Promise<Bot[]> {
      const bots = await prisma.bot.findMany({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: options.archived ? { not: null } : null,
        },
        include: {
          thread: {
            include: {
              messages: { orderBy: { seq: "desc" }, take: SIDEBAR_PREVIEW_MESSAGE_WINDOW },
            },
          },
          runs: activeRunSelection,
          computer: { select: { scope: true } },
        },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      });
      const newest = await newestVisibleMessages(prisma, bots);
      const groupedOverrides =
        bots.length && prisma.chatGroupMember?.groupBy
          ? await prisma.chatGroupMember.groupBy({
              by: ["botId"],
              where: {
                botId: { in: bots.map((bot) => bot.id) },
                runtimePin: { not: Prisma.DbNull },
                group: { userId: actor.userId, spaceId: actor.spaceId, archivedAt: null },
              },
              _count: { _all: true },
            })
          : [];
      const overrideCounts = new Map(groupedOverrides.map((row) => [row.botId, row._count._all]));
      return Promise.all(
        bots.map(async (bot) => {
          const { preview, lastMessageAt } = await newest(bot);
          return mapBot(
            bot,
            preview,
            bot.runs[0]?.status ?? "idle",
            overrideCounts.get(bot.id) ?? 0,
            lastMessageAt,
          );
        }),
      );
    },

    listSpaceBotsForSpaces,

    async getBot(actor: Actor, botId: string, options: { includeArchived?: boolean } = {}) {
      return getOwnedBot(prisma, actor, botId, options);
    },

    async createBot(
      actor: Actor,
      input: {
        name: string;
        title: string;
        description: string;
        instructions: string;
        notifyOnFinish: boolean;
        color?: string;
        parentBotId?: string | null;
        computerMode?: ComputerMode;
        computerLocation?: NewBotLocation;
        isolatedComputer?: { connectionId: string | null };
        spawnKey?: string;
        /** Runs in the same transaction before any bot row is read or written. */
        beforeCreate?: (tx: Prisma.TransactionClient) => Promise<void>;
        onCreated?: (
          tx: Prisma.TransactionClient,
          botId: string,
          threadId: string,
        ) => Promise<void>;
        modelProvider?: string | null;
        modelId?: string | null;
        thinkingLevel?: string | null;
        modelCredentialId?: string | null;
        modelPinRevision?: number;
        runtimeKind?: string;
        runtimeConfig?: HistoricalHermesRuntimeConfig | null;
        runtimeExperimental?: boolean;
        initialMessage?: {
          role: "user" | "bot" | "system";
          blocks: MessageBlock[];
          runId?: string;
        };
      },
    ): Promise<Bot> {
      const provider = deploymentProvider();
      let color = input.color;
      if (color === undefined) {
        const count = await prisma.bot.count({
          where: { spaceId: actor.spaceId, userId: actor.userId },
        });
        color = BOT_COLORS[count % BOT_COLORS.length] ?? BOT_COLORS[0];
      }
      let modelProvider = input.modelProvider ?? null;
      let modelId = input.modelId ?? null;
      let thinkingLevel = input.thinkingLevel ?? null;
      let modelCredentialId = input.modelCredentialId ?? null;
      let modelPinRevision = input.modelPinRevision ?? 0;
      let runtimeKind = input.runtimeKind ?? "pi";
      let runtimeConfig = input.runtimeConfig ?? null;
      let runtimeExperimental = input.runtimeExperimental ?? false;
      if (input.parentBotId) {
        const parent = await prisma.bot.findFirst({
          where: {
            id: input.parentBotId,
            spaceId: actor.spaceId,
            userId: actor.userId,
          },
        });
        if (!parent) throw new IsolationError();
        if (!modelId) {
          runtimeKind = parent.runtimeKind ?? "pi";
          runtimeConfig =
            parent.runtimeConfig == null
              ? null
              : decodeHistoricalHermesRuntimeConfig(parent.runtimeConfig);
          runtimeExperimental = parent.runtimeExperimental ?? false;
          modelProvider = parent.modelProvider ?? null;
          modelCredentialId = parent.modelCredentialId ?? null;
          modelPinRevision = parent.modelPinRevision ?? 0;
          modelId = parent.modelId ?? null;
        }
        if (thinkingLevel == null) thinkingLevel = parent.thinkingLevel ?? null;
      }
      const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
      const hostAvailable = Boolean(
        actor.isDeploymentOwner &&
          settings?.ownerUserId === actor.userId &&
          (await options?.hostAvailable?.(actor)),
      );
      const delegatedCreation = Boolean(input.parentBotId && input.spawnKey && input.onCreated);
      let computerMode = input.computerMode;
      let isolatedComputer = input.isolatedComputer;
      let container: { connectionId: string | null } | null = isolatedComputer ?? null;
      if (
        !input.computerLocation &&
        !isolatedComputer &&
        provider === "desktop" &&
        !delegatedCreation
      ) {
        const connections = await prisma.connection.findMany({
          where: { spaceId: actor.spaceId, connectorId: "computer" },
        });
        container = recommendedContainer(
          provider,
          connections.flatMap((entry) => {
            const parsed = ComputerConnectionSettingsSchema.safeParse(entry.metadata);
            return parsed.success ? [{ id: entry.id, settings: parsed.data }] : [];
          }),
        );
      }
      let inheritedLocation: NewBotLocation | undefined;
      const team =
        computerMode !== "dedicated" && !delegatedCreation
          ? await prisma.computer.findFirst({
              where: { spaceId: actor.spaceId, scope: "team" },
              orderBy: [{ bots: { _count: "desc" } }, { createdAt: "asc" }, { id: "asc" }],
            })
          : null;
      // Automatic creation joins the saved Team location when usable, never an unavailable host.
      if (
        !input.computerLocation &&
        !isolatedComputer &&
        computerMode !== "dedicated" &&
        !delegatedCreation
      ) {
        if (team) {
          const connection = team.connectionId
            ? await prisma.connection.findFirst({
                where: { id: team.connectionId, spaceId: actor.spaceId, connectorId: "computer" },
              })
            : null;
          const parsed = ComputerConnectionSettingsSchema.safeParse(connection?.metadata);
          const teamKind = computerExecutionKind({
            ...team,
            connectionSettings: parsed.success ? parsed.data : null,
          });
          if (team.connectionId && !teamKind) throw new IsolatedComputerUnavailableError();
          const teamLocation = newBotTeamLocation(team);
          if (teamLocation === "host" && !hostAvailable) computerMode = "dedicated";
          else {
            inheritedLocation = teamLocation;
            computerMode = "team";
            if (team.connectionId) isolatedComputer = { connectionId: team.connectionId };
          }
        }
      }
      const location =
        input.computerLocation ??
        inheritedLocation ??
        (isolatedComputer
          ? "sandbox"
          : defaultNewBotLocation({
              isDeploymentOwner: actor.isDeploymentOwner,
              hostConnected: hostAvailable,
              hostPaired: hostAvailable,
              computerHost: settings?.computerHost as "docker" | "this-mac" | null | undefined,
              sandboxAvailable: newBotSandboxAvailable(provider, container),
            }));
      if (
        location === "sandbox" &&
        !isolatedComputer &&
        !inheritedLocation &&
        !input.computerLocation
      )
        isolatedComputer = container ?? undefined;
      if (location === "host" && !hostAvailable) throw new NewBotHostUnavailableError();
      if (location === "host" && isolatedComputer) throw new IsolatedComputerUnavailableError();
      let kind = location === "host" ? "desktop" : provider;
      const privateDockerComputer =
        computerMode === "dedicated" || (computerMode === undefined && Boolean(isolatedComputer));
      const joinsTeamSandbox = Boolean(
        team &&
          !privateDockerComputer &&
          location === "sandbox" &&
          !newBotTeamLocationConflict(team, {
            kind: "none",
            connectionId: isolatedComputer?.connectionId,
          }),
      );
      // Internal spawns bind their admitted delegation snapshot in this same transaction.
      // They do not choose a new execution location through the human creation policy.
      if (
        location === "sandbox" &&
        !newBotSandboxAvailable(
          provider,
          isolatedComputer?.connectionId ? isolatedComputer : null,
        ) &&
        !joinsTeamSandbox &&
        !delegatedCreation
      )
        throw new IsolatedComputerUnavailableError();
      const insertBot = () =>
        prisma.$transaction(async (tx) => {
          await lockSpaceForContentCreation(tx, {
            spaceId: actor.spaceId,
            userId: actor.userId,
          });
          await input.beforeCreate?.(tx);
          if (isolatedComputer) {
            if (runtimeKind !== "pi") throw new IsolatedComputerUnavailableError();
            if (isolatedComputer.connectionId) {
              const connection = await tx.connection.findFirst({
                where: {
                  id: isolatedComputer.connectionId,
                  spaceId: actor.spaceId,
                  connectorId: "computer",
                },
              });
              const parsed = ComputerConnectionSettingsSchema.safeParse(connection?.metadata);
              if (!parsed.success || parsed.data.engine === "ssh")
                throw new IsolatedComputerUnavailableError();
              kind = parsed.data.engine === "kubernetes" ? "kubernetes" : "remote-docker";
            }
            if (!joinsTeamSandbox && computerKindFacts(kind)?.boundary !== "container")
              throw new IsolatedComputerUnavailableError();
          }
          const positions = await tx.bot.aggregate({
            where: { spaceId: actor.spaceId, userId: actor.userId },
            _max: { position: true },
          });
          // A dedicated computer's key contains the bot id, so the id is fixed up front;
          // both rows land in this one transaction.
          const botId = privateDockerComputer ? randomUUID() : undefined;
          const computer = privateDockerComputer
            ? await ensureComputerRecord(tx, {
                mode: "dedicated",
                spaceId: actor.spaceId,
                userId: actor.userId,
                botId,
                kind,
                connectionId: isolatedComputer?.connectionId,
              })
            : await ensureComputerRecord(tx, {
                mode: "team",
                spaceId: actor.spaceId,
                userId: actor.userId,
                kind,
                connectionId: isolatedComputer?.connectionId,
              });
          // Sharing never authorizes another location or mutates an existing Team computer.
          if (!privateDockerComputer && !delegatedCreation) {
            if (
              newBotTeamLocationConflict(computer, {
                kind: location === "host" ? "desktop" : "none",
                connectionId: isolatedComputer?.connectionId,
              })
            )
              throw new NewBotTeamLocationConflictError();
          }
          const created = await tx.bot.create({
            data: {
              ...(botId ? { id: botId } : {}),
              spaceId: actor.spaceId,
              userId: actor.userId,
              name: input.name,
              title: input.title,
              description: input.description,
              instructions: input.instructions,
              notifyOnFinish: input.notifyOnFinish,
              color,
              position: (positions._max.position ?? -1) + 1,
              parentBotId: input.parentBotId ?? null,
              computerId: computer.id,
              spawnKey: input.spawnKey,
              modelProvider,
              modelId,
              thinkingLevel,
              modelCredentialId,
              modelPinRevision,
              runtimeKind,
              runtimeConfig: runtimeConfig ?? Prisma.DbNull,
              runtimeExperimental,
            },
          });
          const thread = await tx.thread.create({
            data: {
              spaceId: actor.spaceId,
              botId: created.id,
              userId: actor.userId,
            },
          });
          if (input.initialMessage) {
            await createThreadMessageInTransaction(tx, {
              threadId: thread.id,
              ...input.initialMessage,
            });
          }
          if (input.computerMode === "dedicated" && !privateDockerComputer) {
            const dedicated = await ensureComputerRecord(tx, {
              mode: "dedicated",
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId: created.id,
              kind,
            });
            await tx.bot.update({ where: { id: created.id }, data: { computerId: dedicated.id } });
          }
          await input.onCreated?.(tx, created.id, thread.id);
          await tx.browserProfile.create({
            data: {
              spaceId: actor.spaceId,
              botId: created.id,
              userId: actor.userId,
            },
          });
          await tx.memoryDocument.create({
            data: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId: created.id,
              scope: "bot",
              path: "MEMORY.md",
              content: `# ${input.name}\n\n`,
            },
          });
          return tx.bot.findFirstOrThrow({
            where: { id: created.id },
            include: { thread: true, computer: true },
          });
        }, DELEGATION_ADMISSION_TRANSACTION);

      const findBySpawnKey = async () => {
        if (!input.spawnKey) return null;
        return prisma.bot.findUnique({
          where: {
            spaceId_spawnKey: {
              spaceId: actor.spaceId,
              spawnKey: input.spawnKey,
            },
          },
          include: { thread: true, computer: true },
        });
      };

      let bot: Awaited<ReturnType<typeof insertBot>>;
      try {
        bot = await withTransactionRetry(insertBot);
      } catch (error) {
        if (!input.spawnKey || !isSpawnKeyConflict(error)) throw error;
        const existing = await findBySpawnKey();
        if (!existing || existing.userId !== actor.userId) throw error;
        if (!existing.archivedAt) {
          bot = existing;
        } else {
          // Free the key from the archived bot so empty-space onboarding
          // creates a fresh first bot (stale thread/runtime must not return).
          await prisma.bot.update({
            where: { id: existing.id },
            data: { spawnKey: null },
          });
          try {
            bot = await withTransactionRetry(insertBot);
          } catch (retryError) {
            if (!isSpawnKeyConflict(retryError)) throw retryError;
            const winner = await findBySpawnKey();
            if (!winner || winner.userId !== actor.userId || winner.archivedAt) throw retryError;
            bot = winner;
          }
        }
      }
      return mapBot(bot);
    },

    async reorderBots(actor: Actor, botIds: string[]): Promise<void> {
      await prisma.$transaction(async (tx) => {
        const bots = await tx.bot.findMany({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            archivedAt: null,
          },
          select: { id: true },
        });
        const existing = new Set(bots.map((bot) => bot.id));
        if (existing.size !== botIds.length || botIds.some((id) => !existing.has(id))) {
          throw new IsolationError();
        }
        // ponytail: rosters are small; switch to one SQL CASE update only if this becomes hot.
        await Promise.all(
          botIds.map((id, position) => tx.bot.update({ where: { id }, data: { position } })),
        );
      });
    },

    async setBotComputer(actor: Actor, botId: string, mode: ComputerMode): Promise<Bot> {
      const bot = await prisma.bot.findFirst({
        where: { id: botId, spaceId: actor.spaceId, userId: actor.userId },
        include: { computer: true },
      });
      if (!bot?.computer) throw new IsolationError();
      const computer = await ensureComputerRecord(prisma, {
        mode,
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        kind: newSharingComputerKind(bot.computer, deploymentProvider()),
        connectionId: bot.computer.connectionId,
      });
      const updated = await prisma.bot.update({
        where: { id: botId },
        data: { computerId: computer.id },
        include: { thread: true, computer: true },
      });
      return mapBot(updated);
    },
  };
}
