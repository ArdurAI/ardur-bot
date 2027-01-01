import type { ThreadMessage, ThreadSnapshot } from "@ardurbot/contracts";
import { isDurableMessage } from "@ardurbot/core";

/**
 * Finds the bot's finished messages that came after a moment, in order. The last message of a
 * chat is not enough: a reply keeps the place where its text began, above a card that was saved
 * later.
 */
export class NewReplies {
  private threadId: string | undefined;
  private known: Set<string> | null = null;
  private first: string | undefined;

  /** The next chat state counts as old, whatever it holds. */
  forget() {
    this.known = null;
  }

  /** Everything in the chat is old. Only what comes from now on is new. */
  skip(snapshot: ThreadSnapshot) {
    const ids = replies(snapshot).map(({ id }) => id);
    this.threadId = snapshot.threadId;
    this.known = new Set(ids);
    this.first = ids[0];
  }

  /** Starts again when this is another chat, or a part of the chat that was not seen before. */
  follow(snapshot: ThreadSnapshot) {
    const known = this.known;
    const same = known && snapshot.threadId === this.threadId;
    if (same && (!known.size || replies(snapshot).some(({ id }) => known.has(id)))) return;
    this.skip(snapshot);
  }

  /** The next new message. Each one comes only once. */
  next(snapshot: ThreadSnapshot): ThreadMessage | undefined {
    this.follow(snapshot);
    const messages = replies(snapshot);
    // An older page of the chat may have been loaded above what was there.
    const start = messages.findIndex(({ id }) => id === this.first);
    const message = messages.slice(Math.max(start, 0)).find(({ id }) => !this.known?.has(id));
    if (message) this.known?.add(message.id);
    return message;
  }
}

/** A reply that is still being written is not finished. */
function replies(snapshot: ThreadSnapshot): ThreadMessage[] {
  return snapshot.messages.filter((message) => message.role === "bot" && isDurableMessage(message));
}
