import { randomBytes } from "node:crypto";
import { mcpSignInDiagnostic } from "@ardurbot/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { integrationFailure } from "./integration-lifecycle.js";
import { captureIntegrationManifest } from "./integration-manifest.js";
import { allowlistDrift, McpConnector } from "./mcp-connector.js";
import { McpOAuthBroker, StoredMcpOAuthProvider } from "./mcp-oauth.js";
import { serverFirstMcpFixture } from "./mcp-test-db.js";
import { EncryptedSecretStore } from "./secrets.js";

function fixtureConnector(
  db: Record<string, unknown>,
  secrets: ConstructorParameters<typeof McpConnector>[1],
  options?: ConstructorParameters<typeof McpConnector>[2],
  oauth?: ConstructorParameters<typeof McpConnector>[3],
) {
  return new McpConnector(serverFirstMcpFixture(db) as never, secrets, options, oauth);
}

afterEach(() => vi.unstubAllGlobals());

const SERVER = {
  id: "server-1",
  slug: "demo",
  transport: "streamable_http",
  endpoint: "https://mcp.example.test/mcp",
  secretId: null,
  args: [],
  revision: 1,
  enabled: true,
};

const LOCAL_ENDPOINT = "http://localhost:8123/api/mcp";

const ASSIGNMENT = {
  botId: "bot-1",
  serverId: "server-1",
  spaceId: "w1",
  userId: "u1",
  allowAllTools: false,
  needsReview: false,
  allowedTools: [
    "echo",
    "__catalog_search",
    "__catalog_load",
    "__catalog_execute",
    ...Array.from({ length: 30 }, (_, index) => `tool_${index}`),
    ...Array.from({ length: 30 }, (_, index) => `tool_${String(index).padStart(2, "0")}`),
  ],
  server: SERVER,
};

const TEST_NETWORK = {
  // Read the global per call so a fetch stubbed after construction still wins.
  fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
  resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
};

function logicalHref(input: string | URL | Request, init?: RequestInit): string {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? String(input) : input.url,
  );
  const host = new Headers(input instanceof Request ? input.headers : init?.headers).get("host");
  if (host) url.host = host;
  return url.href;
}

function mcpFetch(
  state: {
    failNext: boolean;
    initializations: number;
    headers?: Record<string, string>[];
    tools?: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>;
    calls?: string[];
  },
  expectedUrl = "https://mcp.example.test/mcp",
) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    state.headers?.push(Object.fromEntries(request.headers.entries()));
    if (logicalHref(input, init) !== expectedUrl)
      throw new Error(`Unexpected request: ${logicalHref(input, init)}`);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (state.failNext) return new Response("boom", { status: 500 });
    const message = JSON.parse(await request.text()) as {
      id?: number;
      method?: string;
      params?: { name?: string };
    };
    if (message.method === "initialize") {
      state.initializations += 1;
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1" },
        },
      });
    }
    if (message.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: state.tools ?? [{ name: "echo", inputSchema: { type: "object" } }],
        },
      });
    }
    if (message.method === "tools/call") {
      if (message.params?.name) state.calls?.push(message.params.name);
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    }
    return new Response(null, { status: 202 });
  });
}

describe("MCP connector session cache", () => {
  it("blocks imported servers until required credentials exist and resolves bearer variable names from the encrypted store", async () => {
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const network = mcpFetch(state);
    vi.stubGlobal("fetch", network);
    const server = {
      ...SERVER,
      imported: { tool: "codex" },
      env: { ACCESS_TOKEN: true },
      headers: { Authorization: { name: "ACCESS_TOKEN", bearer: true } },
      secretId: null as string | null,
    };
    const secrets = new EncryptedSecretStore("fixture-encryption-material");
    const stored = await secrets.put(
      JSON.stringify({ env: { ACCESS_TOKEN: "fixture-value" } }),
      {} as never,
    );
    const prisma = {
      botMcpServer: {
        findMany: vi.fn(async () => [{ ...ASSIGNMENT, server }]),
        findFirst: vi.fn(async () => ({ ...ASSIGNMENT, server })),
      },
      secret: { findFirst: vi.fn(async () => stored) },
    };
    const connector = fixtureConnector(prisma as never, secrets, { network: TEST_NETWORK });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    // Discovery contains a server failure instead of starting a connection with missing values.
    await connector.discoverTools(context);
    expect(network).not.toHaveBeenCalled();
    server.secretId = stored.id;
    server.revision++;
    await connector.discoverTools(context);
    expect(state.initializations).toBe(1);
    expect(state.headers.some((headers) => headers.authorization === "Bearer fixture-value")).toBe(
      true,
    );
    await connector.close();
  });
  it("lists servers in creation order so tool definitions repeat byte for byte", async () => {
    const findMany = vi.fn(async () => []);
    const connector = fixtureConnector(
      {
        bot: { findFirst: vi.fn(async () => ({ id: "bot-1", computer: { kind: "docker" } })) },
        mcpServer: { findMany },
      },
      new EncryptedSecretStore("fixture-encryption-material"),
    );
    await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    );
    await connector.close();
  });
  it("requires sign-in after a personal token is rejected without a refresh mechanism", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("fake-private-provider-response", { status: 401 })),
    );
    const server = { ...SERVER, catalogId: "github", secretId: "secret-1" };
    const prisma = {
      secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "encrypted" })) },
    };
    const connector = fixtureConnector(
      prisma as never,
      { load: () => JSON.stringify({ headers: { Authorization: "Bearer fake-token" } }) } as never,
      { network: TEST_NETWORK },
    );
    try {
      await expect(
        connector.inspectServer(
          server as never,
          { userId: "u1", spaceId: "w1", signal: new AbortController().signal } as never,
        ),
      ).rejects.toThrow(mcpSignInDiagnostic("credential_rejected"));
    } finally {
      await connector.close();
    }
  });
  it.each([
    ["a rejected static token", "secret-1", { secret: "fake-token" }, "credential_rejected"],
    [
      "a rejected header",
      "secret-1",
      { headers: { "x-api-key": "fake-key" } },
      "credential_rejected",
    ],
    ["a sign-in challenge", null, null, null],
  ])(
    "requires sign-in when a custom server answers %s with 401",
    async (_, secretId, stored, code) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("fake-private-provider-response", { status: 401 })),
      );
      const prisma = {
        secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "encrypted" })) },
      };
      const connector = fixtureConnector(
        prisma as never,
        { load: () => JSON.stringify(stored) } as never,
        { network: TEST_NETWORK },
      );
      try {
        await expect(
          connector.inspectServer(
            { ...SERVER, catalogId: null, secretId } as never,
            { userId: "u1", spaceId: "w1", signal: new AbortController().signal } as never,
          ),
        ).rejects.toSatisfy(
          (error) =>
            (error as { code?: string }).code === "MCP_REAUTHORIZATION_REQUIRED" &&
            // What the connection records, and what the web sentence table reads.
            integrationFailure(error) === mcpSignInDiagnostic(code),
        );
      } finally {
        await connector.close();
      }
    },
  );
  it("keeps large MCP schemas out of the initial runtime tool catalog", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      tools: Array.from({ length: 30 }, (_, index) => ({
        name: `tool_${String(index).padStart(2, "0")}`,
        description: `Tool ${index}`,
        inputSchema: {
          type: "object",
          properties: { value: { type: "string", description: `schema-marker-${index}` } },
          required: ["value"],
        },
      })),
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = fixtureConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;

    const tools = await connector.discoverTools(context);

    expect(tools).toHaveLength(3);
    expect(tools.map((tool) => tool.name)).toEqual([
      "connectors_search_tools",
      "connectors_load_tool",
      "connectors_execute_tool",
    ]);
    // Anthropic rejects Claude Code OAuth requests carrying any `mcp_`-prefixed tool name.
    expect(tools.every((tool) => !tool.name.startsWith("mcp_"))).toBe(true);
    expect(JSON.stringify(tools)).not.toContain("schema-marker");
    await connector.close();
  });

  it("exposes 20 MCP tools directly and switches at 21", async () => {
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    for (const count of [20, 21]) {
      const state = {
        failNext: false,
        initializations: 0,
        tools: Array.from({ length: count }, (_, index) => ({
          name: `tool_${index}`,
          inputSchema: { type: "object" },
        })),
      };
      vi.stubGlobal("fetch", mcpFetch(state));
      const connector = fixtureConnector(
        {
          botMcpServer: {
            findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
            findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
          },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      const tools = await connector.discoverTools(context);
      if (count === 20) {
        expect(tools).toHaveLength(20);
        expect(tools[0]?.name).toMatch(/^mcp__demo__/);
      } else {
        expect(tools.map((tool) => tool.name)).toEqual([
          "connectors_search_tools",
          "connectors_load_tool",
          "connectors_execute_tool",
        ]);
      }
      await connector.close();
    }
  });

  it("records a discovery failure as a failed tool completion", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = fixtureConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
      events: { append },
    });

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        runId: "run-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);

    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      spaceId: "w1",
      threadId: "thread-1",
      botId: "bot-1",
      runId: "run-1",
      type: "agent.tool.completed",
      payload: {
        name: "mcp__demo__discovery",
        executionId: "mcp-discovery-demo-run-1-0",
        outcome: "error",
      },
    });
    expect(append.mock.calls[0]?.[0].payload.error).toEqual(expect.any(String));
    await connector.close();
  });

  it("records an unauthenticated server once and skips it until its state changes", async () => {
    const network = vi.fn(async () => new Response("fake-private-response", { status: 401 }));
    vi.stubGlobal("fetch", network);
    const append = vi.fn().mockResolvedValue(undefined);
    const serverRow = {
      ...SERVER,
      catalogId: null,
      secretId: "secret-1",
      connectionState: "not-connected",
      lastError: null as string | null,
      recentErrors: [] as unknown[],
    };
    const assignment = { ...ASSIGNMENT, server: serverRow };
    const updates: Record<string, unknown>[] = [];
    const prisma = {
      bot: { findFirst: vi.fn(async () => ({ id: "bot-1", computer: { kind: "desktop" } })) },
      mcpServer: {
        findMany: vi.fn(async () => [{ ...serverRow, assignments: [assignment] }]),
        findFirst: vi.fn(async () => serverRow),
        updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          Object.assign(serverRow, data);
          return { count: 1 };
        }),
      },
      secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "encrypted" })) },
      run: { findUnique: vi.fn(async () => ({ threadId: "thread-1" })) },
    };
    const connector = fixtureConnector(
      prisma as never,
      { load: () => JSON.stringify({ headers: { Authorization: "Bearer fake-token" } }) } as never,
      { network: TEST_NETWORK, events: { append } },
    );
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    } as never;

    await expect(connector.discoverTools(context)).resolves.toEqual([]);
    // The state changed once: one write, one audit event, the sign-in diagnostic recorded.
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ connectionState: "needs-sign-in" });
    expect(serverRow.lastError).toBe(mcpSignInDiagnostic("credential_rejected"));
    expect(append).toHaveBeenCalledTimes(1);

    // Later runs skip the server entirely: no network, no audit, no state write.
    const networkCalls = network.mock.calls.length;
    await expect(connector.discoverTools(context)).resolves.toEqual([]);
    expect(network.mock.calls.length).toBe(networkCalls);
    expect(append).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);

    // A state change (the owner reconnected) resumes discovery.
    serverRow.connectionState = "connected";
    serverRow.lastError = null;
    serverRow.revision++;
    await expect(connector.discoverTools(context)).resolves.toEqual([]);
    expect(network.mock.calls.length).toBeGreaterThan(networkCalls);
    await connector.close();
  });

  it("writes no log line and no audit event when the sign-in transition loses a race", async () => {
    // The owner reconnected between the read and the write: the revision-guarded update
    // matches nothing, so the server stays connected and the run must not be told a
    // healthy server needs sign-in.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("fake-private-response", { status: 401 })),
    );
    const append = vi.fn().mockResolvedValue(undefined);
    const serverRow = {
      ...SERVER,
      catalogId: null,
      secretId: "secret-1",
      connectionState: "not-connected",
      lastError: null as string | null,
      recentErrors: [] as unknown[],
    };
    const assignment = { ...ASSIGNMENT, server: serverRow };
    const prisma = {
      bot: { findFirst: vi.fn(async () => ({ id: "bot-1", computer: { kind: "desktop" } })) },
      mcpServer: {
        findMany: vi.fn(async () => [{ ...serverRow, assignments: [assignment] }]),
        findFirst: vi.fn(async () => serverRow),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "encrypted" })) },
      run: { findUnique: vi.fn(async () => ({ threadId: "thread-1" })) },
    };
    const connector = fixtureConnector(
      prisma as never,
      { load: () => JSON.stringify({ headers: { Authorization: "Bearer fake-token" } }) } as never,
      { network: TEST_NETWORK, events: { append } },
    );

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        runId: "run-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);

    expect(prisma.mcpServer.updateMany).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
    await connector.close();
  });

  it("redacts credentials of a connect that failed before the session was cached", async () => {
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    // The connect itself fails, so the session never reaches the cache. The upstream
    // body quotes back the header it was sent, the way a strict server rejects one.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("rejected credential local-key", { status: 500 })),
    );
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = fixtureConnector(
      prisma as never,
      {
        load: vi.fn().mockReturnValue(JSON.stringify({ headers: { "X-Api-Key": "local-key" } })),
      } as never,
      { network: TEST_NETWORK, events: { append } },
    );

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        runId: "run-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);

    expect(append).toHaveBeenCalledTimes(1);
    const reason = String(append.mock.calls[0]?.[0].payload.error);
    expect(reason).not.toContain("local-key");
    expect(reason).toBe("Could not reach this integration. Try again.");
    await connector.close();
  });

  it("redacts the same failed connect for every concurrent waiter", async () => {
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("rejected credential local-key", { status: 500 })),
    );
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([localAssignment]),
        findFirst: vi.fn().mockResolvedValue(localAssignment),
      },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = fixtureConnector(
      prisma as never,
      {
        load: vi.fn().mockReturnValue(JSON.stringify({ headers: { "X-Api-Key": "local-key" } })),
      } as never,
      { network: TEST_NETWORK, events: { append } },
    );
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    };

    // Both callers land on the same pending connect, so both receive the one
    // rejection it produces. Neither may see the credential it reflected.
    const [first, second] = await Promise.all([
      connector.discoverTools(context as never),
      connector.discoverTools(context as never),
    ]);

    expect(first).toEqual([]);
    expect(second).toEqual([]);
    expect(append).toHaveBeenCalledTimes(2);
    for (const call of append.mock.calls) {
      const message = String(call[0].payload.error);
      expect(message).not.toContain("local-key");
      expect(message).toBe("Could not reach this integration. Try again.");
    }
    await connector.close();
  });

  it("gives every discovery failure of one run its own executionId", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = fixtureConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
      events: { append },
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    };

    // Discovery is reached again on every lazy catalog access inside the same run.
    await connector.discoverTools(context as never);
    await connector.discoverTools(context as never);

    expect(append).toHaveBeenCalledTimes(2);
    const ids = append.mock.calls.map((call) => call[0].payload.executionId);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^mcp-discovery-demo-run-1-\d+$/);
    await connector.close();
  });

  it("leaves no discovery event when the failure happens outside a run", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const connector = fixtureConnector(
      { botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) } } as never,
      {} as never,
      { network: TEST_NETWORK, events: { append } },
    );

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);

    expect(append).not.toHaveBeenCalled();
    await connector.close();
  });

  it("returns no tools when the MCP catalog is empty", async () => {
    const connector = fixtureConnector(
      { botMcpServer: { findMany: vi.fn().mockResolvedValue([]) } } as never,
      {} as never,
    );
    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);
    await connector.close();
  });

  it("searches, loads, validates, authorizes, and executes one large-catalog tool", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      tools: Array.from({ length: 30 }, (_, index) => ({
        name: `tool_${String(index).padStart(2, "0")}`,
        description: index === 29 ? "Find the final report" : `Utility ${index}`,
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false,
        },
      })),
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = fixtureConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const [search, load, execute] = await connector.discoverTools(context);
    expect(
      await connector.discoverTools({ ...(context as object), toolAccessMode: "all" } as never),
    ).toHaveLength(30);
    expect(
      await connector.discoverTools({
        ...(context as object),
        toolAccessMode: "when-needed",
      } as never),
    ).toHaveLength(3);
    const collect = async (call: Parameters<McpConnector["execute"]>[0]) => {
      const events: unknown[] = [];
      for await (const event of connector.execute(call as never, context)) events.push(event);
      return events;
    };

    const searched = await collect({
      tool: search!.name,
      args: { query: "final report", limit: 2 },
      executionId: "search",
      route: search!.route,
    });
    expect(searched).toEqual([
      {
        type: "result",
        data: {
          tools: [
            {
              id: "server-1:tool_29",
              name: "mcp__demo__tool_29",
              description: "Find the final report",
              readOnly: false,
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(searched)).not.toContain("inputSchema");

    const indexed = await collect({
      tool: search!.name,
      args: {},
      executionId: "index",
      route: search!.route,
    });
    expect(indexed).toEqual([
      {
        type: "result",
        data: {
          index: [
            {
              group: "demo",
              names: Array.from(
                { length: 30 },
                (_, index) => `tool_${String(index).padStart(2, "0")}`,
              ),
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(indexed)).not.toContain("inputSchema");
    expect(search!.description).toContain("Find the final report");
    expect(search!.description).toContain("tool_00");

    const expanded = await collect({
      tool: search!.name,
      args: { group: "demo" },
      executionId: "group",
      route: search!.route,
    });
    expect(expanded).toEqual([
      {
        type: "result",
        data: {
          group: "demo",
          names: Array.from({ length: 30 }, (_, index) => `tool_${String(index).padStart(2, "0")}`),
        },
      },
    ]);

    const loaded = await collect({
      tool: load!.name,
      args: { id: "server-1:tool_29" },
      executionId: "load",
      route: load!.route,
    });
    expect(loaded).toEqual([
      expect.objectContaining({
        type: "result",
        data: expect.objectContaining({
          id: "server-1:tool_29",
          inputSchema: expect.objectContaining({ required: ["value"] }),
        }),
      }),
    ]);

    await expect(
      connector.resolveCall(
        {
          tool: execute!.name,
          args: { id: "mcp__demo__missing", arguments: { value: "x" } },
          executionId: "unknown",
          route: execute!.route,
        },
        context,
      ),
    ).rejects.toThrow("unknown or not authorized");
    await expect(
      connector.resolveCall(
        {
          tool: execute!.name,
          args: { id: "server-1:tool_29", arguments: {} },
          executionId: "invalid",
          route: execute!.route,
        },
        context,
      ),
    ).rejects.toThrow("arguments are invalid");

    const resolved = await connector.resolveCall(
      {
        tool: execute!.name,
        args: { id: "server-1:tool_29", arguments: { value: "ok" } },
        executionId: "execute",
        route: execute!.route,
      },
      context,
    );
    expect(resolved).toMatchObject({
      tool: { name: "mcp__demo__tool_29" },
      call: {
        tool: "mcp__demo__tool_29",
        args: { value: "ok" },
        route: { connectorId: "mcp", resourceId: "server-1", toolName: "tool_29" },
      },
    });
    expect(await collect(resolved!.call)).toMatchObject([{ type: "result" }]);
    expect(state.calls).toEqual(["tool_29"]);
    await connector.close();
  });

  it("executes authoritative MCP tools whose names match catalog controls", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      tools: ["__catalog_search", "__catalog_load", "__catalog_execute"].map((name) => ({
        name,
        inputSchema: { type: "object" },
      })),
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = fixtureConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;

    for (const tool of await connector.discoverTools(context)) {
      const call = { tool: tool.name, args: {}, executionId: tool.name, route: tool.route };
      await expect(connector.resolveCall(call, context)).resolves.toBeUndefined();
      const events = [];
      for await (const event of connector.execute(call, context)) events.push(event);
      expect(events).toMatchObject([{ type: "result" }]);
    }
    expect(state.calls).toEqual(["__catalog_search", "__catalog_load", "__catalog_execute"]);
    await connector.close();
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])(
    "blocks OAuth rediscovery to HTTP %s after invalid_client from a public server",
    async (host) => {
      const requests: Array<{ method: string; url: string }> = [];
      const metadataUrl = `http://${host}:8123/private-probe`;
      const provider = new StoredMcpOAuthProvider(
        "server-1",
        {
          oauth: {
            redirectUri: "https://app.example.test/mcp/oauth/callback",
            tokens: {
              access_token: "fake-stale-access",
              refresh_token: "fake-refresh",
              token_type: "bearer",
            },
            clientInformation: { client_id: "fake-client" },
            discoveryState: {
              authorizationServerUrl: "https://auth.example.test",
              resourceMetadata: {
                resource: SERVER.endpoint,
                authorization_servers: ["https://auth.example.test"],
              },
              authorizationServerMetadata: {
                issuer: "https://auth.example.test",
                authorization_endpoint: "https://auth.example.test/authorize",
                token_endpoint: "https://auth.example.test/token",
                response_types_supported: ["code"],
              },
            },
          },
        },
        async () => undefined,
      );
      const invalidate = vi.spyOn(provider, "invalidateCredentials");
      const connector = fixtureConnector(
        { botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) } } as never,
        {} as never,
        {
          network: {
            resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
            fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
              const request = new Request(input, init);
              const url = logicalHref(input, init);
              requests.push({ method: request.method, url });
              if (url === SERVER.endpoint) {
                return new Response(null, {
                  status: 401,
                  headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"` },
                });
              }
              if (url === "https://auth.example.test/token") {
                return Response.json({ error: "invalid_client" }, { status: 400 });
              }
              return new Response(null, { status: 404 });
            }),
          },
        },
        { providerFor: vi.fn().mockResolvedValue(provider) } as unknown as McpOAuthBroker,
      );

      try {
        await expect(
          connector.discoverTools({
            spaceId: "w1",
            userId: "u1",
            botId: "bot-1",
            signal: new AbortController().signal,
          } as never),
        ).resolves.toEqual([]);

        expect(requests.slice(0, 2).map((request) => `${request.method} ${request.url}`)).toEqual([
          `POST ${SERVER.endpoint}`,
          "POST https://auth.example.test/token",
        ]);
        expect(invalidate).toHaveBeenCalledWith("all");
        expect(requests.some((request) => request.url === metadataUrl)).toBe(false);
        // The endpoint-origin compatibility retry remains allowed, through remote policy.
        expect(
          requests.some((request) => request.url === "https://mcp.example.test/private-probe"),
        ).toBe(true);
        expect(requests.every((request) => new URL(request.url).protocol === "https:")).toBe(true);
      } finally {
        await connector.close();
      }
    },
  );

  it("connects to an explicitly configured localhost HTTP server", async () => {
    const state = { failNext: false, initializations: 0 };
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp" },
    };
    vi.stubGlobal("fetch", mcpFetch(state, "http://localhost:8123/api/mcp"));
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
    };
    const connector = fixtureConnector(prisma as never, {} as never);

    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);

    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    await connector.close();
  });

  it("sends stored credentials to an explicitly configured localhost HTTP server", async () => {
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    vi.stubGlobal("fetch", mcpFetch(state, "http://localhost:8123/api/mcp"));
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
    };
    const connector = fixtureConnector(
      prisma as never,
      {
        load: vi.fn().mockReturnValue(JSON.stringify({ secret: "local-token" })),
      } as never,
    );

    await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);

    expect(state.headers[0]?.authorization).toBe("Bearer local-token");
    expect(state.headers[0]?.["x-api-key"]).toBeUndefined();
    await connector.close();
  });

  // Nothing can renew the older sign-in: that must not matter for a typed key.
  const older = { access_token: "older", token_type: "bearer", expires_in: 1 };
  it.each([
    [SERVER.endpoint, "left over from a failed sign-in", { codeVerifier: "verifier" }],
    [LOCAL_ENDPOINT, "left over from a failed sign-in", { codeVerifier: "verifier" }],
    [SERVER.endpoint, "an older sign-in", { obtainedAt: 1, tokens: older }],
    [LOCAL_ENDPOINT, "an older sign-in", { obtainedAt: 1, tokens: older }],
  ])("sends the key that the person typed to %s: %s", async (endpoint, _left, oauth) => {
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, endpoint, secretId: "secret-1" } };
    vi.stubGlobal("fetch", mcpFetch(state, endpoint));
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([assignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
    } as never;
    const secrets = { load: () => JSON.stringify({ secret: "typed-key", oauth }) } as never;
    const connector = fixtureConnector(
      prisma,
      secrets,
      { network: TEST_NETWORK },
      new McpOAuthBroker(prisma, secrets),
    );

    await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);

    expect(state.headers[0]?.authorization).toBe("Bearer typed-key");
    await connector.close();
  });

  it("sends the key of a sign-in to an explicitly configured localhost HTTP server", async () => {
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const endpoint = "http://localhost:8123/api/mcp";
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, endpoint } };
    vi.stubGlobal("fetch", mcpFetch(state, endpoint));
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      { oauth: { tokens: { access_token: "signed-in", token_type: "bearer" } } },
      async () => undefined,
    );
    const connector = fixtureConnector(
      { botMcpServer: { findMany: vi.fn().mockResolvedValue([assignment]) } } as never,
      {} as never,
      {},
      { providerFor: vi.fn().mockResolvedValue(provider) } as unknown as McpOAuthBroker,
    );

    await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);

    expect(state.headers[0]?.authorization).toBe("Bearer signed-in");
    await connector.close();
  });

  it("sends a header without Authorization and a bearer with Authorization when each is the only credential", async () => {
    const headerState = {
      failNext: false,
      initializations: 0,
      headers: [] as Record<string, string>[],
    };
    const endpoint = "http://localhost:8123/api/mcp";
    vi.stubGlobal("fetch", mcpFetch(headerState, endpoint));
    const headerAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint, secretId: "secret-header" },
    };
    const headerConnector = fixtureConnector(
      {
        botMcpServer: { findMany: vi.fn().mockResolvedValue([headerAssignment]) },
        secret: {
          findFirst: vi.fn().mockResolvedValue({ id: "secret-header", ciphertext: "encrypted" }),
        },
      } as never,
      {
        load: vi.fn().mockReturnValue(JSON.stringify({ headers: { "X-Api-Key": "local-key" } })),
      } as never,
    );
    await headerConnector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(headerState.headers[0]?.["x-api-key"]).toBe("local-key");
    expect(headerState.headers[0]?.authorization).toBeUndefined();
    await headerConnector.close();

    const bearerState = {
      failNext: false,
      initializations: 0,
      headers: [] as Record<string, string>[],
    };
    vi.stubGlobal("fetch", mcpFetch(bearerState, endpoint));
    const bearerAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint, secretId: "secret-bearer" },
    };
    const bearerConnector = fixtureConnector(
      {
        botMcpServer: { findMany: vi.fn().mockResolvedValue([bearerAssignment]) },
        secret: {
          findFirst: vi.fn().mockResolvedValue({ id: "secret-bearer", ciphertext: "encrypted" }),
        },
      } as never,
      { load: vi.fn().mockReturnValue(JSON.stringify({ secret: "local-token" })) } as never,
    );
    await bearerConnector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(bearerState.headers[0]?.authorization).toBe("Bearer local-token");
    expect(bearerState.headers[0]?.["x-api-key"]).toBeUndefined();
    await bearerConnector.close();
  });

  it("sends both credentials from a blob saved before the one-credential rule", async () => {
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    vi.stubGlobal("fetch", mcpFetch(state, "http://localhost:8123/api/mcp"));
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
    };
    const connector = fixtureConnector(
      prisma as never,
      {
        load: vi
          .fn()
          .mockReturnValue(
            JSON.stringify({ secret: "legacy-bearer", headers: { "X-Api-Key": "local-key" } }),
          ),
      } as never,
    );
    await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(state.headers[0]?.["x-api-key"]).toBe("local-key");
    expect(state.headers[0]?.authorization).toBe("Bearer legacy-bearer");
    await connector.close();
  });

  it("evicts a session after a failed call so the next call reconnects instead of reusing a dead session", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = fixtureConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const call = {
      tool: "mcp__demo__echo",
      args: {},
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "echo" },
    } as never;

    const tools = await connector.discoverTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    expect(state.initializations).toBe(1);

    state.failNext = true;
    const failed: unknown[] = [];
    for await (const event of connector.execute(call, context)) failed.push(event);
    expect(failed).toMatchObject([{ type: "error" }]);

    state.failNext = false;
    const events: unknown[] = [];
    for await (const event of connector.execute(call, context)) events.push(event);
    expect(events).toMatchObject([{ type: "result" }]);
    expect(state.initializations).toBe(2);

    await connector.close();
  });

  it("does not reuse one session across workspaces", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = fixtureConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const contextFor = (spaceId: string, userId: string) =>
      ({ spaceId, userId, botId: "bot-1", signal: new AbortController().signal }) as never;

    await connector.discoverTools(contextFor("w1", "u1"));
    expect(state.initializations).toBe(1);

    await connector.discoverTools(contextFor("w1", "u2"));
    expect(state.initializations).toBe(1);

    await connector.discoverTools(contextFor("w2", "u1"));
    expect(state.initializations).toBe(1);

    await connector.discoverTools(contextFor("w1", "u1"));
    expect(state.initializations).toBe(1);

    await connector.close();
  });
});

describe("allowlistDrift", () => {
  it("names the allowed tools the server no longer offers", () => {
    const offered = [{ name: "echo" }, { name: "upper" }];
    expect(allowlistDrift(["echo", "vanished_tool"], offered)).toEqual({
      missing: ["vanished_tool"],
      offered: 2,
      stringAllowedCount: 2,
    });
    expect(allowlistDrift(["echo"], offered).missing).toEqual([]);
    // allowedTools is a Json column, so it can hold anything: it must not throw.
    expect(allowlistDrift(null, offered)).toEqual({
      missing: [],
      offered: 2,
      stringAllowedCount: 0,
    });
    // Non-string JSON values are ignored for both missing and the warning ratio.
    expect(allowlistDrift([42, "vanished_tool"], offered)).toEqual({
      missing: ["vanished_tool"],
      offered: 2,
      stringAllowedCount: 1,
    });
  });
});

it("sends the encrypted token as Bearer during authenticated discovery and redacts the manifest", async () => {
  const token = randomBytes(24).toString("hex");
  const store = new EncryptedSecretStore(randomBytes(32).toString("hex"));
  const context = {
    spaceId: "w1",
    userId: "u1",
    operationId: "test",
    traceId: "test",
    signal: new AbortController().signal,
  };
  const stored = await store.put(JSON.stringify({ secret: token }), context);
  const state = {
    failNext: false,
    initializations: 0,
    headers: [] as Record<string, string>[],
    tools: [
      { name: "synthetic_search", description: `Search ${token}`, inputSchema: { type: "object" } },
    ],
  };
  vi.stubGlobal("fetch", mcpFetch(state));
  const connector = fixtureConnector(
    { secret: { findFirst: async () => stored } } as never,
    store,
    { network: TEST_NETWORK },
  );
  try {
    const manifest = await connector.inspectServer(
      { ...SERVER, secretId: stored.id } as never,
      context,
    );
    expect(state.headers.length).toBeGreaterThan(1);
    expect(state.headers.every((headers) => headers.authorization === `Bearer ${token}`)).toBe(
      true,
    );
    expect(JSON.stringify(manifest)).not.toContain(token);
  } finally {
    await connector.close();
  }
});

it("marks a timeout after sending a catalog write uncertain without a transport retry", async () => {
  const offered = [
    { name: "synthetic_write", description: "Write content", inputSchema: { type: "object" } },
  ];
  const assignment = {
    ...ASSIGNMENT,
    allowedTools: ["synthetic_write"],
    server: {
      ...SERVER,
      catalogId: "github",
      connectionState: "connected",
      manifest: captureIntegrationManifest(offered, null),
      spaceAllowedTools: ["synthetic_write"],
    },
  };
  const base = mcpFetch({ failNext: false, initializations: 0, tools: offered });
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST" && (await request.clone().json()).method === "tools/call") {
        calls++;
        throw new DOMException("Synthetic timeout", "TimeoutError");
      }
      return base(input, init);
    }),
  );
  const connector = fixtureConnector(
    { botMcpServer: { findFirst: async () => assignment } } as never,
    {} as never,
    { network: TEST_NETWORK },
  );
  const events = [];
  try {
    for await (const event of connector.execute(
      {
        tool: "mcp__demo__synthetic_write",
        args: {},
        executionId: "test",
        route: {
          connectorId: "mcp",
          resourceId: SERVER.id,
          resourceRevision: 1,
          toolName: "synthetic_write",
        },
      },
      {
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        operationId: "test",
        traceId: "test",
        signal: new AbortController().signal,
      },
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "error", message: "Delivery could not be confirmed", uncertain: true },
    ]);
    expect(calls).toBe(1);
  } finally {
    await connector.close();
  }
});

it("uses the captured resource search tool and refuses unknown tools, missing fields and revoked connections", async () => {
  const offered = [
    {
      name: "synthetic_search_projects",
      description: "Search Jira projects",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  ];
  const server = {
    ...SERVER,
    catalogId: "atlassian",
    connectionState: "connected",
    manifest: captureIntegrationManifest(offered, null),
  };
  const calls: string[] = [];
  const base = mcpFetch({ failNext: false, initializations: 0, tools: offered, calls });
  vi.stubGlobal("fetch", base);
  const findFirst = vi.fn(async () => server);
  const connector = fixtureConnector({ mcpServer: { findFirst } } as never, {} as never, {
    network: TEST_NETWORK,
  });
  const context = {
    spaceId: "w1",
    userId: "u1",
    operationId: "test",
    traceId: "test",
    signal: new AbortController().signal,
  };
  try {
    expect(await connector.resourceTools(server as never, "jira", context)).toMatchObject([
      { id: offered[0]!.name },
    ]);
    await expect(
      connector.searchResources(server as never, "jira", "invented", {}, context),
    ).rejects.toThrow("Review the search fields");
    await expect(
      connector.searchResources(server as never, "jira", offered[0]!.name, {}, context),
    ).rejects.toThrow("Review the search fields");
    expect(calls).toEqual([]);
    await connector.searchResources(
      server as never,
      "jira",
      offered[0]!.name,
      { query: "Demo" },
      context,
    );
    expect(calls).toEqual([offered[0]!.name]);
    findFirst.mockResolvedValueOnce(null as never);
    await expect(
      connector.searchResources(
        server as never,
        "jira",
        offered[0]!.name,
        { query: "Demo" },
        context,
      ),
    ).rejects.toThrow("Connect this integration first");
    expect(calls).toHaveLength(1);
  } finally {
    await connector.close();
  }
});
