import type { PrismaClient } from "@ardurbot/db";
import { afterEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ inspect: vi.fn(), owner: vi.fn(), integrations: vi.fn() }));
vi.mock("@ardurbot/adapters", () => ({ nativeHostOwner: fake.owner }));
vi.mock("@ardurbot/host-runtime/host-environment", () => ({
  getHostEnvironment: async () => ({ env: { PATH: "/fixture/bin" } }),
  inspectHostEnvironment: fake.inspect,
}));
vi.mock("@ardurbot/host-runtime/runtimes/claude-code-runtime", () => ({
  probeClaude: async () => ({ runtimeKind: "claude-code", available: false, models: [] }),
}));
vi.mock("@ardurbot/host-runtime/runtimes/codex-app-server-runtime", () => ({
  probeCodex: async () => ({ runtimeKind: "codex-app-server", available: false, models: [] }),
}));

import { runsToolPrograms, sourceHostIntegrations, sourceHostStatus } from "./host-status.js";

const prisma = {
  deploymentSettings: { findUnique: async () => ({ computerHost: "this-mac" }) },
} as unknown as PrismaClient;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
it("shows source host inventory to its sole owner without offering a paired disconnect", async () => {
  fake.owner.mockResolvedValue(true);
  fake.inspect.mockResolvedValue({
    tools: [{ name: "gh", status: "signed in" }],
    diagnostic:
      "Your login shell profile failed to load (zsh, exit 1); commands run with a default PATH",
  });
  expect(await sourceHostStatus(prisma, "owner", "docker")).toMatchObject({
    configured: false,
    connected: true,
    health: {
      environment: { tools: [{ name: "gh", status: "signed in" }] },
    },
  });
  expect(await sourceHostStatus(prisma, "owner", "docker")).not.toBeNull();
  expect(fake.inspect).toHaveBeenCalledOnce();
  expect(fake.inspect).toHaveBeenCalledWith(expect.any(Promise), false);
});
it("answers the status without waiting for the sign-ins of slow tools", async () => {
  fake.owner.mockResolvedValue(true);
  fake.integrations.mockReturnValue(new Promise(() => undefined));
  expect(await sourceHostStatus(prisma, "owner", "docker")).not.toBeNull();
  // A program that was slow once must not count as failed for as long as the rest is kept.
  for (const state of ["unavailable", "needs-sign-in"]) {
    fake.integrations.mockResolvedValue([{ id: "azure", state }]);
    expect(await sourceHostIntegrations(prisma, "owner", "docker")).toMatchObject([{ state }]);
  }
});
it("starts tool programs only in the installed app, for its owner, with nothing paired", async () => {
  const paired = vi.fn(async (): Promise<{ id: string } | null> => null);
  const db = { ...prisma, hostRegistration: { findUnique: paired } } as unknown as PrismaClient;
  fake.owner.mockResolvedValue(true);
  // A server with one person whose bots work on the computer it runs on.
  expect(await sourceHostStatus(db, "owner", "docker")).not.toBeNull();
  expect(await runsToolPrograms(db, "owner", "docker")).toBe(false);
  vi.stubEnv("ARDURBOT_LOCAL_WORKER", "true");
  expect(await runsToolPrograms(db, "owner", "desktop")).toBe(true);
  paired.mockResolvedValue({ id: "default" });
  expect(await runsToolPrograms(db, "owner", "desktop")).toBe(false);
  paired.mockResolvedValue(null);
  fake.owner.mockResolvedValue(false);
  expect(await runsToolPrograms(db, "other", "desktop")).toBe(false);
});
it("never probes a packaged API container, another user's host, or a container-only deployment", async () => {
  vi.stubEnv("ARDURBOT_HOST_BRIDGE", "api");
  expect(await sourceHostStatus(prisma, "owner", "docker")).toBeNull();
  vi.stubEnv("ARDURBOT_HOST_BRIDGE", "");
  fake.owner.mockResolvedValue(false);
  expect(await sourceHostStatus(prisma, "other", "docker")).toBeNull();
  expect(await sourceHostIntegrations(prisma, "other", "docker")).toBeNull();
  fake.owner.mockResolvedValue(true);
  expect(await sourceHostStatus(prisma, "owner", "fake")).toBeNull();
  expect(fake.inspect).not.toHaveBeenCalled();
  expect(fake.integrations).not.toHaveBeenCalled();
});

vi.mock("@ardurbot/host-runtime/host-integrations", () => ({
  inspectHostIntegrations: fake.integrations,
}));
