import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoardService,
  COMPUTER_SCREEN_UNAVAILABLE,
  ComputerScreenUnavailableError,
  defaultCatalogModelId,
  NATIVE_HOST_OWNER_MESSAGE,
} from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import { MODEL_ID_MAX_LENGTH, REPLY_QUOTE_MAX_LENGTH } from "@ardurbot/contracts";
import { openScreenCapability } from "@ardurbot/core/node/screen-capability";
import type { PrismaClient } from "@ardurbot/db";
import { DeviceRequestError, IsolationError, Prisma } from "@ardurbot/db";
import {
  HERMES_SOURCE_PIN,
  HERMES_SOURCE_TREE,
} from "@ardurbot/host-runtime/runtimes/hermes-install";
import { createLogger, createTestSink, getLogger, installLogger } from "@ardurbot/logging";
import { RPCHandler } from "@orpc/server/fetch";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceReadResponse } from "./device-read-response.js";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

vi.mock("../../../packages/host-runtime/python/hermes_sources.json", () => ({ default: {} }));

describe("RPC isolation", () => {
  afterEach(() => vi.restoreAllMocks());
  const actor = {
    spaceId: "space",
    userId: "user",
    email: "user@example.test",
    isDeploymentOwner: true,
  };
  async function call(path: string, input: unknown, failure?: Error, caller = actor) {
    const reject = vi.fn().mockRejectedValue(failure);
    const deps = {
      env: { sandboxProvider: "fake", agentRuntime: "scripted" },
      prisma: {
        space: { findUnique: async () => null },
        run: { findFirst: async () => null },
        taughtSkill: { findFirst: async () => null },
        spaceModelPreference: { findFirst: async () => null },
        deploymentSettings: { findUnique: async () => null },
        user: { findUniqueOrThrow: async () => actor },
        bot: {
          findMany: async () => [],
          findFirst: path === "board/send" ? async () => null : reject,
        },
        connection: { findFirstOrThrow: reject },
        chatGroup: { findMany: async () => [] },
        mcpServer: { findMany: async () => [] },
        deviceGrant: { findMany: async () => [] },
        messagingIdentity: { findMany: async () => [] },
      },
      integrationConnections: { list: reject },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const { response } = await handler.handle(
      new Request(`http://fixture.test/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: input }),
      }),
      { prefix: "/rpc", context: { actor: caller } },
    );
    expect(response).toBeDefined();
    return response!;
  }

  it.each([
    ["spaces/list", {}],
    ["bootstrap", {}],
    ["dashboard/connections", {}],
    ["board/send", { workspaceId: "board", id: "work-1", botId: "bot", clientNonce: "test" }],
    ["threads/head", { botId: "bot" }],
  ] as const)("hides lost access in %s", async (path, input) => {
    if (path === "board/send") {
      // The bot disappears after board access succeeds, before the thread is resolved.
      vi.spyOn(BoardService.prototype, "actor").mockResolvedValue("bot:Builder");
      vi.spyOn(BoardService.prototype, "workspace").mockResolvedValue({ id: "board" } as never);
      vi.spyOn(BoardService.prototype, "provider").mockResolvedValue({
        show: async () => ({ status: "open" }),
      } as never);
    }
    const response = await call(path, input, new IsolationError("private detail"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      json: { defined: false, code: "NOT_FOUND", status: 404, message: "Not Found" },
    });
  });

  it("logs only the procedure for an isolation failure, even with request context", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    const logger = createLogger({ service: "api", level: "debug", sinks: [sink] });
    installLogger(logger);
    try {
      await logger.withContext(
        { "user.id": "private-user", "space.id": "private-space", "request.id": "private-id" },
        () => call("threads/head", { botId: "private-bot" }, new IsolationError("private detail")),
      );
      expect(sink.events).toEqual([
        {
          timestamp: expect.any(String),
          "service.name": "api",
          level: "debug",
          message: "rpc threads/head not found",
        },
      ]);
    } finally {
      installLogger(previous);
    }
  });

  it.each([
    ["channelPairing/installations", "Pair and manage chat accounts at home."],
    ["devices/list", "Pair and manage devices from the home owner account."],
  ])("explains the owner requirement for %s", async (path, message) => {
    const response = await call(path, {}, undefined, { ...actor, isDeploymentOwner: false });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ json: { code: "FORBIDDEN", message } });
  });

  it.each([
    [400, "BAD_REQUEST"],
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
    [404, "NOT_FOUND"],
    [409, "CONFLICT"],
  ] as const)("forwards only the public message for status %i", async (status, code) => {
    const error = new DeviceRequestError("Try again.", status, { detail: "private" });
    const response = await call("threads/head", { botId: "bot" }, error);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({
      json: { defined: false, code, status, message: error.message },
    });
  });

  it.each(["threads/head", "briefs/list"])(
    "keeps the device's opaque denial for %s",
    async (path) => {
      const response = await call(path, { botId: "bot" }, new IsolationError("private detail"));
      await expect(deviceReadResponse(response, path)).rejects.toBeInstanceOf(IsolationError);
    },
  );

  it("keeps a non-board 403 distinct from an isolated device read", async () => {
    const response = await call("threads/head", { botId: "bot" }, new DeviceRequestError("Denied"));
    expect(response.status).toBe(403);
    await expect(deviceReadResponse(response, "threads/head")).rejects.toThrow(
      "This view is unavailable from this device.",
    );
  });

  it.each([
    ["threads/head", { botId: "bot" }, new DeviceRequestError("private detail", 429)],
    ["threads/head", { botId: "bot" }, new Error("Resource not found")],
    [
      "threads/head",
      { botId: "bot" },
      new Prisma.PrismaClientKnownRequestError("Unrelated write", {
        code: "P2025",
        clientVersion: "test",
      }),
    ],
    [
      "fleet/details",
      { connectionId: "connection" },
      new Prisma.PrismaClientKnownRequestError("Timeout", { code: "P2024", clientVersion: "test" }),
    ],
  ] as const)("keeps unexpected failures in %s as server errors", async (path, input, error) => {
    const response = await call(path, input, error);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ json: { code: "INTERNAL_SERVER_ERROR" } });
  });
});

describe("Hermes availability", () => {
  beforeEach(() => {
    vi.stubEnv("ARDURBOT_HOST_BRIDGE", "api");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@example.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  async function availability(
    host: { connected: boolean; health: unknown } | null,
    asking: Actor = actor,
  ) {
    const prisma = {
      user: { findMany: vi.fn(async () => [{ id: actor.userId }]) },
      hostRegistration: {
        findUnique: vi.fn(async () => ({ id: "default", userId: actor.userId })),
      },
      spaceModelPreference: { findMany: vi.fn(async () => []) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      hostBridge: { status: vi.fn(async () => host) },
      env: { sandboxProvider: "fake" },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/runtimes/availability", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { runtimeKind: "hermes" } }),
      }),
      { prefix: "/rpc", context: { actor: asking } },
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  it.each([
    [null],
    [
      {
        connected: false,
        health: { capabilities: { providerRelay: 1 }, hermes: { available: true } },
      },
    ],
    [{ connected: true, health: null }],
  ])("reports an unconnected computer when no connected health is available", async (host) => {
    await expect(availability(host)).resolves.toEqual({
      json: expect.objectContaining({
        runtimeKind: "hermes",
        available: false,
        reason: "Host service is not running — open the desktop app.",
      }),
    });
  });

  it("does not tell somebody else to start the owner's computer", async () => {
    await expect(availability(null, { ...actor, isDeploymentOwner: false })).resolves.toEqual({
      json: expect.objectContaining({
        available: false,
        reason: "Only the owner of this server can use this runtime. Choose another runtime.",
      }),
    });
  });

  it("requests an update only when connected health lacks the provider relay", async () => {
    await expect(availability({ connected: true, health: { capabilities: {} } })).resolves.toEqual({
      json: expect.objectContaining({
        runtimeKind: "hermes",
        available: false,
        reason: "Update Ardur on the connected computer for the provider relay.",
      }),
    });
  });
});

describe("Hermes availability without the host bridge", () => {
  beforeEach(() => {
    vi.stubEnv("ARDURBOT_HOST_BRIDGE", "");
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@ardurbot.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  async function availability(users: { id: string }[]) {
    const prisma = {
      user: { findMany: vi.fn(async () => users) },
      hostRegistration: { findUnique: vi.fn(async () => null) },
      spaceModelPreference: { findMany: vi.fn(async () => []) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      hostBridge: { status: vi.fn(async () => null) },
      env: { sandboxProvider: "fake" },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/runtimes/availability", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { runtimeKind: "hermes" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    expect(response.status).toBe(200);
    return response.json() as Promise<{ json: { reason?: string } }>;
  }

  async function withCheckout(kind: "qualified" | "missing", run: () => Promise<void>) {
    const data = await mkdtemp(join(tmpdir(), "hermes-router-"));
    try {
      vi.stubEnv("DATA_DIR", data);
      if (kind === "qualified") {
        const install = join(data, "install");
        await mkdir(join(install, ".venv", "bin"), { recursive: true });
        await writeFile(join(install, ".venv", "bin", "python"), "fixture");
        await writeFile(
          join(install, ".ardur-install.json"),
          JSON.stringify({ pin: HERMES_SOURCE_PIN, tree: HERMES_SOURCE_TREE }),
        );
        vi.stubEnv("ARDUR_HERMES_INSTALL", install);
      } else {
        vi.stubEnv("ARDUR_HERMES_INSTALL", "");
      }
      await run();
    } finally {
      await rm(data, { recursive: true, force: true });
    }
  }

  it("offers Hermes to the owner when this computer has a qualified install", async () => {
    await withCheckout("qualified", async () => {
      const body = await availability([{ id: actor.userId }]);
      expect(body).toEqual({
        json: expect.objectContaining({ runtimeKind: "hermes", available: true }),
      });
      expect(body.json.reason).toBeUndefined();
    });
  });

  it("tells the owner when Hermes is not installed on this computer", async () => {
    await withCheckout("missing", async () => {
      await expect(availability([{ id: actor.userId }])).resolves.toEqual({
        json: expect.objectContaining({
          runtimeKind: "hermes",
          available: false,
          reason: "Hermes is not installed on this computer.",
        }),
      });
    });
  });

  it("keeps Hermes with the single-user host owner", async () => {
    await withCheckout("qualified", async () => {
      await expect(availability([{ id: actor.userId }, { id: "user-2" }])).resolves.toEqual({
        json: expect.objectContaining({
          runtimeKind: "hermes",
          available: false,
          reason: NATIVE_HOST_OWNER_MESSAGE,
        }),
      });
    });
  });
});

describe("account preferences", () => {
  function preferencesDeps(avatarStyle: string) {
    const update = vi.fn().mockResolvedValue({});
    const prisma = {
      userPreferences: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
      user: {
        update,
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "user@example.test",
          name: "Test User",
          avatarStyle,
        }),
      },
      spaceModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/ardurbot-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    return { update, deps, actor, handler: new RPCHandler(createRouter(deps)) };
  }

  it("keeps an unconfigured catalog offline unless explicitly requested", async () => {
    const { actor, deps } = preferencesDeps("robot");
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ results: [] }), {
        headers: { "content-type": "application/json" },
      }),
    );
    deps.remoteConnectors = { fetch } as RouterDeps["remoteConnectors"];
    const handler = new RPCHandler(createRouter(deps));
    const request = async (usePublicCatalog?: boolean) =>
      handler.handle(
        new Request("http://127.0.0.1/rpc/capabilities/catalogSearch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { query: "notion", usePublicCatalog } }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
    const { response } = await request();
    await expect(response.json()).resolves.toEqual({ json: { enabled: false, results: [] } });
    expect(fetch).not.toHaveBeenCalled();
    await request(true);
    expect(fetch).toHaveBeenCalled();
  });

  it("persists and returns the selected avatar style", async () => {
    const { update, actor, handler } = preferencesDeps("organic");

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/preferences/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { avatarStyle: "organic" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { avatarStyle: "organic" },
    });
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ avatarStyle: "organic" }),
    });
  });

  it("rejects avatar styles outside robot|organic", async () => {
    const { update, actor, handler } = preferencesDeps("robot");

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/preferences/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { avatarStyle: "dicebear" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("coerces unknown stored avatar styles to robot on me", async () => {
    const { actor, handler } = preferencesDeps("custom-cdn");

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/me", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: null }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ avatarStyle: "robot" }),
    });
  });
});

describe("model setup gate", () => {
  function modelGateDeps(options: {
    agentRuntime: string;
    deploymentModelKey?: string;
    deploymentModelCredentialCipher?: string;
  }) {
    const prisma = {
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "user@example.test",
          name: "Test User",
          avatarStyle: "robot",
        }),
      },
      spaceModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      deploymentSettings: {
        findUnique: vi
          .fn()
          .mockResolvedValue(
            options.deploymentModelCredentialCipher
              ? { deploymentModelCredentialCipher: options.deploymentModelCredentialCipher }
              : null,
          ),
      },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        agentRuntime: options.agentRuntime,
        defaultProvider: "openrouter",
        defaultModel: "test-model",
        deploymentModelKey: options.deploymentModelKey,
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/ardurbot-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    return { actor, handler: new RPCHandler(createRouter(deps)) };
  }

  async function call(handler: RPCHandler<never>, actor: Actor, path: string, body: unknown) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  it("refuses to start a run when no model is configured", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "pi" });

    const response = await call(handler, actor, "threads/send", {
      botId: "bot-1",
      text: "hello",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "BAD_REQUEST",
        message: "Connect a model to start a run.",
      }),
    });
  });

  it("does not require a model credential for the scripted test runtime", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: false }),
    });
  });

  it("accepts a deployment model key as model configuration", async () => {
    const { actor, handler } = modelGateDeps({
      agentRuntime: "pi",
      deploymentModelKey: "fake-deployment-key",
    });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: false }),
    });
  });

  it("does not accept a stored deployment cipher the executor cannot use", async () => {
    const { actor, handler } = modelGateDeps({
      agentRuntime: "pi",
      deploymentModelCredentialCipher: "legacy-ciphertext",
    });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: true }),
    });
  });

  it("rejects a reply quote without a reply target", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "threads/send", {
      botId: "bot-1",
      text: "hello",
      replyQuote: "just this span",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        data: expect.objectContaining({
          issues: expect.arrayContaining([expect.objectContaining({ path: ["replyQuote"] })]),
        }),
      }),
    });
  });

  it("rejects an over-length reply quote", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "threads/send", {
      botId: "bot-1",
      text: "hello",
      replyToMessageId: "parent-1",
      replyQuote: "x".repeat(REPLY_QUOTE_MAX_LENGTH + 1),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        data: expect.objectContaining({
          issues: expect.arrayContaining([expect.objectContaining({ path: ["replyQuote"] })]),
        }),
      }),
    });
  });
});

describe("thread answer delivery", () => {
  it("accepts a durable answer when the immediate worker wake fails", async () => {
    const answerRunInput = vi.fn().mockResolvedValue(true);
    const enqueue = vi.fn().mockRejectedValue(new Error("job broker unavailable"));
    const sink = createTestSink();
    installLogger(createLogger({ service: "ardurbot-api", sinks: [sink] }));
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          thread: { id: "thread-1" },
          computer: null,
        }),
      },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      events: { answerRunInput },
      jobs: { enqueue },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/ardurbot-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const handler = new RPCHandler(createRouter(deps));

    const { matched, response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/threads/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          json: {
            botId: "bot-1",
            runId: "run-1",
            messageId: "message-1",
            answer: "Paris",
          },
        }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(matched).toBe(true);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(answerRunInput).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
      }),
    );
    expect(enqueue).toHaveBeenCalledOnce();
    expect(sink.events.some((event) => event.message === "thread answer enqueue")).toBe(true);
    installLogger(createLogger({ service: "ardurbot-api", level: "off", sinks: [] }));
  });
});

describe("MCP server deletion", () => {
  it("does not fail when a concurrent credential rotation already removed the old secret", async () => {
    const deleteServer = vi.fn().mockResolvedValue({ id: "server-1" });
    const deleteSecrets = vi.fn().mockResolvedValue({ count: 0 });
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({ id: "server-1", secretId: "old-secret" }),
        delete: deleteServer,
      },
      secret: { deleteMany: deleteSecrets },
      $transaction: vi.fn((operations: Promise<unknown>[]) => Promise.all(operations)),
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/ardurbot-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const handler = new RPCHandler(createRouter(deps));

    const { matched, response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/mcp/servers/remove", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { id: "server-1" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(matched).toBe(true);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(deleteServer).toHaveBeenCalledWith({ where: { id: "server-1" } });
    expect(deleteSecrets).toHaveBeenCalledWith({
      where: {
        id: "old-secret",
        spaceId: "workspace-1",
        userId: "user-1",
      },
    });
  });
});

describe("connections.begin", () => {
  it("reuses a revoked row for the same provider instead of inserting a duplicate", async () => {
    const begin = vi.fn().mockResolvedValue({ state: "gmail-state", authorizationUrl: null });
    const update = vi.fn().mockResolvedValue({
      id: "conn-old",
      connectorId: "composio",
      provider: "gmail",
      displayName: "Gmail",
      status: "pending",
      createdAt: new Date("2026-08-26T00:00:00.000Z"),
    });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const create = vi.fn();
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          $executeRaw: vi.fn().mockResolvedValue(undefined),
          connection: {
            findMany: vi.fn().mockResolvedValue([{ id: "conn-old", status: "revoked" }]),
            update,
            updateMany,
            create,
          },
        };
        return fn(tx);
      }),
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      connectors: {
        managed: vi.fn(() => ({ begin })),
      },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/ardurbot-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const handler = new RPCHandler(createRouter(deps));

    const { matched, response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/connections/begin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          json: {
            connectorId: "composio",
            provider: "gmail",
            displayName: "Gmail",
          },
        }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(matched).toBe(true);
    expect(response.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: "conn-old" },
      data: {
        displayName: "Gmail",
        status: "pending",
        providerRef: null,
        metadata: {},
      },
    });
    await expect(response.json()).resolves.toMatchObject({
      json: { connectionId: "conn-old" },
    });
  });
});

describe("connections.complete", () => {
  it("forwards an optional code to the managed connector", async () => {
    const complete = vi.fn().mockResolvedValue({ connectionRef: "gmail" });
    const connectionReady = vi.fn().mockResolvedValue(true);
    const update = vi.fn().mockResolvedValue({
      id: "conn-1",
      connectorId: "composio",
      provider: "gmail",
      displayName: "Gmail",
      status: "connected",
      createdAt: new Date("2026-08-26T00:00:00.000Z"),
    });
    const prisma = {
      connection: {
        findFirst: vi.fn().mockResolvedValue({
          id: "conn-1",
          connectorId: "composio",
          provider: "gmail",
          displayName: "Gmail",
          providerRef: "gmail-state",
          status: "pending",
          createdAt: new Date("2026-08-26T00:00:00.000Z"),
        }),
        findMany: vi.fn().mockResolvedValue([]),
        update,
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const row = {
          id: "conn-1",
          connectorId: "composio",
          provider: "gmail",
          displayName: "Gmail",
          providerRef: "gmail-state",
          status: "pending",
          createdAt: new Date("2026-08-26T00:00:00.000Z"),
        };
        const tx = {
          $executeRaw: vi.fn().mockResolvedValue(undefined),
          connection: {
            findFirst: vi.fn().mockResolvedValueOnce(row).mockResolvedValueOnce(null),
            findMany: vi.fn().mockResolvedValue([]),
            update: vi
              .fn()
              .mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
                ...row,
                ...data,
              })),
          },
        };
        return fn(tx);
      }),
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      connectors: {
        managed: vi.fn(() => ({ complete, connectionReady })),
      },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/ardurbot-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const handler = new RPCHandler(createRouter(deps));

    const { matched, response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/connections/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          json: {
            connectionId: "conn-1",
            code: "123456",
          },
        }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(matched).toBe(true);
    expect(response.status).toBe(200);
    expect(complete).toHaveBeenCalledWith(
      { state: "gmail-state", code: "123456" },
      expect.objectContaining({ spaceId: "workspace-1", userId: "user-1" }),
    );
    expect(connectionReady).toHaveBeenCalled();
  });
});

describe("updater owner gate", () => {
  function updaterDeps() {
    const prisma = {
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "user@example.test",
          name: "Test User",
          avatarStyle: "robot",
        }),
      },
      spaceModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        gitSha: "deadbeef",
        updaterUrl: undefined,
        updaterToken: undefined,
      },
      dataDir: "/tmp/ardurbot-router-test",
    } as unknown as RouterDeps;
    return { deps, handler: new RPCHandler(createRouter(deps)) };
  }

  it("forbids non-owners from updater status", async () => {
    const { handler } = updaterDeps();
    const actor = {
      spaceId: "workspace-1",
      userId: "user-2",
      email: "member@example.test",
      isDeploymentOwner: false,
    } satisfies Actor;

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/updater/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: null }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBe(403);
  });

  it("lets the deployment owner read status without applying git", async () => {
    const { handler } = updaterDeps();
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "owner@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/updater/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: null }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.json.supported).toBe(false);
    expect(["source", "compose"]).toContain(body.json.installKind);
    expect(Array.isArray(body.json.manualCommands)).toBe(true);
  });

  it("refuses apply when the sidecar is not configured", async () => {
    const { handler } = updaterDeps();
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "owner@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/updater/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: {} }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    const body = await response.json();
    const message = JSON.stringify(body);
    expect(message).toMatch(/sidecar/i);
    expect(message).not.toMatch(/git (fetch|merge|pull)/i);
  });
});

describe("computer screen url", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@example.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const computerRow = {
    id: "computer-1",
    screenGeneration: 3,
    kind: "e2b",
    scope: "team",
    state: "running",
    providerRef: "sandbox-ref-1",
    homeKey: "home-1",
    controlHolder: "none",
    controlLeaseId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
    controlRunId: null,
  };

  const callScreenUrl = async (
    connectScreen: () => Promise<unknown>,
    updateMany = vi.fn(),
    change = {},
  ) => {
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          screenGeneration: 2,
          thread: { id: "thread-1" },
          computer: { ...computerRow, ...change },
        }),
      },
      computer: { updateMany },
      computerExecutionLease: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      sandbox: { connectScreen },
      jobs: { enqueue: vi.fn().mockResolvedValue(undefined) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "e2b",
      },
      dataDir: "/tmp/ardurbot-router-test",
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/computer/screenUrl", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { botId: "bot-1" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return { response, updateMany };
  };

  it("issues lifecycle-bound capabilities for managed-provider screens too", async () => {
    const { response } = await callScreenUrl(async () => ({
      url: "https://screen.example/vnc.html?token=fake-token",
    }));
    expect(response.status).toBe(200);
    const { json } = await response.json();
    const url = new URL(json.url);
    expect(url.origin).toBe("http://127.0.0.1:5173");
    expect(openScreenCapability(url.pathname, "fake-test-secret")).toMatchObject({
      scope: {
        botId: "bot-1",
        computerId: "computer-1",
        botGeneration: 2,
        computerGeneration: 3,
        controlLeaseId: null,
      },
      target: { hostname: "screen.example", interactive: false },
    });
  });

  it("keeps the screen for the person in control while a turn saves the files", async () => {
    const connect = async () => ({ url: "desktop://screen/computer-1" });
    const saving = await callScreenUrl(connect, vi.fn(), { state: "suspending" });
    await expect(saving.response.json()).resolves.toEqual({ json: { url: null } });
    const inControl = await callScreenUrl(connect, vi.fn(), {
      state: "suspending",
      controlHolder: "user",
      controlLeaseId: "lease-1",
      controlLeaseExpiresAt: new Date(Date.now() + 60_000),
      controlBotId: "bot-1",
    });
    const { json } = await inControl.response.json();
    expect(json.url).toContain("desktop://screen/computer-1");
  });

  it("returns desktop provider screen URLs without sealing them", async () => {
    const { response } = await callScreenUrl(async () => ({
      url: "desktop://screen/computer-1",
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: { url: "desktop://screen/computer-1?view_only=true" },
    });
  });

  it("clears the row instead of 500ing when the provider says the sandbox is gone", async () => {
    const { response, updateMany } = await callScreenUrl(() =>
      Promise.reject(
        Object.assign(new Error("Sandbox is probably not running anymore"), {
          name: "SandboxNotFoundError",
        }),
      ),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { url: null } });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        providerRef: "sandbox-ref-1",
        state: "running",
        screenGeneration: 3,
      },
      data: { state: "stopped", providerRef: null },
    });
  });

  it("keeps a transport blip an error and leaves the row alone", async () => {
    const { response, updateMany } = await callScreenUrl(() =>
      Promise.reject(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })),
    );
    expect(response.status).toBe(500);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("returns a recoverable conflict when the screen is temporarily busy", async () => {
    const { response, updateMany } = await callScreenUrl(() =>
      Promise.reject(new ComputerScreenUnavailableError()),
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "CONFLICT",
        message: COMPUTER_SCREEN_UNAVAILABLE,
      }),
    });
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("integration setup authorization", () => {
  it.each([
    { owner: false, configured: false, needsSetup: false },
    { owner: true, configured: false, needsSetup: true },
    { owner: true, configured: true, needsSetup: false },
  ])(
    "offers server setup only to an owner without configured providers: %j",
    async ({ owner, configured, needsSetup }) => {
      const lookup = vi.fn(async () => configured);
      const deps = {
        prisma: {},
        env: { webOrigin: "https://example.test" },
        integrationSettings: { configured: lookup },
      } as unknown as RouterDeps;
      const handler = new RPCHandler(createRouter(deps));
      const { response } = await handler.handle(
        new Request("https://example.test/rpc/integrationSetup/get", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: null }),
        }),
        {
          prefix: "/rpc",
          context: {
            actor: {
              userId: "user",
              spaceId: "space",
              email: "user@example.test",
              isDeploymentOwner: owner,
            },
          },
        },
      );
      const result = (await response.json()).json;
      expect(result).toMatchObject({ canConfigure: owner, needsSetup });
      if (!owner) {
        expect(result.providers).toEqual([]);
        expect(lookup).not.toHaveBeenCalled();
      }
    },
  );

  it("rejects provider credentials from a non-owner before verification or persistence", async () => {
    const save = vi.fn();
    const deps = {
      prisma: {},
      env: { webOrigin: "https://example.test" },
      integrationSettings: { save },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const { response } = await handler.handle(
      new Request("https://example.test/rpc/integrationSetup/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { provider: "composio", apiKey: "fake-key" } }),
      }),
      {
        prefix: "/rpc",
        context: {
          actor: {
            userId: "member",
            spaceId: "space",
            email: "member@example.test",
            isDeploymentOwner: false,
          },
        },
      },
    );
    expect(response.status).toBe(403);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("interrupted computer reservation release", () => {
  function fixture() {
    const order: string[] = [];
    const computerUpdate = {
      findFirst: vi.fn(async () => ({ id: "update-1", computerId: "computer-1" })),
      updateMany: vi.fn(async () => {
        order.push("operation");
        return { count: 1 };
      }),
    };
    const computer = {
      updateMany: vi.fn(async () => {
        order.push("computer");
        return { count: 1 };
      }),
    };
    const prisma = { computer, computerUpdate, $transaction: vi.fn(async (fn) => fn(prisma)) };
    const handler = new RPCHandler(
      createRouter({ prisma, env: { sandboxProvider: "fake" } } as unknown as RouterDeps),
    );
    const call = async (owner: boolean, workersStopped?: boolean) =>
      handler.handle(
        new Request("http://127.0.0.1/rpc/computer/releaseInterrupted", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { id: "update-1", workersStopped } }),
        }),
        {
          prefix: "/rpc",
          context: {
            actor: {
              spaceId: "space-1",
              userId: "user-1",
              email: "user@example.test",
              isDeploymentOwner: owner,
            },
          },
        },
      );
    return { prisma, computer, computerUpdate, order, call };
  }
  it.each([
    { owner: false, stopped: true, status: 403 },
    { owner: true, stopped: false, status: 400 },
    { owner: true, stopped: undefined, status: 400 },
  ])(
    "requires owner authorization and an explicit stopped-workers assertion: %j",
    async ({ owner, stopped, status }) => {
      const { call, prisma } = fixture();
      const { response } = await call(owner, stopped);
      expect(response.status).toBe(status);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );
  it("atomically releases only an interrupted reservation in the owner's workspace", async () => {
    const { call, computer, computerUpdate, order } = fixture();
    const { response } = await call(true, true);
    expect(response.status).toBe(200);
    expect(computerUpdate.findFirst).toHaveBeenCalledWith({
      where: {
        id: "update-1",
        status: "interrupted",
        computer: { spaceId: "space-1", bots: { some: { userId: "user-1", archivedAt: null } } },
      },
    });
    expect(computerUpdate.updateMany).toHaveBeenCalledWith({
      where: { id: "update-1", status: "interrupted" },
      data: { status: "failed" },
    });
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: { id: "computer-1", maintenanceId: "update-1" },
      data: { maintenanceId: null, state: "error" },
    });
    expect(order).toEqual(["operation", "computer"]);
  });
});

describe("model credential persistence", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@example.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  function persistDeps(options?: { envDefaultModel?: string }) {
    const upsert = vi.fn().mockResolvedValue({ id: "preference" });
    const finish = vi.fn();
    const begin = vi.fn();
    const tx = {
      bot: { findMany: vi.fn(async () => []) },
      userModelCredential: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockImplementation(async ({ data }: { data: { provider: string } }) => ({
          id: "cred-1",
          userId: actor.userId,
          provider: data.provider,
          label: data.provider,
          secretId: "secret-1",
          supportsImages: false,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        })),
      },
      secret: {
        create: vi.fn().mockResolvedValue({}),
        findFirst: vi.fn().mockResolvedValue({ ciphertext: "cipher" }),
      },
      spaceModelPreference: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        upsert,
      },
    };
    const deps = {
      prisma: {
        $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
        userModelCredential: { findFirst: vi.fn().mockResolvedValue(null) },
        spaceModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      },
      secrets: {
        put: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "cipher" }),
        load: vi.fn().mockReturnValue(
          JSON.stringify({
            type: "oauth",
            access: "fixture-access",
            refresh: "fixture-refresh",
            expires: 0,
          }),
        ),
      },
      oauthLogins: {
        begin,
        finish,
      },
      env: {
        defaultProvider: "openrouter",
        defaultModel: options?.envDefaultModel ?? "openai/gpt-5.6-luna",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        agentRuntime: "pi",
      },
    } as unknown as RouterDeps;
    return { upsert, begin, finish, deps, tx, handler: new RPCHandler(createRouter(deps)) };
  }

  async function call(handler: RPCHandler<never>, path: string, body: unknown): Promise<Response> {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  it.each([undefined, "gpt-4.1", "gpt-4.1-mini"])(
    "chooses a default only for an omitted API-key model choice %s",
    async (modelId) => {
      const { upsert, handler } = persistDeps();
      const response = await call(handler, "models/connect", {
        provider: "openai",
        apiKey: "test-credential",
        modelId,
      });
      expect(response.status).toBe(200);
      const expected = modelId ?? defaultCatalogModelId("openai");
      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ modelId: expected }),
          update: expect.objectContaining({ modelId: expected }),
        }),
      );
      await expect(response.json()).resolves.toEqual({
        json: expect.objectContaining({ modelId: expected }),
      });
    },
  );

  it.each([undefined, "gpt-5.6-luna", "gpt-6-sol"])(
    "preserves an explicit completed Codex OAuth choice %s",
    async (modelId) => {
      const { upsert, finish, handler } = persistDeps();
      finish.mockImplementation(async (_loginId, _actor, persist) => ({
        status: "connected",
        value: await persist({
          provider: "openai-codex",
          modelId,
          credential: {
            type: "oauth",
            access: "test-access",
            refresh: "test-refresh",
            expires: Date.now() + 60_000,
          },
          signal: new AbortController().signal,
        }),
      }));
      const response = await call(handler, "models/finishOAuth", { loginId: "test-login" });
      expect(response.status).toBe(200);
      const expected = modelId ?? "gpt-6-astra";
      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ modelId: expected }),
          update: expect.objectContaining({ modelId: expected }),
        }),
      );
    },
  );

  it.each([undefined, "", "gpt-5.6-luna", "gpt-6-sol"])(
    "sets a default without replacing explicit choice %s",
    async (modelId) => {
      const { tx, upsert, handler } = persistDeps();
      tx.userModelCredential.findFirst.mockResolvedValue({
        id: "cred-1",
        provider: "openai-codex",
        label: "Connection",
        secretId: "secret-1",
      } as never);
      const response = await call(handler, "models/setDefault", {
        provider: "openai-codex",
        modelId,
      });
      expect(response.status).toBe(200);
      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ modelId: modelId || "gpt-6-astra" }),
        }),
      );
    },
  );

  it("saves the explicitly chosen connection instead of the newest one", async () => {
    const { tx, upsert, handler } = persistDeps();
    tx.userModelCredential.findFirst.mockResolvedValue({
      id: "chosen",
      provider: "openai-codex",
      label: "Connection",
      secretId: "secret-1",
    } as never);
    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: "gpt-6-sol",
      credentialId: "chosen",
    });
    expect(response.status).toBe(200);
    expect(tx.userModelCredential.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: actor.userId, provider: "openai-codex", id: "chosen" },
      }),
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ credentialId: "chosen", modelId: "gpt-6-sol" }),
      }),
    );
  });

  it("refuses a foreign connection without falling back to another credential", async () => {
    const { tx, upsert, handler } = persistDeps();
    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: "gpt-6-sol",
      credentialId: "foreign",
    });
    expect(response.status).toBe(404);
    expect(tx.userModelCredential.findFirst).toHaveBeenCalledOnce();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("refuses an unknown model before changing the default", async () => {
    const { tx, upsert, handler } = persistDeps();
    tx.userModelCredential.findFirst.mockResolvedValue({
      id: "cred-1",
      provider: "openai-codex",
      label: "Connection",
      secretId: "secret-1",
    } as never);
    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: "unknown",
      credentialId: "cred-1",
    });
    expect(response.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(["copy-provider", "provider-a", "openai", "openrouter"])(
    "connects uncatalogued API model ids for %s",
    async (provider) => {
      const { handler, upsert } = persistDeps();
      const response = await call(handler, "models/connect", {
        provider,
        modelId: "vendor/custom-model",
        apiKey: "fake-model-key",
      });
      expect(response.status).toBe(200);
      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ modelId: "vendor/custom-model" }),
        }),
      );
    },
  );
  it("sets an uncatalogued default on the chosen API-key connection", async () => {
    const { deps, tx, upsert } = persistDeps();
    tx.userModelCredential.findFirst.mockResolvedValue({
      id: "chosen",
      provider: "duplicate-provider",
      secretId: "secret-1",
      label: "Chosen",
    } as never);
    vi.mocked(deps.secrets.load).mockReturnValue("fake-model-key");
    const response = await call(new RPCHandler(createRouter(deps)), "models/setDefault", {
      provider: "duplicate-provider",
      modelId: "newer/selected",
      credentialId: "chosen",
    });
    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ credentialId: "chosen", modelId: "newer/selected" }),
      }),
    );
  });
  describe.each(["connect", "setDefault", "beginOAuth"])("models/%s id validation", (route) => {
    it.each([
      { name: "over-long", modelId: "m".repeat(MODEL_ID_MAX_LENGTH + 1) },
      { name: "NUL", modelId: "vendor/\u0000model" },
      { name: "tab", modelId: "vendor/\tmodel" },
      { name: "line break", modelId: "vendor/\nmodel" },
      { name: "leading line break", modelId: "\nmodel" },
      { name: "trailing carriage return", modelId: "model\r" },
      { name: "delete", modelId: "vendor/\u007fmodel" },
      { name: "C1 control", modelId: "vendor/\u0085model" },
    ])("refuses $name ids before side effects", async ({ modelId }) => {
      const { deps, tx, upsert, begin } = persistDeps();
      tx.userModelCredential.findFirst.mockResolvedValue({
        id: "chosen",
        provider: "copy-provider",
        secretId: "secret-1",
        label: "Chosen",
      } as never);
      vi.mocked(deps.secrets.load).mockReturnValue("fake-model-key");
      const response = await call(new RPCHandler(createRouter(deps)), `models/${route}`, {
        provider: "copy-provider",
        modelId,
        apiKey: "fake-model-key",
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ json: { message: "Choose a model." } });
      expect(upsert).not.toHaveBeenCalled();
      expect(tx.userModelCredential.create).not.toHaveBeenCalled();
      expect(deps.secrets.put).not.toHaveBeenCalled();
      expect(deps.prisma.$transaction).not.toHaveBeenCalled();
      expect(begin).not.toHaveBeenCalled();
    });
  });
  it("refuses unreadable credentials with a friendly message before changing defaults", async () => {
    const { deps, tx, upsert } = persistDeps();
    tx.userModelCredential.findFirst.mockResolvedValue({
      id: "chosen",
      provider: "openai",
      secretId: "secret-1",
      label: "Chosen",
    } as never);
    vi.mocked(deps.secrets.load).mockImplementation(() => {
      throw new Error("unreadable fixture");
    });
    const response = await call(new RPCHandler(createRouter(deps)), "models/setDefault", {
      provider: "openai",
      modelId: "gpt-4.1",
      credentialId: "chosen",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ json: { message: "Connect that model first." } });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("edits only the explicitly chosen API-key connection", async () => {
    const { handler, deps, tx } = persistDeps();
    const chosen = {
      id: "chosen",
      provider: "openai",
      label: "Chosen",
      secretId: "old-secret",
      userId: actor.userId,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    deps.prisma.userModelCredential.findFirst = vi.fn().mockResolvedValue(chosen);
    tx.userModelCredential.findFirst.mockResolvedValue(chosen);
    const update = vi.fn().mockResolvedValue({ ...chosen, secretId: "secret-1" });
    Object.assign(tx.userModelCredential, { update, count: vi.fn().mockResolvedValue(0) });
    Object.assign(tx, { userVoiceCredential: { count: vi.fn().mockResolvedValue(0) } });
    Object.assign(tx.secret, { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) });
    const response = await call(handler, "models/connect", {
      provider: "openai",
      modelId: "gpt-4.1",
      apiKey: "test-credential",
      credentialId: "chosen",
      label: "Chosen",
    });
    expect(response.status).toBe(200);
    expect(tx.userModelCredential.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: actor.userId, provider: "openai", id: "chosen" },
      }),
    );
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "chosen" } }));
  });

  it("rejects a raw API key for a sign-in-only model before persistence", async () => {
    const { handler, deps, upsert } = persistDeps();
    const response = await call(handler, "models/connect", {
      provider: "openai-codex",
      modelId: "gpt-6-sol",
      apiKey: "test-credential",
    });
    expect(response.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it("rejects a foreign connection edit before encrypting a replacement key", async () => {
    const { handler, deps, upsert } = persistDeps();
    const response = await call(handler, "models/connect", {
      provider: "openai",
      modelId: "gpt-4.1",
      apiKey: "test-credential",
      credentialId: "foreign",
    });
    expect(response.status).toBe(404);
    expect(upsert).not.toHaveBeenCalled();
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it.each(["missing", "unreadable"])(
    "does not advertise a %s stored credential as ready",
    async (state) => {
      const { deps } = persistDeps();
      deps.prisma.userModelCredential = {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "connection",
            provider: "openai",
            label: "Connection",
            secretId: "secret-1",
            preferences: [],
          },
        ]),
      } as never;
      deps.prisma.secret = {
        findMany: vi
          .fn()
          .mockResolvedValue(state === "missing" ? [] : [{ id: "secret-1", ciphertext: "cipher" }]),
      } as never;
      deps.secrets.load = vi.fn().mockImplementation(() => {
        throw new Error("Cannot decrypt fixture");
      });
      const response = await call(new RPCHandler(createRouter(deps)), "models/credentials", {});
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ json: [{ id: "connection", hasKey: false }] });
    },
  );

  it("still rejects an invalid connection before persistence", async () => {
    const { upsert, handler } = persistDeps();
    const response = await call(handler, "models/connect", {
      provider: "openai-codex",
      modelId: "gpt-5.3-codex-spark",
      apiKey: "short",
    });
    expect(response.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("rejects Anthropic OAuth begin before invoking the login service", async () => {
    const { begin, handler } = persistDeps();
    const response = await call(handler, "models/beginOAuth", { provider: "anthropic" });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Reconnect with an API key.");
    expect(begin).not.toHaveBeenCalled();
  });

  it("rejects Anthropic OAuth finish before storing or encrypting credentials", async () => {
    const { finish, handler, deps, upsert } = persistDeps();
    finish.mockImplementation(async (_loginId, _actor, persist) => ({
      status: "connected",
      value: await persist({
        provider: "anthropic",
        credential: { type: "oauth", access: "test-access", refresh: "test-refresh", expires: 1 },
        signal: new AbortController().signal,
      }),
    }));
    const response = await call(handler, "models/finishOAuth", { loginId: "legacy-login" });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Reconnect with an API key.");
    expect(deps.secrets.put).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(["anthropic", "openai-codex", "openai-compatible"])(
    "rejects serialized credentials at the %s API-key route without persistence",
    async (provider) => {
      const { deps, handler, upsert } = persistDeps();
      for (const apiKey of [
        JSON.stringify({
          type: "oauth",
          access: "test-access",
          refresh: "test-refresh",
          expires: 1,
        }),
        JSON.stringify({ access: "test-access", refresh: "test-refresh", expires: 1 }),
        JSON.stringify({ claudeAiOauth: { accessToken: "test-access" } }),
        '{"type":"oauth",',
      ]) {
        const response = await call(handler, "models/connect", {
          provider,
          apiKey,
          baseUrl: "http://localhost:8000/v1",
          modelId: "test-model",
        });
        expect(response.status).toBe(400);
        const body = await response.text();
        expect(body).toContain("API key");
        expect(body).not.toContain("test-access");
      }
      expect(deps.secrets.put).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
    },
  );

  it("still connects Anthropic API keys", async () => {
    const { handler, deps } = persistDeps();
    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "fake-api-key",
      modelId: "claude-opus-5",
    });
    expect(response.status).toBe(200);
    expect(deps.secrets.put).toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ json: { provider: "anthropic", hasKey: true } });
  });

  it.each([true, false])(
    "reports stored Anthropic OAuth for reconnection (legacy: %s)",
    async (legacy) => {
      const { deps } = persistDeps();
      const findMany = vi.fn().mockResolvedValue([{ id: "secret-1", ciphertext: "encrypted" }]);
      deps.prisma.userModelCredential = {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "credential-1",
            provider: "anthropic",
            label: "Anthropic",
            secretId: "secret-1",
            preferences: [],
          },
        ]),
      } as never;
      deps.prisma.secret = { findMany } as never;
      deps.secrets.load = vi.fn().mockReturnValue(
        JSON.stringify({
          ...(legacy ? {} : { type: "oauth" }),
          access: "test-access",
          refresh: "test-refresh",
          expires: 1,
        }),
      );
      const response = await call(new RPCHandler(createRouter(deps)), "models/credentials", {});
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({
        json: [{ provider: "anthropic", hasKey: false, connectionIssue: "api-key-required" }],
      });
      expect(JSON.stringify(body)).not.toContain("test-access");
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: ["secret-1"] }, userId: actor.userId, spaceId: null },
        }),
      );
    },
  );

  it("does not persist a stringified null model id from subscription sign-in", async () => {
    const { upsert, finish, handler } = persistDeps();
    finish.mockImplementation(async (_loginId, _actor, persist) => ({
      status: "connected" as const,
      value: await persist({
        status: "connected",
        provider: "github-copilot",
        modelId: "null",
        label: "Copilot",
        credential: {
          type: "oauth",
          access: "access-token",
          refresh: "refresh-token",
          expires: Date.now() + 60_000,
        },
        signal: new AbortController().signal,
      }),
    }));

    const response = await call(handler, "models/finishOAuth", { loginId: "login-1" });
    expect(response.status).toBe(200);
    const persisted = upsert.mock.calls[0]?.[0] as {
      create: { modelId: string | null };
      update: { modelId: string | null };
    };
    expect(persisted.create.modelId).not.toBe("null");
    expect(persisted.create.modelId).toBeTruthy();
    expect(persisted.update.modelId).toBe(persisted.create.modelId);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        provider: "github-copilot",
        modelId: persisted.create.modelId,
      }),
    });
  });

  it("rejects an unknown provider and missing model instead of storing null", async () => {
    const { upsert, handler } = persistDeps({ envDefaultModel: "null" });

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: undefined,
    });
    expect(response.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });
});
