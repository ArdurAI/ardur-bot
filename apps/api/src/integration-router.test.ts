import { randomBytes } from "node:crypto";
import { EncryptedSecretStore, McpOAuthBroker, oauthMaterialSecrets } from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import { redactMcpText } from "@ardurbot/host-runtime/mcp-diagnostics";
import { assertMemorySafe } from "@ardurbot/memory";
import { RPCHandler } from "@orpc/server/fetch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IntegrationConnections } from "./integration-connections.js";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

afterEach(() => vi.restoreAllMocks());
const actor: Actor = {
  spaceId: "space",
  userId: "owner",
  email: "owner@example.test",
  isDeploymentOwner: true,
};

function fixture(overrides: Partial<RouterDeps> = {}) {
  const assignment = {
    id: "grant",
    botId: "bot",
    serverId: "server",
    allowAllTools: false,
    needsReview: true,
    allowedTools: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    bot: { findFirst: vi.fn(async () => ({ id: "bot" })) },
    mcpServer: {
      findFirst: vi.fn(async () => ({ id: "server", catalogId: "github" })),
      update: vi.fn(),
    },
    botMcpServer: {
      upsert: vi.fn(async ({ create }) => ({ ...assignment, ...create })),
      updateMany: vi.fn(),
    },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
  const oauth = {
    complete: vi.fn(async () => "server"),
    begin: vi.fn(),
    statusFor: vi.fn(async () => "none"),
    recordAttemptFailure: vi.fn(async () => undefined),
  };
  const handler = new RPCHandler(
    createRouter({
      prisma,
      mcpOAuth: oauth,
      env: { webOrigin: "https://app.example.test" },
      ...overrides,
    } as unknown as RouterDeps),
  );
  const request = async (path: string, input: unknown, caller: Actor | null = actor) => {
    const { response } = await handler.handle(
      new Request(`https://app.example.test/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: input }),
      }),
      { prefix: "/rpc", context: { actor: caller } },
    );
    return response;
  };
  return { prisma, oauth, request };
}

describe("integration RPC boundaries", () => {
  it("routes MCP permissions through the shared service with the MCP ownership boundary", async () => {
    const f = fixture();
    const assign = vi.spyOn(IntegrationConnections.prototype, "assign").mockResolvedValue([]);
    const input = {
      serverId: "server",
      revision: 1,
      botIds: ["bot"],
      toolIds: ["get_item"],
      spaceToolPolicies: { get_item: "ask-first" },
    };
    expect((await f.request("mcp/servers/permissions", input))?.status).toBe(200);
    expect(assign).toHaveBeenCalledExactlyOnceWith(
      actor,
      { ...input, connectionId: "server" },
      "mcp",
    );
    expect((await f.request("mcp/servers/permissions", input, null))?.status).toBe(401);
    expect(assign).toHaveBeenCalledTimes(1);
  });
  it("refuses write Allow for a custom MCP server at the API boundary", async () => {
    const f = fixture();
    f.prisma.mcpServer.findFirst.mockResolvedValue({
      id: "server",
      catalogId: null,
      enabled: true,
      connectionState: "connected",
      revision: 1,
      manifest: {
        capturedAt: "2026-09-24T00:00:00.000Z",
        serverVersion: null,
        account: null,
        tools: [
          { id: "update_item", description: "Update an item", inputSchemaDigest: "a".repeat(64) },
        ],
      },
    } as never);
    const response = await f.request("mcp/servers/permissions", {
      serverId: "server",
      revision: 1,
      botIds: [],
      toolIds: ["update_item"],
      spaceToolPolicies: { update_item: "allow" },
    });
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain("Writes always ask");
    expect(f.prisma.mcpServer.update).not.toHaveBeenCalled();
  });
  it("enables a custom default without replacing credentials and requires fresh tool approval", async () => {
    const f = fixture();
    const row = {
      id: "server",
      spaceId: actor.spaceId,
      userId: actor.userId,
      catalogId: null,
      managedBy: null,
      slug: "default",
      name: "Default",
      description: "",
      transport: "streamable_http",
      endpoint: "https://example.test/mcp",
      command: null,
      args: [],
      env: {},
      headers: { Authorization: true },
      secretId: "encrypted",
      enabled: false,
      revision: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    f.prisma.mcpServer.findFirst.mockResolvedValueOnce(row as never);
    f.prisma.mcpServer.update.mockResolvedValue({ ...row, enabled: true, revision: 2 });
    const response = await f.request("mcp/servers/update", { id: "server", enabled: true });
    expect(response?.status).toBe(200);
    expect(f.prisma.mcpServer.update).toHaveBeenCalledWith({
      where: { id: "server" },
      data: {
        enabled: true,
        connectionState: "not-connected",
        pendingOauthSessionId: null,
        consentStartedAt: null,
        needsReview: true,
        revision: { increment: 1 },
      },
    });
    expect(f.prisma.botMcpServer.updateMany).toHaveBeenCalledWith({
      where: { serverId: "server", spaceId: "space", userId: "owner", access: "custom" },
      data: { needsReview: true, allowAllTools: false, allowedTools: [] },
    });
    expect(f.prisma.mcpServer.findFirst).toHaveBeenCalledWith({
      where: { id: "server", spaceId: "space", userId: "owner" },
    });
  });
  it("clears a pending sign-in wait when the server is disabled", async () => {
    const f = fixture();
    const row = {
      id: "server",
      spaceId: actor.spaceId,
      userId: actor.userId,
      catalogId: null,
      managedBy: null,
      slug: "reports",
      name: "Reports",
      description: "",
      transport: "streamable_http",
      endpoint: "https://example.test/mcp",
      command: null,
      args: [],
      env: {},
      headers: {},
      secretId: null,
      enabled: true,
      pendingOauthSessionId: "attempt-session",
      consentStartedAt: new Date(0),
      revision: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    f.prisma.mcpServer.findFirst.mockResolvedValueOnce(row as never);
    f.prisma.mcpServer.update.mockResolvedValue({
      ...row,
      enabled: false,
      pendingOauthSessionId: null,
      consentStartedAt: null,
      revision: 2,
    });
    const response = await f.request("mcp/servers/update", { id: "server", enabled: false });
    expect(response?.status).toBe(200);
    expect(f.prisma.mcpServer.update).toHaveBeenCalledWith({
      where: { id: "server" },
      data: {
        enabled: false,
        connectionState: "not-connected",
        pendingOauthSessionId: null,
        consentStartedAt: null,
        needsReview: true,
        revision: { increment: 1 },
      },
    });
  });
  it.each([
    { managedBy: "extension", catalogId: null },
    { managedBy: "plugin", catalogId: null },
    { catalogId: "github" },
  ])("keeps managed enablement in its owning page: %j", async (fields) => {
    const f = fixture();
    f.prisma.mcpServer.findFirst.mockResolvedValue({ id: "server", ...fields } as never);
    expect((await f.request("mcp/servers/update", { id: "server", enabled: true }))?.status).toBe(
      400,
    );
    expect(f.prisma.mcpServer.update).not.toHaveBeenCalled();
    expect(f.prisma.botMcpServer.updateMany).not.toHaveBeenCalled();
  });
  it.each([
    ["synthetic_write", "Write an item"],
    ["synthetic_read", "Read and delete an item"],
  ])("rejects owner allow for write-classified %s through the API", async (id, description) => {
    const f = fixture();
    f.prisma.mcpServer.findFirst.mockResolvedValue({
      id: "server",
      catalogId: "github",
      enabled: true,
      connectionState: "connected",
      revision: 1,
      manifest: {
        capturedAt: "2026-09-23T00:00:00.000Z",
        serverVersion: null,
        account: null,
        tools: [{ id, description, inputSchemaDigest: "a".repeat(64) }],
      },
    } as never);
    const response = await f.request("integrations/assign", {
      connectionId: "server",
      revision: 1,
      botIds: [],
      toolIds: [id],
      spaceToolPolicies: { [id]: "allow" },
    });
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain("Writes always ask");
    expect(f.prisma.botMcpServer.upsert).not.toHaveBeenCalled();
  });
  it("rejects malformed policies at the RPC boundary", async () => {
    const f = fixture();
    expect(
      (
        await f.request("integrations/assign", {
          connectionId: "server",
          revision: 1,
          botIds: [],
          toolIds: [],
          spaceToolPolicies: { synthetic_read: "always" },
        })
      )?.status,
    ).toBe(400);
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
  });
  it("keeps onboarding and approval-card assignments empty until tool review", async () => {
    const f = fixture();
    const response = await f.request("mcp/assignments/approve", {
      botId: "bot",
      serverId: "server",
    });
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({
      json: { allowAllTools: false, needsReview: false, allowedTools: [], access: "inherit" },
    });
    expect(f.prisma.botMcpServer.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          allowAllTools: false,
          needsReview: false,
          access: "inherit",
          allowedTools: [],
        }),
      }),
    );
  });
  it("rejects a blanket-grant request before database access", async () => {
    const f = fixture();
    const response = await f.request("mcp/assignments/replace", {
      botId: "bot",
      assignments: [{ serverId: "server", allowAllTools: true }],
    });
    expect(response?.status).toBe(400);
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
  });
  it("rejects unauthenticated catalog mutations and untrusted callback redirects", async () => {
    const f = fixture();
    expect((await f.request("integrations/connect", { catalogId: "github" }, null))?.status).toBe(
      401,
    );
    expect(
      (
        await f.request("mcp/oauth/begin", {
          serverId: "server",
          redirectUri: "https://other.example.test/callback",
        })
      )?.status,
    ).toBe(400);
    expect(f.oauth.begin).not.toHaveBeenCalled();
  });
  it("captures only after the existing OAuth broker validates completion", async () => {
    const f = fixture();
    const capture = vi.spyOn(IntegrationConnections.prototype, "capture").mockResolvedValue();
    const input = { sessionId: "session", code: "synthetic-code", state: "session" };
    expect((await f.request("mcp/oauth/complete", input))?.status).toBe(200);
    expect(f.oauth.complete).toHaveBeenCalledWith({
      ...input,
      spaceId: actor.spaceId,
      userId: actor.userId,
    });
    expect(capture).toHaveBeenCalledWith(actor, "server", "session");
    capture.mockClear();
    f.oauth.complete.mockRejectedValueOnce(new Error("fake-sensitive-oauth-response"));
    const response = await f.request("mcp/oauth/complete", input);
    expect(response?.status).toBe(400);
    expect(await response?.text()).not.toContain("fake-sensitive");
    expect(capture).not.toHaveBeenCalled();
  });
  it("returns the failure a catalog capture recorded instead of connected", async () => {
    const f = fixture();
    vi.spyOn(IntegrationConnections.prototype, "capture").mockResolvedValue();
    f.prisma.mcpServer.findFirst.mockResolvedValue({
      id: "server",
      catalogId: "notion",
      connectionState: "needs-sign-in",
      lastError: "Needs sign-in (refresh_unavailable).",
    } as never);
    const input = { sessionId: "session", code: "synthetic-code", state: "session" };
    const response = await f.request("mcp/oauth/complete", input);
    expect(response?.status).toBe(200);
    expect(((await response!.json()) as { json: unknown }).json).toEqual({
      ok: true,
      result: "failed",
      lastError: "Needs sign-in (refresh_unavailable).",
    });
    f.prisma.mcpServer.findFirst.mockResolvedValue({
      id: "server",
      catalogId: "notion",
      connectionState: "connected",
      lastError: null,
    } as never);
    const connected = await f.request("mcp/oauth/complete", input);
    expect(((await connected!.json()) as { json: unknown }).json).toEqual({
      ok: true,
      result: "connected",
    });
  });
  it("flags a stored credential blob that still holds a bearer and a header", async () => {
    const store = new EncryptedSecretStore(randomBytes(32).toString("hex"));
    const context = {
      spaceId: actor.spaceId,
      userId: actor.userId,
      operationId: "fixture",
      traceId: "fixture",
      signal: AbortSignal.timeout(10_000),
    };
    const both = await store.put(
      JSON.stringify({ secret: "legacy-token", headers: { "X-Api-Key": "legacy-key" } }),
      context,
    );
    const one = await store.put(JSON.stringify({ headers: { "X-Api-Key": "one-key" } }), context);
    const f = fixture({ mcpOAuth: new McpOAuthBroker({} as never, store) } as never);
    const server = (id: string, secretId: string) => ({
      id,
      spaceId: actor.spaceId,
      userId: actor.userId,
      catalogId: null,
      slug: id,
      name: id,
      description: "",
      transport: "streamable_http",
      endpoint: "https://example.test/mcp",
      command: null,
      args: [],
      env: {},
      headers: { "X-Api-Key": true },
      secretId,
      enabled: true,
      revision: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    Object.assign(f.prisma.mcpServer, {
      findMany: vi.fn(async () => [server("both", both.id), server("one", one.id)]),
    });
    Object.assign(f.prisma, {
      secret: {
        findMany: vi.fn(async () => [
          { id: both.id, ciphertext: both.ciphertext },
          { id: one.id, ciphertext: one.ciphertext },
        ]),
      },
    });
    const response = await f.request("mcp/servers/list", {});
    expect(response?.status).toBe(200);
    const text = await response!.text();
    expect(text).not.toContain("legacy-token");
    expect(text).not.toContain("legacy-key");
    const listed = (
      JSON.parse(text) as { json: Array<{ id: string; credentialConflict?: boolean }> }
    ).json;
    expect(listed.find((row) => row.id === "both")?.credentialConflict).toBe(true);
    expect(listed.find((row) => row.id === "one")?.credentialConflict).toBeFalsy();
    const config = {
      slug: "both",
      name: "Both",
      transport: "streamable_http",
      endpoint: "https://example.test/mcp",
      headers: { "X-Api-Key": "new-key" },
      secret: "new-token",
      enabled: true,
    };
    const created = await f.request("mcp/servers/create", config);
    expect(created?.status).toBe(400);
    expect(await created?.text()).toContain("Choose one credential: a token or a header.");
    const updated = await f.request("mcp/servers/update", { id: "both", config });
    expect(updated?.status).toBe(400);
  });
  it.each([
    [
      "a token replaces a header",
      { secret: "new-token" },
      { headers: { "X-Api-Key": "old-key" } },
      { "X-Api-Key": true },
      {},
      { secret: "new-token" },
    ],
    [
      "a header replaces a token",
      { headers: { "X-Api-Key": "new-key" } },
      { secret: "old-token" },
      {},
      { "X-Api-Key": true },
      { headers: { "X-Api-Key": "new-key" } },
    ],
    [
      "secret: null drops a stale token, keeping the header it can't retype",
      { secret: null },
      { secret: "stale-token", headers: { "X-Api-Key": "kept-key" } },
      { "X-Api-Key": true },
      { "X-Api-Key": true },
      { headers: { "X-Api-Key": "kept-key" } },
    ],
  ])(
    "%s: one credential, its header names, and the import receipt follow",
    async (_, change, before, namesBefore, namesAfter, after) => {
      const store = new EncryptedSecretStore(randomBytes(32).toString("hex"));
      const old = await store.put(JSON.stringify(before), {
        spaceId: actor.spaceId,
        userId: actor.userId,
        operationId: "fixture",
        traceId: "fixture",
        signal: AbortSignal.timeout(10_000),
      });
      const row: Record<string, unknown> = {
        id: "server",
        spaceId: actor.spaceId,
        userId: actor.userId,
        catalogId: null,
        managedBy: null,
        imported: {
          tool: "codex",
          relativePath: "config.toml",
          sourcePathHash: "a".repeat(64),
          contentHash: "b".repeat(64),
          modifiedAt: "2026-09-25T00:00:00.000Z",
          importedAt: "2026-09-25T00:00:00.000Z",
          kind: "servers",
          authorizesIntent: false,
        },
        slug: "server",
        name: "Server",
        description: "",
        transport: "streamable_http",
        endpoint: "https://example.test/mcp",
        command: null,
        args: [],
        env: {},
        headers: namesBefore,
        secretId: old.id,
        enabled: true,
        revision: 1,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      };
      const apply = (data: Record<string, unknown>) => {
        const { revision, ...rest } = data;
        Object.assign(row, rest);
        if (revision && typeof revision === "object") row.revision = Number(row.revision) + 1;
      };
      const secrets = new Map([[old.id, { id: old.id, ciphertext: old.ciphertext }]]);
      const receipt = {
        configId: "config",
        targetId: "server",
        targetRevision: 1,
        removedAt: null,
      };
      const prisma = {
        spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
        mcpServer: {
          findFirst: vi.fn(async () => ({ ...row })),
          findFirstOrThrow: vi.fn(async () => ({ ...row })),
          update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            apply(data);
            return { ...row };
          }),
          updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            apply(data);
            return { count: 1 };
          }),
        },
        secret: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) => secrets.get(where.id)),
          create: vi.fn(async ({ data }: { data: { id: string; ciphertext: string } }) => {
            secrets.set(data.id, data);
            return data;
          }),
          deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
            secrets.delete(where.id);
            return { count: 1 };
          }),
        },
        localImportRecord: {
          findFirst: vi.fn(async () => receipt),
          updateMany: vi.fn(
            async ({ where, data }: { where: { targetRevision: number }; data: object }) => {
              if (where.targetRevision !== receipt.targetRevision) return { count: 0 };
              Object.assign(receipt, data);
              return { count: 1 };
            },
          ),
        },
        $executeRaw: vi.fn(async () => 1),
        $transaction: vi.fn(),
      };
      prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
      const f = fixture({ prisma, secrets: store } as never);
      const response = await f.request("mcp/servers/update", { id: "server", ...change });
      expect(response?.status).toBe(200);
      expect(row.headers).toEqual(namesAfter);
      const saved = secrets.get(String(row.secretId))!;
      expect(JSON.parse(store.load(saved.ciphertext, saved.id))).toEqual(
        "headers" in after
          ? {
              ...after,
              credentialFlags: {
                env: {},
                headers: Object.fromEntries(Object.keys(after.headers).map((key) => [key, true])),
              },
            }
          : after,
      );
      expect(secrets.has(old.id)).toBe(false);
      expect(row.revision).toBe(2);
      expect(receipt.targetRevision).toBe(2);
    },
  );
  it("does not let generic MCP configuration replace a trusted endpoint or credentials", async () => {
    const f = fixture();
    expect(
      (await f.request("mcp/servers/update", { id: "server", secret: "synthetic-token" }))?.status,
    ).toBe(400);
  });
  it.each([
    ["custom", null, null],
    ["extension", "extension", null],
    ["plugin", "plugin", null],
    ["catalog", null, "catalog"],
  ])(
    "updates %s entry flags without editing the server definition",
    async (_, managedBy, catalogId) => {
      const store = new EncryptedSecretStore(randomBytes(32).toString("hex"));
      const old = await store.put(
        JSON.stringify({
          env: { LOG_LEVEL: "info", PGPASSWORD: "bluebird-42", ROOT_DIR: "/workspace" },
          headers: { "X-Auth": "header-789" },
          redactions: ["info", "/workspace", "extra-private-value"],
        }),
        {
          spaceId: actor.spaceId,
          userId: actor.userId,
          operationId: "fixture",
          traceId: "fixture",
          signal: AbortSignal.timeout(10_000),
        },
      );
      const row = {
        id: "server",
        spaceId: actor.spaceId,
        userId: actor.userId,
        catalogId,
        managedBy,
        imported: null,
        slug: "server",
        name: "Server",
        description: "",
        transport: "stdio",
        endpoint: null,
        command: "node",
        args: [],
        env: { LOG_LEVEL: true, PGPASSWORD: true, ROOT_DIR: true },
        headers: { "X-Auth": true },
        secretId: old.id,
        enabled: true,
        revision: 1,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      };
      const secrets = new Map([[old.id, { id: old.id, ciphertext: old.ciphertext }]]);
      const prisma = {
        spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
        mcpServer: {
          findFirst: vi.fn(async () => ({ ...row })),
          findFirstOrThrow: vi.fn(async () => ({ ...row })),
          updateMany: vi.fn(async ({ data }: { data: { secretId: string } }) => {
            row.secretId = data.secretId;
            row.revision++;
            return { count: 1 };
          }),
        },
        secret: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) => secrets.get(where.id)),
          create: vi.fn(async ({ data }: { data: { id: string; ciphertext: string } }) => {
            expect(Object.keys(data).sort()).toEqual([
              "ciphertext",
              "id",
              "kind",
              "spaceId",
              "userId",
            ]);
            expect(data).toMatchObject({
              kind: "mcp",
              spaceId: actor.spaceId,
              userId: actor.userId,
            });
            secrets.set(data.id, data);
          }),
          deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
            secrets.delete(where.id);
          }),
        },
        $executeRaw: vi.fn(async () => 1),
        $transaction: vi.fn(),
      };
      prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
      const f = fixture({ prisma, secrets: store } as never);
      const credentialFlags = {
        env: { LOG_LEVEL: false, PGPASSWORD: true, ROOT_DIR: false },
        headers: { "X-Auth": true },
      };
      expect((await f.request("mcp/servers/update", { id: row.id, credentialFlags }))?.status).toBe(
        200,
      );
      const saved = secrets.get(row.secretId)!;
      const material = JSON.parse(store.load(saved.ciphertext, saved.id));
      expect(material).toEqual({
        env: { LOG_LEVEL: "info", PGPASSWORD: "bluebird-42", ROOT_DIR: "/workspace" },
        headers: { "X-Auth": "header-789" },
        redactions: ["extra-private-value"],
        credentialFlags,
      });
      const protectedValues = oauthMaterialSecrets(material);
      expect(redactMcpText("information", protectedValues)).toBe("information");
      expect(() => assertMemorySafe("information", protectedValues)).not.toThrow();
      expect(redactMcpText("/workspace/report.txt", protectedValues)).toBe("/workspace/report.txt");
      expect(() => assertMemorySafe("/workspace/report.txt", protectedValues)).not.toThrow();
      expect(secrets.has(old.id)).toBe(false);
      expect(row.revision).toBe(2);
    },
  );
  it("refuses to drop a token that would leave no credential behind", async () => {
    const store = new EncryptedSecretStore(randomBytes(32).toString("hex"));
    const old = await store.put(JSON.stringify({ secret: "only-token" }), {
      spaceId: actor.spaceId,
      userId: actor.userId,
      operationId: "fixture",
      traceId: "fixture",
      signal: AbortSignal.timeout(10_000),
    });
    const row = {
      id: "server",
      spaceId: actor.spaceId,
      userId: actor.userId,
      catalogId: null,
      managedBy: null,
      imported: null,
      slug: "server",
      name: "Server",
      description: "",
      transport: "streamable_http",
      endpoint: "https://example.test/mcp",
      command: null,
      args: [],
      env: {},
      headers: {},
      secretId: old.id,
      enabled: true,
      revision: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const secrets = new Map([[old.id, { id: old.id, ciphertext: old.ciphertext }]]);
    const prisma = {
      spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
      mcpServer: {
        findFirst: vi.fn(async () => ({ ...row })),
        update: vi.fn(),
        updateMany: vi.fn(),
      },
      secret: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => secrets.get(where.id)),
        create: vi.fn(),
      },
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(),
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
    const put = vi.spyOn(store, "put");
    const f = fixture({ prisma, secrets: store } as never);
    const response = await f.request("mcp/servers/update", { id: "server", secret: null });
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain("This server would be left with no credential.");
    expect(prisma.mcpServer.update).not.toHaveBeenCalled();
    expect(prisma.mcpServer.updateMany).not.toHaveBeenCalled();
    expect(prisma.secret.create).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });
});

it("requires a signed-in actor for tool review and routes explicit consent", async () => {
  const f = fixture();
  const review = vi
    .spyOn(IntegrationConnections.prototype, "reviewTools")
    .mockResolvedValue({ ok: true });
  const input = {
    connectionId: "server",
    revision: 1,
    botId: "bot",
    toolIds: ["read_item"],
    approveSpace: false,
  };
  expect((await f.request("integrations/reviewTools", input, null))?.status).toBe(401);
  expect(review).not.toHaveBeenCalled();
  expect((await f.request("integrations/reviewTools", input))?.status).toBe(200);
  expect(review).toHaveBeenCalledWith(actor, input);
});

it("keeps connected integrations with pending tools in the bot Context list", async () => {
  const f = fixture();
  const list = vi.fn(async () => [
    {
      id: "server",
      name: "Notes",
      enabled: true,
      connectionState: "connected",
      transport: "streamable_http",
      catalogId: null,
      spaceAllowedTools: [],
      needsReview: false,
      manifest: {
        capturedAt: "2026-10-02T00:00:00Z",
        serverVersion: null,
        account: null,
        tools: [{ id: "read_item", description: "Read", inputSchemaDigest: "a".repeat(64) }],
      },
      assignments: [
        { access: "custom", allowAllTools: false, needsReview: true, allowedTools: [] },
      ],
    },
  ]);
  Object.assign(f.prisma.mcpServer, { findMany: list });
  const response = await f.request("integrations/available", { botId: "bot" });
  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({
    json: [{ id: "server", name: "Notes", toolsNeedReview: true }],
  });
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { spaceId: "space", userId: "owner", enabled: true },
      include: { assignments: { where: { botId: "bot", spaceId: "space", userId: "owner" } } },
    }),
  );
});
