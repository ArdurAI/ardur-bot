import type { MessageBlock } from "@ardurbot/contracts";
import {
  ACTIVE_RUN_STATUSES,
  isReasoningSummaryBlock,
  parseInboundEvent,
  plainTextFromMarkdown,
} from "@ardurbot/core";
import { isEventMessage } from "./messages.js";

export const activeRunStatuses = [...ACTIVE_RUN_STATUSES];

export const activeRunSelection = {
  where: { status: { in: activeRunStatuses } },
  orderBy: { createdAt: "desc" as const },
  take: 1,
  select: { status: true },
} as const;

export function previewFromMessage(
  message: { origin: string; blocks: unknown } | undefined,
): string {
  return message ? previewFromBlocks(message.blocks, isEventMessage(message)) : "";
}

export function previewFromBlocks(blocks: unknown, fromEvent = false): string {
  const rows = Array.isArray(blocks) ? blocks : [];
  for (const block of rows) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as MessageBlock;
    if (isReasoningSummaryBlock(candidate)) continue;
    // A coordination round is room bookkeeping; the replies after it preview.
    if (candidate.kind === "coordination") continue;
    if ("text" in candidate && typeof candidate.text === "string") {
      const event = fromEvent ? parseInboundEvent(candidate.text) : null;
      // An event from another program carries raw data; its routine's name says more.
      if (event) return event.routines.join(", ") || event.name;
      return plainTextFromMarkdown(candidate.text);
    }
  }
  return "";
}
