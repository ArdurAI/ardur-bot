import type { AdapterContext, ComputerRef, SandboxProvider } from "@ardurbot/adapter-kit";
import type { PrismaClient } from "@ardurbot/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertCanProvision,
  ComputerConnections,
  ConnectedSandboxProvider,
  MissingComputerConnectionError,
  MissingComputerProviderError,
} from "./computer-connections.js";
import { fakePodmanSupervisor } from "./docker-test-supervisor.js";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { createRunSandbox, HostAwareSandbox, owningSandbox } from "./host-aware-sandbox.js";
import { createKubernetesApi } from "./kubernetes-client.js";
import { FakeKubernetesApi } from "./kubernetes-test-api.js";
import { NoneSandboxProvider } from "./none-sandbox.js";

const daytonaSdk = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@daytona/sdk", () => ({
  Daytona: class Daytona {
    get = daytonaSdk.get;
  },
  DaytonaNotFoundError: class DaytonaNotFoundError extends Error {},
  DaytonaProcessExecutionTimeoutError: class DaytonaProcessExecutionTimeoutError extends Error {},
  SandboxState: { STARTED: "started", STOPPED: "stopped", ARCHIVED: "archived" },
}));
vi.mock("./kubernetes-client.js", () => ({ createKubernetesApi: vi.fn() }));
const context = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "owner",
  signal: new AbortController().signal,
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function fixture(metadata: Record<string, unknown>) {
  const row = {
    id: "saved",
    metadata,
    secretId: "encrypted",
    userId: "owner",
    updatedAt: new Date(0),
  };
  const prisma = {
    connection: {
      findFirst: vi.fn(async ({ where }) =>
        where.id === "saved" && where.spaceId === "space" ? row : null,
      ),
    },
    secret: {
      findFirst: vi.fn(
        async (): Promise<{ id: string; ciphertext: string } | null> => ({
          id: "encrypted",
          ciphertext: "opaque-ciphertext",
        }),
      ),
    },
  };
  const secrets = { load: vi.fn(() => JSON.stringify({ inline: "credential-placeholder" })) };
  const connections = new ComputerConnections(prisma as unknown as PrismaClient, secrets, {
    supervisorUrl: "http://supervisor.test",
  });
  return {
    prisma,
    secrets,
    connections,
    provider: new ConnectedSandboxProvider(new NoneSandboxProvider(), connections),
  };
}

it("rebuilds providers in every resolver when the persisted revision changes", async () => {
  const { prisma, connections } = fixture({
    engine: "docker",
    socket: "unix:///fixture/first.sock",
  });
  const worker = new ComputerConnections(prisma as unknown as PrismaClient, { load: () => "" }, {});
  const first = await connections.resolve("saved", context);
  const workerFirst = await worker.resolve("saved", context);
  prisma.connection.findFirst.mockResolvedValue({
    id: "saved",
    metadata: { engine: "docker", socket: "unix:///fixture/second.sock" },
    secretId: "encrypted",
    userId: "owner",
    updatedAt: new Date(1),
  });
  expect(await connections.resolve("saved", context)).not.toBe(first);
  expect(await worker.resolve("saved", context)).not.toBe(workerFirst);
});
it("rebuilds a provider when credential metadata changes within the same timestamp", async () => {
  const { prisma, connections } = fixture({
    engine: "docker",
    socket: "unix:///fixture/docker.sock",
  });
  const first = await connections.resolve("saved", context);
  prisma.connection.findFirst.mockResolvedValue({
    id: "saved",
    metadata: {
      engine: "docker",
      socket: "unix:///fixture/docker.sock",
      hostSecretId: "afdf5a2e-09f0-42c9-917e-35c45f34db37",
    },
    secretId: "encrypted",
    userId: "owner",
    updatedAt: new Date(0),
  });
  expect(await connections.resolve("saved", context)).not.toBe(first);
});

describe("saved computer connections", () => {
  it("reports a deleted connection as missing even after its provider was cached", async () => {
    const { connections, prisma } = fixture({ engine: "docker" });
    await connections.resolve("saved", context);
    prisma.connection.findFirst.mockResolvedValue(null);
    await expect(connections.resolve("saved", context)).rejects.toBeInstanceOf(
      MissingComputerConnectionError,
    );
  });

  it("preserves lookup failures rather than reporting a missing connection", async () => {
    const { connections, prisma } = fixture({ engine: "docker" });
    const error = new Error("Connection lookup failed");
    prisma.connection.findFirst.mockRejectedValue(error);
    await expect(connections.resolve("saved", context)).rejects.toBe(error);
  });

  it("does not report existing connections with unavailable credentials as missing", async () => {
    const { connections, prisma } = fixture({ engine: "kubernetes", context: "kind-local" });
    prisma.secret.findFirst.mockResolvedValue(null);
    const error = await connections.resolve("saved", context).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(MissingComputerConnectionError);
  });

  it.each([undefined, "saved"])(
    "forwards history cwd options through connection %s and preserves execution defaults",
    async (connectionId) => {
      const { connections } = fixture({ engine: "podman" });
      const fallback = new FakeSandboxProvider();
      const connected = new FakeSandboxProvider();
      const fallbackCwd = vi.spyOn(fallback, "resolveCommandCwd");
      const connectedCwd = vi.spyOn(connected, "resolveCommandCwd");
      vi.spyOn(connections, "resolve").mockResolvedValue(connected);
      const provider = new ConnectedSandboxProvider(fallback, connections);
      const computer: ComputerRef = {
        id: "computer",
        providerRef: "ref",
        botId: "bot",
        kind: "fake",
        connectionId,
      };
      const routed = connectionId ? connectedCwd : fallbackCwd;
      await expect(
        provider.resolveCommandCwd(computer, undefined, context, { activate: false }),
      ).resolves.toBe("/home/ardurbot");
      expect(routed).toHaveBeenLastCalledWith(computer, undefined, context, { activate: false });
      await provider.resolveCommandCwd(computer, "project", context);
      expect(routed).toHaveBeenLastCalledWith(computer, "project", context);
      expect(connectionId ? fallbackCwd : connectedCwd).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "saved"])(
    "reports the Git observation capability from the provider owning connection %s",
    async (connectionId) => {
      const { connections } = fixture({ engine: "podman" });
      const fallback = new FakeSandboxProvider();
      const connected: SandboxProvider = new FakeSandboxProvider();
      connected.gitChanges = async () => ({ kind: "unavailable" });
      vi.spyOn(connections, "resolve").mockResolvedValue(connected);
      const provider = new ConnectedSandboxProvider(fallback, connections);
      const computer: ComputerRef = {
        id: "computer",
        providerRef: "ref",
        botId: "bot",
        kind: "fake",
        connectionId,
      };
      // Neither the fallback nor a routed provider without gitChanges can serve it.
      expect(await provider.canObserveGit!(computer, context)).toBe(connectionId !== undefined);
      const { connections: plainConnections } = fixture({ engine: "docker" });
      vi.spyOn(plainConnections, "resolve").mockResolvedValue(new FakeSandboxProvider());
      expect(
        await new ConnectedSandboxProvider(fallback, plainConnections).canObserveGit!(
          { ...computer, connectionId: "saved" },
          context,
        ),
      ).toBe(false);
    },
  );

  it("routes a saved Podman computer even when the deployment default is none", async () => {
    vi.stubGlobal("fetch", fakePodmanSupervisor(context));
    const { provider, secrets } = fixture({ engine: "podman", socket: "/tmp/podman.sock" });
    const computer = await provider.provision(
      { botId: "bot", homePath: "/unused", connectionId: "saved", imageProfile: "developer" },
      context,
    );
    expect(computer).toMatchObject({
      kind: "docker",
      connectionId: "saved",
      imageProfile: "developer",
    });
    await provider.writeFile(
      computer,
      { path: "saved.txt", content: new TextEncoder().encode("retained") },
      context,
    );
    expect(new TextDecoder().decode(await provider.readFile(computer, "saved.txt", context))).toBe(
      "retained",
    );
    await provider.destroy(computer, context);
    expect(secrets.load).not.toHaveBeenCalled();
  });

  it("rejects a connection from another space before accessing its credentials", async () => {
    const { connections, secrets, prisma } = fixture({
      engine: "kubernetes",
      context: "kind-local",
    });
    await expect(
      connections.resolve("saved", { ...context, spaceId: "other" }),
    ).rejects.toBeInstanceOf(MissingComputerConnectionError);
    expect(secrets.load).not.toHaveBeenCalled();
    expect(prisma.secret.findFirst).not.toHaveBeenCalled();
  });

  it("decrypts kubeconfig only for the API client and never puts it in the pod", async () => {
    const api = new FakeKubernetesApi();
    vi.mocked(createKubernetesApi).mockResolvedValue(api);
    const { provider, prisma, secrets } = fixture({ engine: "kubernetes", context: "kind-local" });
    try {
      const computer = await provider.provision(
        { botId: "bot", homePath: "/unused", connectionId: "saved" },
        context,
      );
      expect(prisma.secret.findFirst).toHaveBeenCalledWith({
        where: { id: "encrypted", spaceId: "space", userId: "owner" },
      });
      expect(secrets.load).toHaveBeenCalledWith("opaque-ciphertext", "encrypted");
      expect(createKubernetesApi).toHaveBeenCalledWith(
        { inline: "credential-placeholder" },
        "ardurbot",
        "kind-local",
      );
      expect(JSON.stringify([...api.objects.values()])).not.toContain("credential-placeholder");
      await provider.destroy(computer, context);
    } finally {
      api.dispose();
    }
  });
});

function daytonaHandle(id: string) {
  return {
    id,
    state: "stopped",
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    computerUse: { stop: vi.fn(async () => undefined) },
    getUserHomeDir: vi.fn(async () => "/home/daytona"),
    getWorkDir: vi.fn(async () => "/home/daytona"),
    process: { executeCommand: vi.fn(async () => ({ exitCode: 0, result: "ok" })) },
  };
}

it("reuses one Daytona, E2B, and Box provider so a stop and a command share the handle cache", async () => {
  const keys = { e2bApiKey: "e2b-test", daytonaApiKey: "daytona-test", boxApiKey: "box-test" };
  const created = createRunSandbox("docker", {
    prisma: {} as PrismaClient,
    secrets: { load: () => "" },
    ...keys,
  });
  expect(created).toBeInstanceOf(HostAwareSandbox);
  const sandbox = created as HostAwareSandbox;
  const e2b = await sandbox.owner({ kind: "e2b" }, context);
  const box = await sandbox.owner({ kind: "box" }, context);
  const daytona = await sandbox.owner({ kind: "daytona" }, context);
  expect(await sandbox.owner({ kind: "e2b" }, context)).toBe(e2b);
  expect(await sandbox.owner({ kind: "box" }, context)).toBe(box);
  expect(await sandbox.owner({ kind: "daytona" }, context)).toBe(daytona);
  const cache = (daytona as unknown as { boxes: Map<string, ReturnType<typeof daytonaHandle>> })
    .boxes;
  const cached = daytonaHandle("sandbox");
  cached.state = "started";
  cache.set("sandbox", cached);
  const reconnect = daytonaHandle("sandbox");
  daytonaSdk.get.mockResolvedValue(reconnect);
  const computer: ComputerRef = {
    id: "sandbox",
    providerRef: "sandbox",
    botId: "bot",
    kind: "daytona",
  };
  await sandbox.stop(computer, context);
  expect(cached.stop).toHaveBeenCalledOnce();
  expect(cache.has("sandbox")).toBe(false);
  expect(daytonaSdk.get).not.toHaveBeenCalled();
  const events = [];
  for await (const event of sandbox.execute(computer, { argv: ["echo", "ok"] }, context))
    events.push(event);
  expect(await sandbox.owner({ kind: "daytona" }, context)).toBe(daytona);
  expect((daytona as unknown as { boxes: Map<string, unknown> }).boxes).toBe(cache);
  expect(daytonaSdk.get).toHaveBeenCalledOnce();
  expect(reconnect.start).toHaveBeenCalledOnce();
  expect(cached.start).not.toHaveBeenCalled();
  expect(events).toContainEqual({ type: "stdout", data: "ok" });
  expect(events).toContainEqual({ type: "exit", code: 0 });
});

it("treats Docker without its supervisor token as not configured on another deployment", async () => {
  vi.stubEnv("VITEST", "");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("ARDURBOT_ALLOW_DEV_SECRETS", "");
  vi.stubEnv("SANDBOX_SUPERVISOR_TOKEN", "");
  try {
    const sandbox = createRunSandbox("e2b-emulator", {
      prisma: {} as PrismaClient,
      secrets: { load: () => "" },
    }) as ConnectedSandboxProvider;
    await expect(owningSandbox(sandbox, { kind: "docker" }, context)).rejects.toThrow(
      "This computer runs on Docker, which is not configured here. Reset it in Settings, Computers to start it on this deployment's engine, or configure Docker again.",
    );
    const keepAlive = sandbox.keepAlive({ id: "c", botId: "b", kind: "docker", providerRef: "r" });
    await expect(keepAlive).rejects.toBeInstanceOf(MissingComputerProviderError);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("never tells the operator to Reset when the deployment's own provider has no key", async () => {
  const sandbox = createRunSandbox("e2b", {
    prisma: {} as PrismaClient,
    secrets: { load: () => "" },
  }) as ConnectedSandboxProvider;
  await expect(owningSandbox(sandbox, { kind: "daytona" }, context)).rejects.toThrow(
    "This computer runs on Daytona, which is not configured here. Configure Daytona again.",
  );
});

it("explains a computer saved while the server had no computers", () => {
  expect(new MissingComputerProviderError("none").message).toBe(
    "This bot was created while the server had no computers. Once a computer provider is set up, reset the bot's computer in Settings, Computers.",
  );
});

it("names the paired desktop, not the server's own platform, when the host is missing", async () => {
  // Disagrees with this test runner's own platform, so a fallback to process.platform is
  // caught regardless of which OS runs the suite.
  const [injectedLabel, named] =
    process.platform === "darwin"
      ? (["This computer", "your own computer"] as const)
      : (["This Mac", "your Mac"] as const);
  const sandbox = new HostAwareSandbox(
    new FakeSandboxProvider(),
    new FakeSandboxProvider(),
    async () => false,
    async () => injectedLabel,
  );
  await expect(
    owningSandbox(sandbox, { kind: "desktop", connectionId: null }, context),
  ).rejects.toThrow(
    `This server is not set up to use ${named}, so this bot cannot work there. Reset its computer in Settings, Computers to start it on this deployment's engine.`,
  );
});

it("names the paired desktop, not the server's own platform, for a stale host computer on a non-Docker deployment", async () => {
  // Pick a paired platform that always disagrees with this test runner's own platform, so a
  // fallback to process.platform is caught regardless of which OS runs the suite.
  const pairedPlatform = process.platform === "darwin" ? "linux" : "darwin";
  const named = pairedPlatform === "darwin" ? "your Mac" : "your own computer";
  const sandbox = createRunSandbox("e2b", {
    e2bApiKey: "e2b-test",
    prisma: {
      hostRegistration: { findUnique: async () => ({ platform: pairedPlatform }) },
    } as unknown as PrismaClient,
    secrets: { load: () => "" },
  }) as ConnectedSandboxProvider;
  await expect(owningSandbox(sandbox, { kind: "desktop" }, context)).rejects.toThrow(
    `This server is not set up to use ${named}, so this bot cannot work there. Reset its computer in Settings, Computers to start it on this deployment's engine.`,
  );
});

it.each([
  ["e2b", { e2bApiKey: "fixture-key" } as const],
  ["daytona", { daytonaApiKey: "fixture-key" } as const],
  ["box", { boxApiKey: "fixture-key" } as const],
] as const)(
  "offers no Git observation for a %s computer through the production Docker composition",
  async (kind, keys) => {
    vi.stubEnv("ARDURBOT_HOST_BRIDGE", "");
    // The production Docker stack nests wrappers: HostAwareSandbox routes to a
    // ConnectedSandboxProvider, which owns the engine provider that must answer.
    const sandbox = createRunSandbox("docker", {
      supervisorUrl: "http://127.0.0.1:1",
      supervisorToken: "fixture",
      prisma: {
        deploymentSettings: { findUnique: async () => ({ computerHost: "this-mac" }) },
        hostRegistration: { findUnique: async () => null },
      } as unknown as PrismaClient,
      secrets: { load: () => "" },
      ...keys,
    });
    try {
      const computer: ComputerRef = { id: "c", botId: "bot", kind, providerRef: "ref" };
      expect(await sandbox.canObserveGit!(computer, context)).toBe(false);
      await expect(sandbox.gitChanges!(computer, {}, context)).resolves.toEqual({
        kind: "unavailable",
      });
      // The paired desktop host still offers the observation.
      expect(await sandbox.canObserveGit!({ ...computer, kind: "desktop" }, context)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("offers Git observation for a running Docker computer whose provider has the reader", async () => {
  vi.stubEnv("ARDURBOT_HOST_BRIDGE", "");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("supervisor unreachable");
    }),
  );
  const sandbox = createRunSandbox("docker", {
    supervisorUrl: "http://127.0.0.1:1",
    supervisorToken: "fixture",
    prisma: {
      deploymentSettings: { findUnique: async () => ({ computerHost: "this-mac" }) },
      hostRegistration: { findUnique: async () => null },
    } as unknown as PrismaClient,
    secrets: { load: () => "" },
  });
  try {
    const computer: ComputerRef = { id: "c", botId: "bot", kind: "docker", providerRef: "ref" };
    expect(await sandbox.canObserveGit!(computer, context)).toBe(true);
    await expect(sandbox.gitChanges!(computer, {}, context)).resolves.toEqual({
      kind: "unavailable",
    });
    expect(await sandbox.canObserveGit!({ ...computer, kind: "desktop" }, context)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it("runs a hosted deployment's own computers on its one default provider", async () => {
  for (const [kind, keys] of [
    ["e2b", { e2bApiKey: "e2b-test" }],
    ["daytona", { daytonaApiKey: "daytona-test" }],
    ["box", { boxApiKey: "box-test" }],
  ] as const) {
    const sandbox = createRunSandbox(kind, {
      prisma: {} as PrismaClient,
      secrets: { load: () => "" },
      ...keys,
    }) as ConnectedSandboxProvider;
    expect(await sandbox.owner({ kind }, context)).toBe(await sandbox.owner({}, context));
  }
});

describe("asking a destination before a move", () => {
  afterEach(() => vi.useRealTimers());

  it("waits for a download it has heard of, but not for silence", async () => {
    vi.useFakeTimers();
    const provider = new FakeSandboxProvider();
    const slow = (heard: boolean) =>
      Object.assign(provider, {
        canProvision: async (_request: unknown, asked: AdapterContext) => {
          if (heard) await asked.onComputerImageProgress?.(null);
          return new Promise<boolean>((resolve, reject) => {
            asked.signal.addEventListener("abort", () => reject(asked.signal.reason));
            setTimeout(() => resolve(true), 10 * 60_000);
          });
        },
      });
    const silent = assertCanProvision(slow(false), {}, context);
    const refused = expect(silent).rejects.toThrow("did not answer");
    await vi.advanceTimersByTimeAsync(20_000);
    await refused;

    const downloading = assertCanProvision(slow(true), {}, context);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await expect(downloading).resolves.toBeUndefined();
  });
});
