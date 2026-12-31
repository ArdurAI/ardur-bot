import type { ComposerSkill } from "./composer-commands.js";
import type { ComposerMention } from "./composer-mentions.js";
import { mentionChipKey } from "./composer-mentions.js";
import type { SendAttempt } from "./send-retry.js";
import { forgetChangedSend } from "./send-retry.js";

/** What a person has written in a chat and not sent. */
export interface ComposerDraft {
  text: string;
  skill: ComposerSkill | null;
  mentions: ComposerMention[];
  /** The message it answers, for an app that keeps it here. */
  reply?: { id: string } | null;
}

/**
 * Whether the message somebody answers can still be in its chat. Only a chat that has loaded
 * completely, without older messages behind it, can say that it is gone. The server refuses an
 * answer to a message that is gone.
 */
export function canReplyTo(
  reply: { id: string },
  thread: { olderCursor: number | null; messages: readonly { id: string }[] } | null,
): boolean {
  return (
    !thread ||
    thread.olderCursor !== null ||
    thread.messages.some((message) => message.id === reply.id)
  );
}

const empty: ComposerDraft = { text: "", skill: null, mentions: [] };
const content = ({ text, skill, mentions, reply }: ComposerDraft) =>
  JSON.stringify([text, skill?.id, mentions.map(mentionChipKey), reply?.id]);
const same = (a: ComposerDraft, b: ComposerDraft) => content(a) === content(b);

/**
 * Keeps unsent messages while the person looks at another chat. In memory only: a message can
 * hold anything, so none is written to the device.
 */
export function createComposerDrafts() {
  const drafts = new Map<string, ComposerDraft>();
  const failed = new Map<string, SendAttempt>();
  let session = 0;
  const open = new Map<string, Set<(draft: ComposerDraft) => void>>();

  const store = (key: string, draft: ComposerDraft) => {
    if (same(draft, empty)) drafts.delete(key);
    else drafts.set(key, draft);
  };
  const replace = (key: string, draft: ComposerDraft) => {
    store(key, draft);
    for (const show of open.get(key) ?? []) show(draft);
  };
  const read = (key: string) => drafts.get(key) ?? empty;
  const setFailedSend = (key: string, attempt: SendAttempt | null) => {
    if (attempt) failed.set(key, attempt);
    else failed.delete(key);
  };

  return {
    read,
    /** Whether anything in any chat is written and not sent. */
    any: () => drafts.size > 0,
    /** The field of this chat changed. */
    save(key: string, draft: ComposerDraft) {
      if (same(read(key), draft)) return;
      store(key, draft);
      setFailedSend(key, forgetChangedSend(failed.get(key) ?? null, draft.mentions));
    },
    /**
     * Takes the message out of its chat to send it. The returned function puts it back when it
     * was not sent, ahead of anything written there since. After `clear` it does nothing: the
     * person has signed out, and the next one must not see it.
     */
    take(key: string, unsent: ComposerDraft) {
      const from = session;
      replace(key, empty);
      return (attempt?: SendAttempt) => {
        if (from !== session) return;
        if (attempt) setFailedSend(key, attempt);
        const since = read(key);
        replace(key, {
          text:
            since.text && unsent.text ? `${unsent.text}\n${since.text}` : unsent.text || since.text,
          skill: since.skill ?? unsent.skill,
          reply: since.reply ?? unsent.reply,
          mentions: [
            ...unsent.mentions,
            ...since.mentions.filter(
              (mention) =>
                !unsent.mentions.some((sent) => mentionChipKey(sent) === mentionChipKey(mention)),
            ),
          ],
        });
      };
    },
    /** Tells the open field of a chat what to show when its draft changes from outside. */
    follow(key: string, show: (draft: ComposerDraft) => void) {
      const shown = open.get(key) ?? new Set();
      open.set(key, shown.add(show));
      return () => {
        shown.delete(show);
        if (!shown.size && open.get(key) === shown) open.delete(key);
      };
    },
    /** Kept after a failed send, so sending the same message again cannot store it twice. */
    failedSend: (key: string): SendAttempt | null => failed.get(key) ?? null,
    setFailedSend,
    /** The message arrived, so what failed before it is settled. A later failure keeps its record. */
    sent(key: string, attempt: SendAttempt, before: SendAttempt | null) {
      const nonce = failed.get(key)?.nonce;
      if (nonce === attempt.nonce || nonce === before?.nonce) failed.delete(key);
    },
    /** The person signed out. */
    clear() {
      session += 1;
      drafts.clear();
      failed.clear();
    },
  };
}

// Marked pure, so a page without a message field does not load it.
export const composerDrafts = /* @__PURE__ */ createComposerDrafts();
