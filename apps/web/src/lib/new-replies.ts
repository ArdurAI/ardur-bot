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

  /** The next chat state counts as old, whatever it holds. */
  forget() {
    this.known = null;
  }

  /** Everything in this part of the chat is old. Only what comes from now on is new. */
  skip(snapshot: ThreadSnapshot) {
    // A chat without messages was cleared, or is a new one.
    const other = snapshot.threadId !== this.threadId || !snapshot.messages.length;
    if (!this.known || other) this.known = new Set();
    this.threadId = snapshot.threadId;
    for (const { id } of finished(snapshot)) this.known.add(id);
  }

  /** Counts another chat as old, and a part of this chat that was not seen before. */
  follow(snapshot: ThreadSnapshot) {
    const known = this.known;
    const same = known && snapshot.threadId === this.threadId && snapshot.messages.length;
    if (same && (!known.size || finished(snapshot).some(({ id }) => known.has(id)))) return;
    this.skip(snapshot);
  }

  /** The next new message. Each one comes only once. */
  next(snapshot: ThreadSnapshot): ThreadMessage | undefined {
    this.follow(snapshot);
    const messages = finished(snapshot);
    // An older page of the chat may have been loaded above what was there.
    const start = messages.findIndex(({ id }) => this.known?.has(id));
    const message = messages
      .slice(Math.max(start, 0))
      .find(({ id, role }) => role === "bot" && !this.known?.has(id));
    if (message) this.known?.add(message.id);
    return message;
  }
}

/** A message that is still being written is not finished. */
function finished(snapshot: ThreadSnapshot): ThreadMessage[] {
  return snapshot.messages.filter(isDurableMessage);
}
