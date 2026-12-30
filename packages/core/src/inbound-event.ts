import type { MessageBlock } from "@ardurbot/contracts";

/** What a chat shows for an event that another program sent to a bot. */
export type InboundEvent = {
  source: "webhook" | "github" | "messaging";
  /** The event's name, the GitHub event, or the chat app. */
  name: string;
  /** The routines the event started. */
  routines: string[];
  /** The data that came with the event, as readable text. */
  details: string;
};

const SOURCES = {
  "Inbound Event": "webhook",
  "GitHub Event": "github",
  "Messaging Event": "messaging",
} as const;

const EVENT =
  /(?:^|\n)\[(Inbound Event|GitHub Event|Messaging Event): ([^\]\n]{1,200})\]\n\n[^\n]+\n\n<(untrusted_delivery_payload|github_event_metadata)>\n([\s\S]*)\n<\/\3>$/;

/**
 * Reads back the text that the API writes for an event: the routines' prompts, a label and the
 * fenced data. The bot needs all of it; a person needs one line and a way to look inside.
 */
export function parseInboundEvent(text: string): InboundEvent | null {
  const match = EVENT.exec(text);
  if (!match) return null;
  const [, label, name = "", fence, data = ""] = match;
  const before = text.slice(0, match.index);
  return {
    source: SOURCES[label as keyof typeof SOURCES],
    name,
    routines: [...before.matchAll(/^Run routine "(.*)":$/gm)].map((found) => found[1] ?? ""),
    details:
      fence === "untrusted_delivery_payload"
        ? data.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
        : data,
  };
}

/** The event a message in the owner's place stands for, if another program wrote it. */
export function messageInboundEvent(message: {
  role: string;
  blocks: readonly MessageBlock[];
}): InboundEvent | null {
  const [block] = message.blocks;
  if (message.role !== "user" || message.blocks.length !== 1 || block?.kind !== "text") return null;
  return parseInboundEvent(block.text);
}
