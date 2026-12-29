import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PrismaClient } from "@ardurbot/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";

const REACHED = "stop the start here";
let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "adopt-computers-"));
  vi.stubEnv("DATABASE_URL", "postgres://fixture.invalid/ardurbot");
  vi.stubEnv("BETTER_AUTH_SECRET", "test-auth-secret-that-is-long-enough");
  vi.stubEnv("ENCRYPTION_KEY", "0".repeat(64));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

/** Only what the start needs before it changes computers; changing them ends the start. */
function start(sandboxProvider: string) {
  const updateMany = vi.fn(async () => {
    throw new Error(REACHED);
  });
  const prisma = {
    instanceIdentity: { findUnique: async () => ({ id: "home" }) },
    bot: { findMany: async () => [] },
    deploymentSettings: { upsert: async () => ({ signupPolicyInitialized: true }) },
    computer: { updateMany },
  } as unknown as PrismaClient;
  return {
    updateMany,
    app: createApp({ prisma, sandboxProvider, dataDir, wakeupDriver: "memory" }),
  };
}

describe("computers saved without a provider, when the API starts", () => {
  it("saves nothing when the provider name is not known", async () => {
    const { updateMany, app } = start("dokcer");
    await expect(app).rejects.toThrow('Unknown SANDBOX_PROVIDER "dokcer"');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("gives them a provider that is known", async () => {
    const { updateMany, app } = start("docker");
    await expect(app).rejects.toThrow(REACHED);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { kind: "docker" } }));
  });
});
