import { describe, expect, it, vi } from "vitest";
import {
  acknowledgeBotMessageInput,
  buildCompletionReviewPrompt,
  expireHeldBotMessages,
} from "./bot-comms.js";

describe("completion review cue", () => {
  it("keeps the trusted cue independent of editable sender text", () => {
    const prompt = buildCompletionReviewPrompt("<bot_message>task data</bot_message>");
    expect(prompt.split("\n")[0]).toBe(
      "Review the completed assignment and decide the next step for this goal.",
    );
    expect(prompt).toContain("<bot_message>task data</bot_message>");
  });
});

it("refuses an unsupported acknowledgement mode before touching the database", async () => {
  await expect(
    acknowledgeBotMessageInput(
      {} as never,
      {
        runId: "run",
        leaseFence: 1,
        deliveryIds: ["delivery"],
        mode: "unsupported" as never,
      },
      ["delivery"],
    ),
  ).rejects.toThrow("Unsupported bot message input acknowledgement mode");
});

it("bounds receipt callbacks even when a runtime supplies duplicate and excess IDs", async () => {
  await expect(
    acknowledgeBotMessageInput(
      {} as never,
      {
        runId: "run",
        leaseFence: 1,
        deliveryIds: Array.from({ length: 33 }, (_, index) => `delivery-${index}`),
        mode: "initial",
      },
      [],
    ),
  ).rejects.toThrow("Too many bot message receipt IDs");
});

describe("held bot message expiry", () => {
  it.each([
    { state: "held", retryState: "held", retryEffect: "intended", count: 1 },
    { state: "held", retryState: "denied", retryEffect: "denied", count: 0 },
    { state: "delivered", retryState: "delivered", retryEffect: "approved", count: 1 },
    { state: "delivered", retryState: "delivered", retryEffect: "executing", count: 0 },
    { state: "delivered", retryState: "expired", retryEffect: "failed", count: 0 },
  ])(
    "counts only committed expirations for $state retried as $retryState / $retryEffect",
    async ({ state, retryState, retryEffect, count }) => {
      const row = {
        id: "delivery",
        senderThreadId: "sender",
        recipientThreadId: "recipient",
      };
      let delivery = {
        ...row,
        state,
        expiresAt: new Date(0),
        approvalEffectId: "approval",
        delegationId: "delegation",
      };
      const request = {
        deliveryId: delivery.id,
        authorityFingerprint: "authority",
        requestedEffects: [],
        preparationOnly: false,
      };
      let effectStatus = state === "held" ? "intended" : "approved";
      let attempts = 0;
      const committed: string[] = [];
      const prisma = {
        botMessageDelivery: {
          findMany: vi
            .fn()
            .mockResolvedValueOnce(state === "held" ? [row] : [])
            .mockResolvedValueOnce(state === "delivered" ? [row] : []),
        },
        $transaction: async (work: (tx: unknown) => unknown) => {
          let staged = delivery;
          const audits: string[] = [];
          const result = await work({
            $queryRaw: vi.fn(),
            botMessageDelivery: {
              findUnique: async () => staged,
              findUniqueOrThrow: async () => staged,
              update: async ({ data }: { data: { state: string } }) => {
                staged = { ...staged, ...data };
                return staged;
              },
            },
            externalEffect: {
              findUnique: async () => ({ status: effectStatus, request }),
              updateMany: async ({ where }: { where: { status: string } }) => ({
                count: where.status === effectStatus ? 1 : 0,
              }),
            },
            run: { findFirst: async () => null },
            thread: { update: async () => ({ nextEventSeq: 1 }) },
            event: {
              create: async ({ data }: { data: { type: string } }) => {
                audits.push(data.type);
                return data;
              },
            },
          });
          // Fail at commit, after the callback has already staged the expiration.
          if (++attempts === 1) {
            expect(staged.state).toBe("expired");
            expect(audits).toEqual(["bot.message.expired"]);
            delivery = { ...delivery, state: retryState };
            effectStatus = retryEffect;
            throw Object.assign(new Error("commit conflict"), { code: "P2034" });
          }
          delivery = staged;
          committed.push(...audits);
          return result;
        },
      };
      await expect(expireHeldBotMessages(prisma as never, new Date(1))).resolves.toBe(count);
      expect(attempts).toBe(2);
      expect(delivery.state).toBe(count ? "expired" : retryState);
      expect(committed).toEqual(count ? ["bot.message.expired"] : []);
    },
  );
});
