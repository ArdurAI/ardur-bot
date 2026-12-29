import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { BoardScope } from "@ardurbot/adapters";
import {
  BoardService,
  createPendingCloseRetry,
  requestBoardCommand,
  usesHostBridge,
} from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import { computerRunsOnHost } from "@ardurbot/contracts";
import type {
  BoardFilter,
  BoardProblem,
  BoardRun,
  BoardSnapshot,
  BoardView,
  BoardWork,
  WorkItem,
} from "@ardurbot/contracts/board";
import {
  BoardError,
  BoardPatchSchema,
  boardColumn,
  isBoardAccessDenied,
} from "@ardurbot/contracts/board";
import { ACTIVE_RUN_STATUSES } from "@ardurbot/core";
import type { Pool, PrismaClient } from "@ardurbot/db";
import { ORPCError } from "@orpc/server";
import type { HostBridge } from "./host-bridge.js";
import type { RouterDeps } from "./router.js";
import { assertTeachingSendAllowed } from "./taught-skills.js";
import { resolveThreadTarget, sendThreadMessage } from "./thread-target.js";

export async function boardCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BoardError)
      throw new ORPCError(isBoardAccessDenied(error.problem) ? "FORBIDDEN" : "BAD_REQUEST", {
        message: error.message,
        data: error.problem,
      });
    throw error;
  }
}
/** The owner's connection to the host, for board work outside a bot's run. */
export function boardOwnerRun(hostBridge: HostBridge | undefined) {
  return (request: BoardRun, scope: BoardScope) => {
    if (!hostBridge)
      throw new BoardError({
        code: "command_failed",
        message: "Open the desktop app to use this board.",
      });
    return hostBridge.runBoard(request, scope);
  };
}
/**
 * With the host bridge on, only the API reaches the host outside a run, so it retries failed
 * board closes on its own schedule, whatever the wakeup driver. Without the bridge, the worker's
 * notification tick (or the API's in-memory reconciler) sweeps them instead.
 */
export function boardCloseRetry(
  deps: {
    prisma: PrismaClient;
    dataDir: string;
    lockPool?: Pick<Pool, "connect">;
    hostBridge?: HostBridge;
  },
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!usesHostBridge(env)) return undefined;
  return createPendingCloseRetry(
    new BoardService({
      prisma: deps.prisma,
      dataDir: deps.dataDir,
      lockPool: deps.lockPool,
      ownerRun: boardOwnerRun(deps.hostBridge),
    }),
  );
}
const BOARD_EXPORT_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;
const BOARD_EXPORT_MAX_BYTES = 5 * 1024 * 1024;

/**
 * The text of a board export, so a browser can save it. On a server install the path alone
 * names a file the person cannot reach. Only a file this space's own export step wrote is read:
 * a regular file with a generated name, directly inside the space's export folder under the
 * data directory. Anything else, or a file too large to send, returns nothing and the path
 * stands on its own, as before.
 */
export async function boardExportContent(
  dataDir: string,
  spaceId: string,
  file: string,
): Promise<string | undefined> {
  try {
    if (!BOARD_EXPORT_NAME.test(path.basename(file))) return undefined;
    const folder = await realpath(path.join(dataDir, "board-exports", spaceId));
    const resolved = await realpath(file);
    if (path.dirname(resolved) !== folder) return undefined;
    const stat = await lstat(resolved);
    if (!stat.isFile() || stat.size > BOARD_EXPORT_MAX_BYTES) return undefined;
    return await readFile(resolved, "utf8");
  } catch {
    return undefined;
  }
}

export function createBoard(deps: RouterDeps) {
  const pendingSends = new Set<string>();
  const service = new BoardService({
    prisma: deps.prisma,
    dataDir: deps.dataDir,
    lockPool: deps.lockPool,
    localRun: (request, scope) => requestBoardCommand(deps, request, scope),
    ownerRun: boardOwnerRun(deps.hostBridge),
  });
  const board = {
    service,
    async view(actor: Actor, input: { workspaceId?: string; itemId?: string }): Promise<BoardView> {
      const workspaces = (await service.configured(actor)).filter(
        (row) => row.enabled && row.initialized,
      );
      const workspace = input.workspaceId
        ? workspaces.find((row) => row.id === input.workspaceId)
        : (workspaces.find((row) => row.isDefault) ?? workspaces[0]);
      const empty: BoardView = {
        workspaces,
        workspaceId: workspace?.id ?? null,
        snapshot: { items: [], readyIds: [], blockedIds: [] },
        selected: null,
        selectionProblem: null,
        followingIds: [],
        bots: [],
        problem: null,
      };
      if (!workspace) return empty;
      try {
        // One browser request for the whole view, with at most one selected-item read.
        const snapshot = await board.snapshot(actor, { workspaceId: workspace.id });
        let selected: WorkItem | null = null;
        let selectionProblem: BoardProblem | null = null;
        if (input.itemId) {
          try {
            selected = await (await service.provider(actor, workspace.id)).show(input.itemId);
          } catch (error) {
            if (error instanceof BoardError && isBoardAccessDenied(error.problem)) throw error;
            selectionProblem =
              error instanceof BoardError
                ? error.problem
                : { code: "command_failed", message: "Could not load" };
          }
        }
        const [follows, bots] = await Promise.all([
          deps.prisma.boardFollow.findMany({
            where: { workspaceId: workspace.id, userId: actor.userId },
            select: { itemId: true },
          }),
          deps.prisma.bot.findMany({
            where: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              archivedAt: null,
              ...(!workspace.allowAllBots ? { id: { in: workspace.allowedBotIds } } : {}),
            },
            select: {
              id: true,
              name: true,
              computer: { select: { kind: true, connectionId: true } },
            },
          }),
        ]);
        await service.attachFilingTargets(actor, [
          ...snapshot.items,
          ...(snapshot.allItems ?? []),
          selected,
        ]);
        return {
          ...empty,
          snapshot,
          selected,
          selectionProblem,
          followingIds: follows.map((row) => row.itemId),
          // The same rule board.send enforces, so the page does not offer a bot that
          // would always be refused.
          bots: bots.map((bot) => ({
            id: bot.id,
            name: bot.name,
            canReachBoard: computerRunsOnHost(bot.computer),
          })),
        };
      } catch (error) {
        if (error instanceof BoardError) return { ...empty, problem: error.problem };
        throw error;
      }
    },
    async work(actor: Actor): Promise<BoardWork> {
      const view = await board.view(actor, {});
      if (view.problem) throw new BoardError(view.problem);
      const counts = { ready: 0, inProgress: 0, blocked: 0 };
      const membership = {
        readyIds: new Set(view.snapshot.readyIds),
        blockedIds: new Set(view.snapshot.blockedIds),
      };
      const ready = view.snapshot.items.filter((item) => {
        const column = boardColumn(item, membership);
        if (column === "ready") counts.ready++;
        if (column === "in_progress") counts.inProgress++;
        if (column === "blocked") counts.blocked++;
        return column === "ready";
      });
      return {
        workspace: view.workspaces.find((row) => row.id === view.workspaceId) ?? null,
        ...counts,
        items: ready
          .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))
          .slice(0, 3),
      };
    },
    async follow(actor: Actor, input: { workspaceId: string; id: string; following: boolean }) {
      const provider = await service.provider(actor, input.workspaceId);
      const key = { workspaceId: input.workspaceId, itemId: input.id, userId: actor.userId };
      if (input.following) {
        const item = await provider.show(input.id);
        await deps.prisma.boardFollow.upsert({
          where: { workspaceId_itemId_userId: key },
          create: {
            ...key,
            status: item.status,
            assignee: item.assignee,
            commentCount: item.commentCount,
          },
          update: {},
        });
      } else await deps.prisma.boardFollow.deleteMany({ where: key });
      return { following: input.following };
    },
    async snapshot(
      actor: Actor,
      input: { workspaceId: string; filter?: BoardFilter; search?: string },
    ): Promise<BoardSnapshot> {
      const provider = await service.provider(actor, input.workspaceId);
      const allItems = await provider.list();
      const items = allItems.filter((item) =>
        Object.entries(input.filter ?? {}).every(
          ([key, value]) =>
            value === undefined ||
            (key === "label"
              ? item.labels.includes(value)
              : item[key as "type" | "assignee" | "parent" | "status"] === value),
        ),
      );
      const ready = await provider.ready(input.filter);
      const blocked = await provider.blocked();
      const matches = input.search
        ? new Set((await provider.search(input.search)).map((item) => item.id))
        : null;
      return {
        items: matches ? items.filter((item) => matches.has(item.id)) : items,
        allItems,
        readyIds: ready.map((item) => item.id),
        blockedIds: blocked.map((item) => item.id),
      };
    },
    async send(
      actor: Actor,
      input: { workspaceId: string; id: string; botId: string; clientNonce: string },
    ) {
      const key = `${actor.spaceId}:${input.workspaceId}:${input.id}`;
      if (pendingSends.has(key))
        throw new ORPCError("CONFLICT", { message: "This item is already being sent." });
      pendingSends.add(key);
      try {
        await service.actor({ ...actor, botId: input.botId });
        await service.workspace({ ...actor, botId: input.botId }, input.workspaceId);
        await assertTeachingSendAllowed(deps.prisma, actor.spaceId, input.botId);
        const nonce = `board:${input.workspaceId}:${input.id}:${input.clientNonce}`;
        const existing = await deps.prisma.run.findFirst({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId: input.botId,
            boardWorkspaceId: input.workspaceId,
            boardItemId: input.id,
            sourceMessage: { clientNonce: nonce },
          },
        });
        if (existing) return { runId: existing.id, botId: input.botId };
        if (
          await deps.prisma.run.findFirst({
            where: {
              spaceId: actor.spaceId,
              OR: [
                { botId: input.botId },
                { boardWorkspaceId: input.workspaceId, boardItemId: input.id },
              ],
              status: { in: [...ACTIVE_RUN_STATUSES] },
            },
          })
        )
          throw new ORPCError("CONFLICT", {
            message: "This bot is already working. Try again when it finishes.",
          });
        const provider = await service.provider(actor, input.workspaceId);
        const item = await provider.show(input.id);
        if (item.status === "closed")
          throw new ORPCError("CONFLICT", { message: "This work item is already closed." });
        const target = await resolveThreadTarget(deps.prisma, actor, { botId: input.botId });
        if (target.kind !== "bot") throw new ORPCError("FORBIDDEN");
        const bot = await deps.prisma.bot.findUniqueOrThrow({
          where: { id: input.botId },
          select: { name: true },
        });
        await provider.update(item.id, { assignee: `bot:${bot.name}`, status: "in_progress" });
        try {
          const result = await sendThreadMessage(deps, actor, target, {
            text: `${item.title}\n\n${item.description}\n\nAcceptance criteria:\n${item.acceptanceCriteria}\n\nBoard item: ${item.id}`,
            clientNonce: nonce,
            board: {
              workspaceId: input.workspaceId,
              itemId: item.id,
              closeWhenDone: item.closeWhenDone,
            },
          });
          if (result.kind === "receipt-only") throw new ORPCError("INTERNAL_SERVER_ERROR");
          return { runId: result.runId, botId: input.botId };
        } catch (error) {
          // Queue delivery may fail after the transaction commits; the reconciler owns that run.
          const committed = await deps.prisma.run.findFirst({
            where: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId: input.botId,
              boardWorkspaceId: input.workspaceId,
              boardItemId: input.id,
              sourceMessage: { clientNonce: nonce },
            },
          });
          if (committed) return { runId: committed.id, botId: input.botId };
          const previousStatus = BoardPatchSchema.shape.status.safeParse(item.status);
          await provider
            .update(item.id, {
              assignee: item.assignee ?? "",
              ...(previousStatus.success ? { status: previousStatus.data } : {}),
            })
            .catch(() => undefined);
          throw error;
        }
      } finally {
        pendingSends.delete(key);
      }
    },
  };
  return board;
}
