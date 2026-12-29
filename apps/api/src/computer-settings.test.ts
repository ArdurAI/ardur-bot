import { DockerSandboxProvider, EncryptedSecretStore } from "@ardurbot/adapters";
import {
  ComputerConnectionSettingsSchema,
  ComputerEngineUnavailableError,
} from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import {
  computerEngineInfo,
  listComputerConnections,
  saveComputerConnection,
  validateComputerConfiguration,
  validateRuntimeComputerConfiguration,
} from "./computer-settings.js";

const context = {
  operationId: "settings",
  traceId: "settings",
  spaceId: "space",
  userId: "owner",
  signal: new AbortController().signal,
};
describe("computer connection settings", () => {
  it.each(["fake", "e2b", "daytona", "box"])(
    "allows moving pi from the host back to the deployment's %s sandbox",
    async (deploymentKind) => {
      const prisma = {} as PrismaClient;
      for (const connectionId of [null, undefined]) {
        const configuration = {
          botId: "bot",
          destination: "sandbox" as const,
          connectionId,
          confirmed: true,
        };
        await expect(
          validateRuntimeComputerConfiguration(
            prisma,
            {
              runtimeKind: "pi",
              computer: { kind: "desktop", connectionId: null, spaceId: "space" },
            },
            configuration,
            deploymentKind,
            true,
          ),
        ).resolves.toBeUndefined();
        await expect(
          validateRuntimeComputerConfiguration(
            prisma,
            {
              runtimeKind: "hermes",
              computer: { kind: "desktop", connectionId: null, spaceId: "space" },
            },
            configuration,
            deploymentKind,
            true,
          ),
        ).rejects.toMatchObject({ data: { code: "computer-unsupported" } });
      }
    },
  );
  it.each(["desktop", "none", "unknown"])(
    "refuses a deployment sandbox move without a known non-host provider: %s",
    async (deploymentKind) => {
      await expect(
        validateRuntimeComputerConfiguration(
          {} as PrismaClient,
          {
            runtimeKind: "pi",
            computer: { kind: "desktop", connectionId: null, spaceId: "space" },
          },
          { botId: "bot", destination: "sandbox", connectionId: null, confirmed: true },
          deploymentKind,
          true,
        ),
      ).rejects.toThrow("Set up a container for isolated work.");
    },
  );
  it.each(["docker", "podman", "kubernetes", "ssh"] as const)(
    "still requires a container for an explicit %s connection on a hosted deployment",
    async (engine) => {
      const findFirst = vi.fn(async () => ({ metadata: { engine } }));
      const prisma = { connection: { findFirst } } as unknown as PrismaClient;
      const result = validateRuntimeComputerConfiguration(
        prisma,
        {
          runtimeKind: "pi",
          computer: { kind: "desktop", connectionId: null, spaceId: "space" },
        },
        { botId: "bot", destination: "sandbox", connectionId: "saved", confirmed: true },
        "e2b",
        true,
      );
      if (engine === "ssh")
        await expect(result).rejects.toThrow("Set up a container for isolated work.");
      else await expect(result).resolves.toBeUndefined();
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: "saved", spaceId: "space", connectorId: "computer" },
      });
    },
  );
  it("accepts an explicit confirmed sandbox even when the host is the deployment default", async () => {
    const prisma = {
      deploymentSettings: { findUnique: vi.fn(async () => ({ computerHost: "this-mac" })) },
    } as unknown as PrismaClient;
    const configuration = await validateComputerConfiguration(prisma, "space", {
      botId: "bot",
      destination: "sandbox",
      connectionId: null,
      confirmed: true,
    });
    await expect(
      validateRuntimeComputerConfiguration(
        prisma,
        {
          runtimeKind: "pi",
          computer: { kind: "desktop", connectionId: null, spaceId: "space" },
        },
        configuration,
        "docker",
        true,
      ),
    ).resolves.toBeUndefined();
    await expect(
      validateRuntimeComputerConfiguration(
        prisma,
        {
          runtimeKind: "hermes",
          computer: { kind: "desktop", connectionId: null, spaceId: "space" },
        },
        configuration,
        "docker",
        true,
      ),
    ).rejects.toMatchObject({ data: { code: "computer-unsupported" } });
  });
  it("returns the saved connection state without an owner-only engine probe", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "engine",
        displayName: "Local engine",
        status: "error",
        metadata: { engine: "docker" },
      },
    ]);
    const prisma = { connection: { findMany } } as unknown as PrismaClient;
    expect(await listComputerConnections(prisma, "space")).toMatchObject([
      { id: "engine", name: "Local engine", status: "error" },
    ]);
    expect(findMany).toHaveBeenCalledWith({ where: { spaceId: "space", connectorId: "computer" } });
  });
  it("validates confirmation and workspace ownership before any mutation", async () => {
    const findFirst = vi.fn(async () => null);
    const prisma = { connection: { findFirst } } as unknown as PrismaClient;
    await expect(
      validateComputerConfiguration(prisma, "space", {
        botId: "bot",
        imageProfile: "developer",
        connectionId: "foreign",
        confirmed: false,
      }),
    ).rejects.toThrow("Continue?");
    expect(findFirst).not.toHaveBeenCalled();
    await expect(
      validateComputerConfiguration(prisma, "space", {
        botId: "bot",
        imageProfile: "developer",
        connectionId: "foreign",
        confirmed: true,
      }),
    ).rejects.toThrow("available computer connection");
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "foreign", spaceId: "space", connectorId: "computer" },
    });
  });
  it("refuses the deployment default for any computer while This Mac is that default", async () => {
    const update = vi.fn();
    const prisma = {
      deploymentSettings: {
        findUnique: vi.fn(async () => ({ computerHost: "this-mac" })),
      },
      computer: { update },
      computerUpdate: { create: vi.fn() },
      connection: { findFirst: vi.fn() },
    } as unknown as PrismaClient;
    const move = {
      botId: "bot",
      imageProfile: "base" as const,
      connectionId: null,
      confirmed: true as const,
    };
    for (const provider of ["docker", "desktop"])
      await expect(validateComputerConfiguration(prisma, "space", move, provider)).rejects.toThrow(
        "Moving a computer onto the machine running Ardur is not available yet. Choose a saved connection or keep the current engine.",
      );
    // Leaving the connection out keeps the computer where it is, so nothing is refused.
    const { connectionId: _, ...stay } = move;
    await expect(validateComputerConfiguration(prisma, "space", stay, "docker")).resolves.toEqual(
      stay,
    );
    expect(update).not.toHaveBeenCalled();
    expect(prisma.computerUpdate.create).not.toHaveBeenCalled();
    expect(prisma.connection.findFirst).not.toHaveBeenCalled();
  });
  it("accepts an empty connection when Docker is the deployment default", async () => {
    const prisma = {
      deploymentSettings: { findUnique: async () => ({ computerHost: "docker" }) },
      connection: { findFirst: vi.fn() },
    } as unknown as PrismaClient;
    await expect(
      validateComputerConfiguration(prisma, "space", {
        botId: "bot",
        imageProfile: "base",
        connectionId: null,
        confirmed: true,
      }),
    ).resolves.toMatchObject({ connectionId: null, confirmed: true });
    expect(prisma.connection.findFirst).not.toHaveBeenCalled();
  });
  it.each([
    [{ engine: "docker", endpoint: "tcp://127.0.0.1:2376" }, "Choose client TLS certificates"],
    [{ engine: "ssh" }, "Choose an SSH host and user."],
    [
      { engine: "ssh", ssh: { host: "machine", user: "me", authentication: "private-key" } },
      "Choose an SSH key",
    ],
  ])("refuses incomplete settings with a reason people can read: %j", async (settings, reason) => {
    await expect(
      saveComputerConnection(
        { prisma: {} as PrismaClient, secrets: new EncryptedSecretStore("test-only-key") },
        { name: "Workshop", settings: ComputerConnectionSettingsSchema.parse(settings) },
        context,
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining(reason) });
  });
  it("stores a generic engine socket without a credential or provider-specific variable", async () => {
    const create = vi.fn(async ({ data }) => ({ id: "connection", ...data }));
    const tx = { connection: { create }, secret: { create: vi.fn() } };
    const prisma = {
      $transaction: async (work: (db: typeof tx) => unknown) => work(tx),
    } as unknown as PrismaClient;
    await saveComputerConnection(
      { prisma, secrets: new EncryptedSecretStore("test-only-key") },
      {
        name: "Local",
        settings: ComputerConnectionSettingsSchema.parse({
          engine: "podman",
          socket: "unix:///tmp/podman.sock",
        }),
      },
      context,
    );
    expect(create.mock.calls[0]![0].data.metadata).toMatchObject({
      engine: "podman",
      socket: "unix:///tmp/podman.sock",
    });
    expect(tx.secret.create).not.toHaveBeenCalled();
  });
});

it("returns the actionable engine reason as a client-visible service failure", async () => {
  const failure = new ComputerEngineUnavailableError({
    error: "engine-unavailable",
    engine: "docker",
    socket: "/fixture/docker.sock",
  });
  const probe = vi.spyOn(DockerSandboxProvider.prototype, "engineInfo").mockRejectedValue(failure);
  try {
    await expect(
      computerEngineInfo({ prisma: {} as PrismaClient, env: {} }, null, context),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", message: failure.message });
  } finally {
    probe.mockRestore();
  }
});
