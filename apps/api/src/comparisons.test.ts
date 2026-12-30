import type { ComparisonDeps } from "@ardurbot/adapters";
import { ComparisonError } from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import { ComparisonExportSchema, RuntimePinError } from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import { expect, it, vi } from "vitest";
import { createComparisons } from "./comparisons.js";

it("requires membership before every comparison read, start, merge, preview and export", async () => {
  const findUnique = vi.fn(async () => null);
  const resolvePin = vi.fn();
  const api = createComparisons({
    prisma: { spaceMember: { findUnique } } as unknown as PrismaClient,
    resolvePin,
  } as ComparisonDeps);
  const actor = { spaceId: "foreign", userId: "owner" } as Actor;
  for (const call of [
    () => api.list(actor),
    () => api.get(actor, "id"),
    () => api.export(actor, "id"),
    () => api.preview(actor, {} as never),
    () => api.create(actor, {} as never),
    () => api.merge(actor, {} as never),
    () => api.previewMerge(actor, { id: "id", botId: "bot" }),
  ])
    await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(resolvePin).not.toHaveBeenCalled();
});
it("versions provenance exports and requires the complete frozen comparison shape", () => {
  expect(
    ComparisonExportSchema.safeParse({
      format: "ardurbot.comparison",
      version: 1,
      exportedAt: new Date().toISOString(),
      comparison: { results: [] },
    }).success,
  ).toBe(false);
});

it("passes on the reason of a refused comparison, but no other error's text", async () => {
  const actor = { spaceId: "space", userId: "owner" } as Actor;
  const api = (error: Error) =>
    createComparisons({
      prisma: {
        spaceMember: { findUnique: async () => ({ id: "member" }) },
        bot: {
          findFirstOrThrow: async () => {
            throw error;
          },
        },
      } as unknown as PrismaClient,
      resolvePin: vi.fn(),
    } as unknown as ComparisonDeps);
  const input = {
    coordinatorBotId: "a",
    participantBotIds: ["a", "b"],
    text: "One task",
    artifactIds: [],
    reserveMerge: false,
    clientNonce: "nonce",
  };
  const missing = new RuntimePinError({
    kind: "problem",
    code: "pin-model-unavailable",
    reason: "The chosen model is not available.",
    pin: { runtimeKind: "codex", provider: "openai", modelId: "m", credentialId: null },
  } as unknown as ConstructorParameters<typeof RuntimePinError>[0]);
  await expect(api(missing).preview(actor, input as never)).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "The chosen model is not available.",
  });
  await expect(
    api(new ComparisonError("Look at a new preview first.")).preview(actor, input as never),
  ).rejects.toMatchObject({ code: "CONFLICT", message: "Look at a new preview first." });

  const secret = new Error("connect to 10.0.0.5 failed");
  await expect(api(secret).preview(actor, input as never)).rejects.toBe(secret);
});
