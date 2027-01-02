import { EventEmitter } from "node:events";
import type { Auth } from "@ardurbot/auth";
import type { PrismaClient } from "@ardurbot/db";
import { expect, it, vi } from "vitest";
import { answerPasswordReset, ownerPasswordReset } from "./owner-password-reset.js";

function bench(ownerUserId: string | null, email = "owner@example.test") {
  const createVerificationValue = vi.fn(async (_value: Record<string, unknown>) => undefined);
  const prisma = {
    deploymentSettings: { findUnique: async () => ({ ownerUserId }) },
    user: { findUnique: async () => ({ id: ownerUserId, email }) },
  } as unknown as PrismaClient;
  const auth = { $context: { internalAdapter: { createVerificationValue } } } as unknown as Auth;
  return { createVerificationValue, reset: ownerPasswordReset(prisma, auth) };
}

it("makes a token for ten minutes, only for the owner", async () => {
  const { createVerificationValue, reset } = bench("user-1");
  const before = Date.now();
  expect(await reset.account()).toBe("owner@example.test");
  const token = await reset.token();
  const [saved] = createVerificationValue.mock.calls[0]!;
  expect(saved).toMatchObject({ identifier: `reset-password:${token}`, value: "user-1" });
  const lifetime = (saved.expiresAt as Date).getTime() - before;
  expect(lifetime).toBeGreaterThanOrEqual(600_000);
  expect(lifetime).toBeLessThan(610_000);
});

it.each([
  ["nobody owns the server", bench(null)],
  ["the owner comes from a chat app", bench("user-2", "person@messaging.invalid")],
])("makes no token when %s", async (_case, { createVerificationValue, reset }) => {
  expect(await reset.account()).toBeNull();
  expect(await reset.token()).toBeNull();
  expect(createVerificationValue).not.toHaveBeenCalled();
});

it("answers the questions of the app and ignores every other message", async () => {
  const send = vi.fn();
  const app = Object.assign(new EventEmitter(), { send });
  const reset = {
    account: vi.fn(async () => "owner@example.test"),
    token: vi.fn(async () => Promise.reject(new Error("database away"))),
  };
  answerPasswordReset(app as unknown as NodeJS.Process, reset);
  for (const message of [null, "token", { id: "1" }, { passwordReset: "answer", id: "1" }])
    app.emit("message", message);
  app.emit("message", { passwordReset: "account", id: "2" });
  app.emit("message", { passwordReset: "token", id: "3" });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls.map(([message]) => message)).toEqual([
    { passwordReset: "answer", id: "2", value: "owner@example.test" },
    { passwordReset: "answer", id: "3", value: null },
  ]);
});
