import type { MessageBlock } from "@ardurbot/contracts";
import {
  ACTIVE_RUN_STATUSES,
  isReasoningSummaryBlock,
  parseInboundEvent,
  plainTextFromMarkdown,
} from "@ardurbot/core";

export const activeRunStatuses = [...ACTIVE_RUN_STATUSES];

export const activeRunSelection = {
  where: { status: { in: activeRunStatuses } },
  orderBy: { createdAt: "desc" as const },
  take: 1,
  select: { status: true },
} as const;

export function previewFromBlocks(blocks: unknown): string {
  const rows = Array.isArray(blocks) ? blocks : [];
  for (const block of rows) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as MessageBlock;
    if (isReasoningSummaryBlock(candidate)) continue;
    // A coordination round is room bookkeeping; the replies after it preview.
    if (candidate.kind === "coordination") continue;
    if ("text" in candidate && typeof candidate.text === "string") {
      const event = parseInboundEvent(candidate.text);
      // An event from another program carries raw data; its routine's name says more.
      if (event) return event.routines.join(", ") || event.name;
      return plainTextFromMarkdown(candidate.text);
    }
  }
  return "";
}
