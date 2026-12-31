import { expect, it, vi } from "vitest";
import type { PrismaClient } from "./client.js";
import { answerAudience, answerForOthers, onlyOwnerReads } from "./held-answers.js";

function client(rows: Record<string, unknown>): PrismaClient {
  return Object.fromEntries(
    Object.entries(rows).map(([model, row]) => [model, { findUnique: vi.fn(async () => row) }]),
  ) as unknown as PrismaClient;
}

it.each([
  ["approved", "Yes"],
  ["completed", "Yes"],
  ["intended", null],
  ["denied", null],
])("lets a held answer that is %s through as %s", async (status, text) => {
  const prisma = client({
    externalEffect: { status, request: { to: "Family", message: "Yes" } },
    run: { readPrivate: true },
  });
  expect(await answerForOthers(prisma, "run-1")).toEqual({ text });
});

it("holds an answer that nobody was asked about, but only of a run that knows something", async () => {
  const known = client({ externalEffect: null, run: { readPrivate: true } });
  expect(await answerForOthers(known, "run-1")).toEqual({ text: null });
  const other = client({ externalEffect: null, run: { readPrivate: false } });
  expect(await answerForOthers(other, "run-1")).toBeUndefined();
});

it("holds an approved answer whose text is missing", async () => {
  const prisma = client({
    externalEffect: { status: "approved", request: {} },
    run: { readPrivate: true },
  });
  expect(await answerForOthers(prisma, "run-1")).toEqual({ text: null });
});

const origin = {
  status: "running",
  senderId: "U1",
  replyThreadId: null,
  externalConversation: { conversationId: "D1", provider: "slack", userId: "owner" },
};

it("takes only a direct chat with the owner's own account as private", async () => {
  const linked = client({ messagingIdentity: { userId: "owner" } });
  expect(await onlyOwnerReads(linked, { ...origin, kind: "direct" })).toBe(true);
  expect(await onlyOwnerReads(linked, { ...origin, kind: "mention" })).toBe(false);
  const somebody = client({ messagingIdentity: { userId: "guest" } });
  expect(await onlyOwnerReads(somebody, { ...origin, kind: "direct" })).toBe(false);
  const unknown = client({ messagingIdentity: null });
  expect(await onlyOwnerReads(unknown, { ...origin, kind: "direct" })).toBe(false);
});

it("names the place where other people read an answer", async () => {
  const run = { id: "run-1", trigger: "messaging", originDeviceGrantId: null };
  const own = { externalConversationId: null };
  const block = {
    kind: "channel_message" as const,
    provider: "sendblue",
    channelId: "ch-1",
    fromAddress: "+15551111111",
    fromLabel: "Mia",
    text: "Hi",
    hop: 0,
  };
  const group = client({ messagingChannel: { name: "Family" } });
  expect(await answerAudience(group, run, own, [block])).toBe("Family");
  expect(await answerAudience(group, { ...run, trigger: "user" }, own, [])).toBeUndefined();

  const slack = client({
    externalConversation: { displayName: "#tea", provider: "slack" },
    externalMessage: { ...origin, kind: "mention" },
    messagingIdentity: { userId: "owner" },
  });
  const outside = { externalConversationId: "conv-1" };
  expect(await answerAudience(slack, run, outside, [])).toBe("#tea");
  // The owner wrote here in the app, so the answer stays in the app.
  expect(await answerAudience(slack, { ...run, trigger: "user" }, outside, [])).toBeUndefined();

  const direct = client({
    externalMessage: { ...origin, kind: "direct" },
    messagingIdentity: { userId: "owner" },
  });
  expect(await answerAudience(direct, run, outside, [])).toBeUndefined();
});
