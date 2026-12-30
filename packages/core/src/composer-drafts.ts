import type { ComposerSkill } from "./composer-commands.js";
import { type ComposerMention, mentionChipKey } from "./composer-mentions.js";
import { forgetChangedSend, type SendAttempt } from "./send-retry.js";

/** What a person has written in a chat and not sent. */
export interface ComposerDraft {
  text: string;
  skill: ComposerSkill | null;
  mentions: ComposerMention[];
}

const empty: ComposerDraft = { text: "", skill: null, mentions: [] };
const content = ({ text, skill, mentions }: ComposerDraft) =>
  JSON.stringify([text, skill?.id, mentions.map(mentionChipKey)]);
const same = (a: ComposerDraft, b: ComposerDraft) => content(a) === content(b);

/**
 * Keeps unsent messages while the person looks at another chat. In memory only: a message can
 * hold anything, so none is written to the device.
 */
export function createComposerDrafts() {
  const drafts = new Map<string, ComposerDraft>();
  const failed = new Map<string, SendAttempt>();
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
    /** The field of this chat changed. */
    save(key: string, draft: ComposerDraft) {
      if (same(read(key), draft)) return;
      store(key, draft);
      setFailedSend(key, forgetChangedSend(failed.get(key) ?? null, draft.mentions));
    },
    /** A message was not sent. It returns to its chat, ahead of anything written there since. */
    putBack(key: string, unsent: ComposerDraft) {
      const since = read(key);
      replace(key, {
        text:
          since.text && unsent.text ? `${unsent.text}\n${since.text}` : unsent.text || since.text,
        skill: since.skill ?? unsent.skill,
        mentions: [
          ...unsent.mentions,
          ...since.mentions.filter(
            (mention) =>
              !unsent.mentions.some((sent) => mentionChipKey(sent) === mentionChipKey(mention)),
          ),
        ],
      });
    },
    /** The message of this chat was sent, perhaps after its chat was left. */
    remove(key: string) {
      failed.delete(key);
      replace(key, empty);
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
    clear() {
      drafts.clear();
      failed.clear();
    },
  };
}

// Marked pure, so a page without a message field does not load it.
export const composerDrafts = /* @__PURE__ */ createComposerDrafts();
