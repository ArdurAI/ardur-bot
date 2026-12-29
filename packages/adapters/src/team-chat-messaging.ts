import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  MessagingInboundMessage,
  MessagingSurface,
  TeamChatInboundMessage,
  TeamChatMessageKind,
  TeamChatSendRequest,
  TeamChatSendResult,
} from "@ardurbot/adapter-kit";

/** Map a Chat SDK inbound message into a team-chat event, or null if empty. */
export function toTeamChatInbound(event: MessagingInboundMessage): TeamChatInboundMessage | null {
  const mediaLine = event.mediaUrl?.trim() ? `\n${event.mediaUrl.trim()}` : "";
  const content = `${event.content}${mediaLine}`.trim();
  if (!content) return null;

  const kind: TeamChatMessageKind = event.isDirect
    ? "direct"
    : (event.kind ?? (looksLikeMention(event.content, event.channelName) ? "mention" : "ambient"));

  return {
    eventId: event.handle,
    workspaceId: event.workspaceId ?? event.provider,
    kind,
    conversationKey: event.conversationKey ?? event.threadId,
    conversationId: event.threadId,
    // A direct conversation is known by the person in it.
    conversationName:
      (event.channelName ?? (event.isDirect ? event.fromLabel : null))?.trim() || undefined,
    participantNames: event.participantNames?.length
      ? event.participantNames
      : event.participants.length
        ? event.participants
        : undefined,
    // The conversation's address moves on with every message in the channel, so each message keeps
    // the thread it belongs to. A later answer must not land under somebody else's message.
    replyThreadId: event.replyThreadId ?? threadOf(event.threadId),
    senderId: event.from,
    senderName: event.fromLabel?.trim() || event.from,
    senderIsBot: event.senderIsBot,
    content,
  };
}

/** The thread part of `provider:channel:thread`; direct conversations have none. */
function threadOf(threadId: string): string | null {
  return threadId.split(":")[2] || null;
}

function looksLikeMention(content: string, channelName: string | null): boolean {
  if (channelName == null && !content.includes("@")) return false;
  return /(^|\s)@[\w.-]+/.test(content);
}

/**
 * Chat SDK Slack thread ids are `slack:CHANNEL:threadTs`. Team-chat stores the
 * room conversation id separately from the in-channel reply thread, so outbound
 * sends must recombine them when a reply thread is present.
 */
export function resolveMessagingThreadId(
  conversationId: string,
  replyThreadId: string | null,
): string {
  if (!replyThreadId) return conversationId;
  if (conversationId.endsWith(`:${replyThreadId}`)) return conversationId;
  const parts = conversationId.split(":");
  // provider:channel[:existingTs] → provider:channel:replyThreadId
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return `${parts[0]}:${parts[1]}:${replyThreadId}`;
  }
  return `${conversationId}:${replyThreadId}`;
}

/** Outbound sender that posts through the existing MessagingSurface. */
export function createMessagingTeamChatSender(
  messaging: MessagingSurface,
): (request: TeamChatSendRequest) => Promise<TeamChatSendResult> {
  return async (request) => {
    const operationId = request.idempotencyKey
      ? `team-chat-send:${request.idempotencyKey}`
      : `team-chat-send:${randomUUID()}`;
    const context: AdapterContext = {
      operationId,
      traceId: operationId,
      spaceId: "",
      userId: "",
      signal: new AbortController().signal,
    };
    const sent = await messaging.sendToThread(
      {
        threadId: resolveMessagingThreadId(request.conversationId, request.replyThreadId),
        body: request.content,
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
      },
      context,
    );
    return { handle: sent.handle };
  };
}
