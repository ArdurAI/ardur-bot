import type { MessageBlock } from "@ardurbot/contracts";
import { BOT_MESSAGE_MAX_HOPS } from "@ardurbot/core";
import type { PrismaClient } from "./client.js";

/** The effect that keeps an answer back until the owner lets it go to other people. */
export const SEND_ANSWER_EFFECT = "send_answer";

export function sendAnswerKey(runId: string): string {
  return `send-answer:${runId}`;
}

/**
 * What of a finished run may be posted where other people read it. A run that knows something from
 * the owner's notes or files posts only the text that the owner approved. `undefined`: nothing is
 * held back.
 */
export async function answerForOthers(
  prisma: Pick<PrismaClient, "run" | "externalEffect">,
  runId: string,
): Promise<{ text: string | null } | undefined> {
  const effect = await prisma.externalEffect.findUnique({
    where: { idempotencyKey: sendAnswerKey(runId) },
    select: { status: true, request: true },
  });
  if (effect) return { text: approvedAnswer(effect) };
  const run = await prisma.run.findUnique({ where: { id: runId }, select: { readPrivate: true } });
  return run?.readPrivate ? { text: null } : undefined;
}

export function approvedAnswer(effect: { status: string; request: unknown }): string | null {
  if (effect.status !== "approved" && effect.status !== "completed") return null;
  const message = (effect.request as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : null;
}

const ORIGIN_SELECT = {
  status: true,
  kind: true,
  senderId: true,
  replyThreadId: true,
  externalConversation: { select: { conversationId: true, provider: true, userId: true } },
} as const;

export type ExternalOrigin = {
  status: string;
  kind: string;
  senderId: string;
  replyThreadId: string | null;
  externalConversation: { conversationId: string; provider: string; userId: string };
};

/** The message in a team chat that a run answers, directly or through other bots. */
export async function externalOriginOfRun(
  prisma: Pick<PrismaClient, "run" | "message" | "externalMessage">,
  runId: string,
): Promise<ExternalOrigin | null> {
  const direct = await prisma.externalMessage.findUnique({
    where: { runId },
    select: ORIGIN_SELECT,
  });
  if (direct) return direct;
  const run = await prisma.run.findUnique({
    where: { id: runId },
    select: { sourceMessageId: true },
  });
  let currentSourceMessageId = run?.sourceMessageId ?? null;
  const visitedRunIds = new Set<string>();
  for (let depth = 0; currentSourceMessageId && depth <= BOT_MESSAGE_MAX_HOPS; depth += 1) {
    const source: { replyTo: { runId: string | null } | null } | null =
      await prisma.message.findUnique({
        where: { id: currentSourceMessageId },
        select: { replyTo: { select: { runId: true } } },
      });
    const parentRunId = source?.replyTo?.runId;
    if (!parentRunId || visitedRunIds.has(parentRunId)) return null;
    visitedRunIds.add(parentRunId);
    const external = await prisma.externalMessage.findUnique({
      where: { runId: parentRunId },
      select: ORIGIN_SELECT,
    });
    if (external) return external;
    const parent = await prisma.run.findUnique({
      where: { id: parentRunId },
      select: { sourceMessageId: true },
    });
    currentSourceMessageId = parent?.sourceMessageId ?? null;
  }
  return null;
}

/** A private chat between the owner and the bot: nobody else reads the answer there. */
export async function onlyOwnerReads(
  prisma: Pick<PrismaClient, "messagingIdentity">,
  origin: Pick<ExternalOrigin, "kind" | "senderId"> & {
    externalConversation: Pick<ExternalOrigin["externalConversation"], "provider" | "userId">;
  },
): Promise<boolean> {
  if (origin.kind !== "direct") return false;
  const { provider, userId } = origin.externalConversation;
  const identity = await prisma.messagingIdentity.findUnique({
    where: { provider_address: { provider, address: origin.senderId } },
    select: { userId: true },
  });
  return identity?.userId === userId;
}

/**
 * Whose eyes a run's answer reaches besides the owner's, as the name of the place. `undefined`:
 * only the owner reads it.
 */
export async function answerAudience(
  prisma: PrismaClient,
  run: { id: string; trigger: string; originDeviceGrantId: string | null },
  thread: { externalConversationId: string | null },
  sourceBlocks: readonly MessageBlock[],
): Promise<string | undefined> {
  const post = sourceBlocks.find((block) => block.kind === "channel_message");
  if (run.trigger === "messaging" && post?.kind === "channel_message") {
    const channel = await prisma.messagingChannel.findUnique({
      where: { id: post.channelId },
      select: { name: true },
    });
    return channel?.name ?? "";
  }
  if (!thread.externalConversationId) return undefined;
  // What the owner writes to this conversation in the app is answered only there.
  if (!["messaging", "bot_message"].includes(run.trigger) && !run.originDeviceGrantId)
    return undefined;
  const origin = run.originDeviceGrantId ? null : await externalOriginOfRun(prisma, run.id);
  if (origin && (await onlyOwnerReads(prisma, origin))) return undefined;
  const conversation = await prisma.externalConversation.findUnique({
    where: { id: thread.externalConversationId },
    select: { displayName: true, provider: true },
  });
  return conversation?.displayName || conversation?.provider || "";
}
