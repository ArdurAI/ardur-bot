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

const FENCES = ["untrusted_delivery_payload", "github_event_metadata"] as const;
const LABEL = /^\[(Inbound Event|GitHub Event|Messaging Event): ([^\]\n]{1,200})\]$/;

/**
 * Reads back the text that the API writes for an event: the routines' prompts, a label, one line
 * of warning and the fenced data. The bot needs all of it; a person needs one line and a way to
 * look inside.
 *
 * This runs on every message a person writes, so it only searches for fixed text from the end.
 * The data itself cannot hold the opening fence: the API escapes it or writes it as JSON.
 */
export function parseInboundEvent(text: string): InboundEvent | null {
  const fence = FENCES.find((name) => text.endsWith(`\n</${name}>`));
  if (!fence) return null;
  const opening = `\n\n<${fence}>\n`;
  const opens = text.lastIndexOf(opening);
  if (opens < 0) return null;
  const warns = text.lastIndexOf("\n\n", opens - 1);
  if (warns < 0 || text.slice(warns + 2, opens).includes("\n")) return null;
  const labels = text.lastIndexOf("\n", warns - 1) + 1;
  // Longer than any label the API writes.
  if (warns - labels > 250) return null;
  const match = LABEL.exec(text.slice(labels, warns));
  if (!match) return null;
  const [, label, name = ""] = match;
  const data = text.slice(opens + opening.length, -`\n</${fence}>`.length);
  return {
    source: SOURCES[label as keyof typeof SOURCES],
    name,
    routines: [...text.slice(0, labels).matchAll(/^Run routine "(.*)":$/gm)].map(
      (found) => found[1] ?? "",
    ),
    details:
      fence === "untrusted_delivery_payload"
        ? data.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
        : data,
  };
}

/** The event a message in the owner's place stands for, if another program wrote it. */
export function messageInboundEvent(message: {
  role: string;
  fromEvent?: boolean;
  blocks: readonly MessageBlock[];
}): InboundEvent | null {
  // Anybody can write text that looks like an event; the server knows who wrote it.
  if (!message.fromEvent) return null;
  const [block] = message.blocks;
  if (message.role !== "user" || message.blocks.length !== 1 || block?.kind !== "text") return null;
  return parseInboundEvent(block.text);
}
