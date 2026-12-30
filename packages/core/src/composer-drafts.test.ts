import { describe, expect, it, vi } from "vitest";
import type { ComposerDraft } from "./composer-drafts.js";
import { canReplyTo, createComposerDrafts } from "./composer-drafts.js";
import type { ComposerMention } from "./composer-mentions.js";

const draft = (text: string, more: Partial<ComposerDraft> = {}): ComposerDraft => ({
  text,
  skill: null,
  mentions: [],
  ...more,
});
const kettle = { kind: "bot", id: "kettle", name: "Kettle" } as ComposerMention;
const routine = { kind: "routine", id: "pour", name: "Pour" } as ComposerMention;
const attempt = { key: "k", nonce: "n", routineNonces: {} };

describe("composer drafts", () => {
  it("keeps one unsent message for each chat", () => {
    const drafts = createComposerDrafts();
    drafts.save("a", draft("tea"));
    drafts.save("b", draft("", { mentions: [kettle] }));
    expect(drafts.read("a").text).toBe("tea");
    expect(drafts.read("b").mentions).toEqual([kettle]);
    drafts.save("a", draft(""));
    expect(drafts.read("a")).toEqual(draft(""));
    expect(drafts.any()).toBe(true);
    drafts.clear();
    expect(drafts.read("b")).toEqual(draft(""));
    expect(drafts.any()).toBe(false);
  });

  it("puts a message back ahead of what was written since, also on the open screen", () => {
    const drafts = createComposerDrafts();
    const show = vi.fn();
    const leave = drafts.follow("a", show);
    const putBack = drafts.take("a", draft("tea", { mentions: [kettle, routine] }));
    drafts.save("a", draft("more", { mentions: [kettle] }));
    putBack();
    const both = draft("tea\nmore", { mentions: [kettle, routine] });
    expect(show).toHaveBeenLastCalledWith(both);
    expect(drafts.read("a")).toEqual(both);
    leave();
    drafts.take("a", both);
    expect(show).toHaveBeenCalledTimes(2);
    expect(drafts.read("a")).toEqual(draft(""));
  });

  it("does not bring a message back after the person signed out", () => {
    const drafts = createComposerDrafts();
    const putBack = drafts.take("a", draft("tea"));
    drafts.clear();
    putBack(attempt);
    expect(drafts.read("a")).toEqual(draft(""));
    expect(drafts.failedSend("a")).toBeNull();
  });

  it("forgets a failed send only when the person changes that message", () => {
    const drafts = createComposerDrafts();
    drafts.take("a", draft("tea"))(attempt);
    // The screen shows it, is left, and is opened again.
    drafts.save("a", draft("tea"));
    drafts.save("b", draft("other"));
    expect(drafts.failedSend("a")).toEqual(attempt);
    drafts.save("a", draft("tea!"));
    expect(drafts.failedSend("a")).toBeNull();

    drafts.setFailedSend("a", { ...attempt, routineNonces: { pour: "n" } });
    drafts.save("a", draft("changed", { mentions: [routine] }));
    expect(drafts.failedSend("a")).toEqual({ key: null, nonce: "n", routineNonces: { pour: "n" } });
    drafts.setFailedSend("a", null);
    expect(drafts.failedSend("a")).toBeNull();
  });

  it("settles earlier failures when a message arrives, and keeps a later one", () => {
    const drafts = createComposerDrafts();
    const later = { key: "later", nonce: "later", routineNonces: {} };
    // The person changed a message whose routine may have started, and that one arrives.
    drafts.setFailedSend("a", { key: null, nonce: "n", routineNonces: { pour: "n" } });
    drafts.sent("a", { key: "changed", nonce: "new", routineNonces: { pour: "n" } }, attempt);
    expect(drafts.failedSend("a")).toBeNull();

    drafts.setFailedSend("a", later);
    drafts.sent("a", attempt, null);
    expect(drafts.failedSend("a")).toEqual(later);
    drafts.sent("a", later, null);
    expect(drafts.failedSend("a")).toBeNull();
  });
});

it("gives up an answer only when its message is surely gone", () => {
  const messages = [{ id: "kettle" }];
  expect(canReplyTo({ id: "kettle" }, { olderCursor: null, messages })).toBe(true);
  expect(canReplyTo({ id: "gone" }, { olderCursor: null, messages })).toBe(false);
  // Still loading, or further up than the loaded part.
  expect(canReplyTo({ id: "gone" }, null)).toBe(true);
  expect(canReplyTo({ id: "gone" }, { olderCursor: 12, messages })).toBe(true);
});
