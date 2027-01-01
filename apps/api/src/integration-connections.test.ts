import { randomBytes } from "node:crypto";
import {
  captureIntegrationManifest,
  EncryptedSecretStore,
  McpClientRegistrationRequiredError,
  McpComputerNotConnectedError,
  McpConnector,
  McpReauthorizationRequiredError,
} from "@ardurbot/adapters";
import type { McpServer } from "@ardurbot/db";
import { IsolationError } from "@ardurbot/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpSession } from "../../../packages/adapters/src/mcp-transport.js";
import { IntegrationConnections } from "./integration-connections.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const actor = { spaceId: "space", userId: "owner" };
const manifest = captureIntegrationManifest(
  [
    {
      name: "synthetic_read",
      description: "Synthetic test fixture, not a vendor tool",
      inputSchema: { type: "object" },
    },
  ],
  "synthetic-1",
);

type GrantFilter = {
  access?: string;
  needsReview?: boolean;
  allowedTools?: { equals: string[] };
  OR?: GrantFilter[];
  NOT?: GrantFilter;
};
function matchesGrant(
  grant: { access?: string; needsReview?: boolean; allowedTools: unknown },
  where: GrantFilter = {},
): boolean {
  return (
    (!where.access || (grant.access ?? "custom") === where.access) &&
    (where.needsReview === undefined || grant.needsReview === where.needsReview) &&
    (!where.allowedTools ||
      JSON.stringify(grant.allowedTools) === JSON.stringify(where.allowedTools.equals)) &&
    (!where.OR || where.OR.some((part) => matchesGrant(grant, part))) &&
    (!where.NOT || !matchesGrant(grant, where.NOT))
  );
}

function fixture(stdio: { stdioEnabled?: boolean; allowedCommands?: string[] } = {}) {
  let row = {
    id: "connection",
    ...actor,
    catalogId: "github",
    slug: "catalog-github-test",
    name: "GitHub",
    transport: "streamable_http",
    endpoint: "https://api.githubcopilot.com/mcp/",
    enabled: true,
    revision: 1,
    secretId: null,
    connectionState: "connected",
    manifest,
    spaceAllowedTools: [],
    spaceToolPolicies: {},
  } as unknown as McpServer;
  let grants: Array<{
    botId: string;
    serverId: string;
    allowedTools: string[];
    allowAllTools: boolean;
    needsReview: boolean;
    access?: string;
  }> = [];
  const mcpServer = {
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const mismatches =
        (where.id !== undefined && where.id !== row.id) ||
        (where.spaceId !== undefined && where.spaceId !== row.spaceId) ||
        (where.userId !== undefined && where.userId !== row.userId) ||
        (where.enabled === true && !row.enabled) ||
        (where.pendingOauthSessionId !== undefined &&
          row.pendingOauthSessionId !== where.pendingOauthSessionId);
      if (mismatches) return null;
      return { ...row };
    }),
    findMany: vi.fn(async () => [{ ...row, assignments: grants }]),
    create: vi.fn(async ({ data }: { data: Partial<McpServer> }) => {
      row = { ...row, manifest: null, connectionState: "awaiting-consent", ...data };
      return { ...row };
    }),
    update: vi.fn(async ({ data }: { data: Partial<McpServer> }) => {
      const revision = typeof data.revision === "object" ? row.revision + 1 : row.revision;
      row = { ...row, ...data, revision };
      return { ...row };
    }),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: {
          revision?: number;
          pendingOauthSessionId?: string | null;
          enabled?: boolean;
          updatedAt?: Date;
          OR?: Array<{ pendingOauthSessionId?: string | null }>;
        };
        data: Partial<McpServer>;
      }) => {
        if (where.revision !== undefined && row.revision !== where.revision) return { count: 0 };
        if (where.enabled === true && !row.enabled) return { count: 0 };
        if (
          where.pendingOauthSessionId !== undefined &&
          (row.pendingOauthSessionId ?? null) !== where.pendingOauthSessionId
        )
          return { count: 0 };
        if (where.updatedAt !== undefined) {
          const expected = where.updatedAt instanceof Date ? where.updatedAt.getTime() : Number.NaN;
          const actual = row.updatedAt instanceof Date ? row.updatedAt.getTime() : undefined;
          if (actual !== expected) return { count: 0 };
        }
        const revision = typeof data.revision === "object" ? row.revision + 1 : row.revision;
        row = { ...row, ...data, revision };
        return { count: 1 };
      },
    ),
  };
  const secretRows = new Map<string, { id: string; ciphertext: string }>();
  const secretStore = new EncryptedSecretStore(randomBytes(32).toString("hex"));
  const db = {
    secret: {
      create: vi.fn(async ({ data }) => {
        secretRows.set(data.id, data);
        return data;
      }),
      findFirst: vi.fn(async ({ where }) => secretRows.get(where.id) ?? null),
      deleteMany: vi.fn(async ({ where }) => {
        secretRows.delete(where.id);
        return { count: 1 };
      }),
    },
    mcpServer,
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    bot: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in
          .filter((id) => id === "bot")
          .map((id) => ({
            id,
            computer: { kind: "desktop", connectionId: null as string | null },
          })),
      ),
    },
    botMcpServer: {
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where?: GrantFilter;
          data: Partial<(typeof grants)[number]>;
        }) => {
          grants = grants.map((grant) =>
            matchesGrant(grant, where) ? { ...grant, ...data } : grant,
          );
          return { count: grants.length };
        },
      ),
      findMany: vi.fn(async () => grants),
      deleteMany: vi.fn(async () => {
        grants = [];
        return { count: 1 };
      }),
      createMany: vi.fn(async ({ data }: { data: typeof grants }) => {
        const added = data.filter(
          (row) =>
            !grants.some((grant) => grant.botId === row.botId && grant.serverId === row.serverId),
        );
        grants.push(
          ...added.map((row) => ({
            allowAllTools: false,
            needsReview: false,
            allowedTools: [],
            ...row,
          })),
        );
        return { count: added.length };
      }),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { botId_serverId: { botId: string; serverId: string } };
          create: (typeof grants)[number];
          update: Partial<(typeof grants)[number]>;
        }) => {
          const index = grants.findIndex(
            (grant) =>
              grant.botId === where.botId_serverId.botId &&
              grant.serverId === where.botId_serverId.serverId,
          );
          if (index < 0) grants.push(create);
          else grants[index] = { ...grants[index]!, ...update };
          return grants[index < 0 ? grants.length - 1 : index]!;
        },
      ),
    },
    mcpOAuthSession: {
      deleteMany: vi.fn(async () => ({ count: 1 })),
      findFirst: vi.fn(async () => null),
    },
    externalEffect: { updateMany: vi.fn(async () => ({ count: 1 })) },
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation(async (callback) => callback(db));
  const oauth = {
    begin: vi.fn(async (_input: unknown) => ({
      status: "authorization_required",
      sessionId: "session",
      authorizationUrl: "https://example.test/authorize",
    })),
    disconnect: vi.fn(async () => undefined),
    forgetPending: vi.fn(),
    discardSession: vi.fn(),
    restorePriorConnected: vi.fn(async () => false),
    discardPriorConnected: vi.fn(),
  };
  const service = new IntegrationConnections(
    db as never,
    oauth as never,
    secretStore,
    "https://app.example.test",
    { resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }] },
    stdio,
  );
  return {
    service,
    secretStore,
    secretRows,
    db,
    oauth,
    row: () => row,
    setRow: (patch: Partial<McpServer>) => {
      Object.assign(row, patch);
    },
  };
}

describe("catalog connection lifecycle", () => {
  it.each([null, "extension", "plugin"])(
    "persists custom MCP permissions atomically for %s provenance",
    async (managedBy) => {
      const f = fixture();
      f.setRow({ catalogId: null, managedBy });
      const input = {
        connectionId: "connection",
        botIds: ["bot"],
        toolIds: ["synthetic_read"],
        spaceToolPolicies: { synthetic_read: "allow" as const },
      };
      await f.service.assign(actor, input, "mcp");
      expect(f.row().spaceToolPolicies).toEqual({ synthetic_read: "allow" });
      expect(await f.service.grants(actor, "connection")).toEqual([
        expect.objectContaining({ botId: "bot", toolIds: ["synthetic_read"] }),
      ]);
      await f.service.assign(
        actor,
        { ...input, spaceToolPolicies: { synthetic_read: "ask-first" } },
        "mcp",
      );
      expect(f.row().spaceToolPolicies).toEqual({ synthetic_read: "ask-first" });
      await f.service.assign(
        actor,
        { ...input, toolIds: [], spaceToolPolicies: { synthetic_read: "ask-first" } },
        "mcp",
      );
      expect((await f.service.grants(actor, "connection"))[0]?.toolIds).toEqual([]);
      expect(f.db.externalEffect.updateMany).toHaveBeenCalledTimes(3);
    },
  );
  it.each(["mcp", "catalog"] as const)(
    "refuses to save an old %s tool list after the tools changed",
    async (kind) => {
      const f = fixture();
      if (kind === "mcp") f.setRow({ catalogId: null });
      const seen = f.row().revision;
      vi.spyOn(f.service, "tools").mockResolvedValue({
        ...manifest,
        tools: manifest.tools.map((tool) => ({ ...tool, description: "Now deletes things" })),
      });
      await f.service.capture(actor, "connection");
      const input = { connectionId: "connection", botIds: ["bot"], toolIds: ["synthetic_read"] };
      await expect(
        f.service.assign(actor, { ...input, revision: seen }, kind),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(f.row()).toMatchObject({ needsReview: true, spaceAllowedTools: [] });
      await f.service.assign(actor, { ...input, revision: f.row().revision }, kind);
      expect(f.row()).toMatchObject({ needsReview: false, spaceAllowedTools: ["synthetic_read"] });
    },
  );
  it("invalidates custom MCP grants when a captured tool schema changes", async () => {
    const f = fixture();
    f.setRow({ catalogId: null });
    await f.service.assign(
      actor,
      { connectionId: "connection", botIds: ["bot"], toolIds: ["synthetic_read"] },
      "mcp",
    );
    vi.spyOn(f.service, "tools").mockResolvedValue({
      ...manifest,
      tools: manifest.tools.map((tool) => ({ ...tool, inputSchemaDigest: "b".repeat(64) })),
    });
    await f.service.capture(actor, "connection");
    expect(await f.service.grants(actor, "connection")).toEqual([
      expect.objectContaining({ needsReview: true, toolIds: [] }),
    ]);
    expect(f.row().spaceToolPolicies).toEqual({});
  });
  it("keeps an imported server's receipt current when discovery or grants bump its revision", async () => {
    const f = fixture();
    f.setRow({
      catalogId: null,
      imported: { tool: "claude-code" },
      revision: 3,
      manifest: null,
    } as unknown as Partial<McpServer>);
    const receipt = { targetId: "connection", targetRevision: 3 };
    Object.assign(f.db, {
      localImportRecord: {
        findFirst: vi.fn(async () => ({ configId: "config" })),
        updateMany: vi.fn(
          async ({
            where,
            data,
          }: {
            where: { targetId: string; targetRevision: number };
            data: { targetRevision: number };
          }) => {
            if (
              where.targetId !== receipt.targetId ||
              where.targetRevision !== receipt.targetRevision
            )
              return { count: 0 };
            receipt.targetRevision = data.targetRevision;
            return { count: 1 };
          },
        ),
      },
    });
    vi.spyOn(f.service, "tools").mockResolvedValue(manifest);
    await f.service.capture(actor, "connection");
    expect(f.row().revision).toBe(4);
    expect(receipt.targetRevision).toBe(4);
    await f.service.assign(
      actor,
      { connectionId: "connection", botIds: ["bot"], toolIds: ["synthetic_read"] },
      "mcp",
    );
    expect(f.row().revision).toBe(5);
    expect(receipt.targetRevision).toBe(5);
    // Import reads its receipt before the server lock, so these writes take its lock first.
    const locks = f.db.$executeRaw.mock.calls.map((call: unknown[]) => call[1]);
    expect(locks.filter((key: unknown) => key === "local-import:config")).toHaveLength(2);
  });
  it("keeps catalog and MCP permission mutations in their owning sections", async () => {
    const f = fixture();
    const input = { connectionId: "connection", botIds: [], toolIds: [] };
    await expect(f.service.assign(actor, input, "mcp")).rejects.toThrow();
    f.setRow({ catalogId: null });
    await expect(f.service.assign(actor, input)).rejects.toThrow();
  });
  it.each(["authorization_not_requested", "already_connected"] as const)(
    "discovers custom servers after an OAuth probe returns %s",
    async (status) => {
      const f = fixture();
      f.setRow({ catalogId: null, connectionState: "not-connected" });
      f.oauth.begin.mockResolvedValue({ status } as never);
      vi.spyOn(f.service, "tools").mockResolvedValue(manifest);
      const input = {
        serverId: "connection",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      };
      expect(await f.service.beginAuthorization(actor, input)).toEqual({ status });
      expect(f.oauth.begin).toHaveBeenCalledWith({
        ...input,
        ...actor,
        sessionId: expect.any(String),
      });
      expect(f.service.tools).toHaveBeenCalledWith(actor, "connection");
      expect(f.row()).toMatchObject({ connectionState: "connected", manifest });
    },
  );
  it("reports a disabled row as disabled, not as replaced by a newer attempt", async () => {
    const f = fixture();
    f.setRow({ catalogId: null, enabled: false, connectionState: "not-connected" });
    expect(
      await f.service.beginAuthorization(actor, {
        serverId: "connection",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      }),
    ).toEqual({ status: "disabled" });
    expect(f.oauth.begin).not.toHaveBeenCalled();
  });
  it("waits for OAuth consent before discovering a custom server", async () => {
    const f = fixture();
    const tools = vi.spyOn(f.service, "tools");
    expect(
      await f.service.beginAuthorization(actor, {
        serverId: "connection",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      }),
    ).toMatchObject({ status: "authorization_required" });
    expect(tools).not.toHaveBeenCalled();
    await expect(
      f.service.beginAuthorization(
        { ...actor, userId: "other" },
        {
          serverId: "connection",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        },
      ),
    ).rejects.toThrow();
    expect(f.oauth.begin).toHaveBeenCalledTimes(1);
  });
  it.each(["notion", "atlassian"])(
    "connects, cancels, reconnects and revokes %s with an enriched actor",
    async (catalogId) => {
      const f = fixture();
      const owner = { ...actor, isDeploymentOwner: true, role: "owner" };
      const first = await f.service.connect(owner, { catalogId });
      expect(first.authorizationUrl).toBe("https://example.test/authorize");
      await f.service.revoke(owner, first.connection.id, "cancelled");
      expect(f.row().connectionState).toBe("cancelled");
      const next = await f.service.connect(owner, { catalogId, connectionId: first.connection.id });
      expect(next.authorizationUrl).toBe("https://example.test/authorize");
      await f.service.revoke(owner, next.connection.id);
      expect(f.row().connectionState).toBe("not-connected");
      for (const [{ where }] of f.db.mcpServer.findFirst.mock.calls) {
        expect(where).not.toHaveProperty("isDeploymentOwner");
        expect(where).not.toHaveProperty("role");
        expect(where).toMatchObject(actor);
      }
    },
  );
  it("keeps actor metadata out of token connection filters and secret rows", async () => {
    const f = fixture();
    const owner = { ...actor, isDeploymentOwner: true };
    vi.spyOn(McpConnector.prototype, "inspectServer").mockResolvedValue(manifest);
    const result = await f.service.connect(owner, { catalogId: "github", token: "test-token" });
    expect(result.connection.state).toBe("connected");
    await f.service.revoke(owner, result.connection.id);
    for (const [{ where }] of f.db.mcpServer.findFirst.mock.calls)
      expect(where).not.toHaveProperty("isDeploymentOwner");
    expect(f.db.secret.create.mock.calls[0]![0].data).not.toHaveProperty("isDeploymentOwner");
    expect(f.db.secret.deleteMany).toHaveBeenCalledWith({
      where: { id: expect.any(String), ...actor },
    });
  });
  it("returns replaced for the catalog connect that loses the reservation and does not plain-update the pending id", async () => {
    const f = fixture();
    f.setRow({
      catalogId: "notion",
      connectionState: "not-connected",
      pendingOauthSessionId: null,
      enabled: true,
      revision: 2,
      updatedAt: new Date(),
    });
    let second:
      | { status?: string; sessionId: string | null; authorizationUrl: string | null }
      | undefined;
    let opened = false;
    f.oauth.begin.mockImplementation(async (input: { sessionId?: string }) => {
      if (!opened) {
        opened = true;
        second = await f.service.connect(actor, {
          catalogId: "notion",
          connectionId: "connection",
        });
      }
      return {
        status: "authorization_required" as const,
        sessionId: input.sessionId ?? "session",
        authorizationUrl: "https://example.test/authorize",
      };
    });
    const first = await f.service.connect(actor, {
      catalogId: "notion",
      connectionId: "connection",
    });
    expect(second?.authorizationUrl).toBe("https://example.test/authorize");
    expect(second?.status).not.toBe("replaced");
    expect(first).toMatchObject({ status: "replaced", authorizationUrl: null, sessionId: null });
    expect(f.row().pendingOauthSessionId).toBe(second?.sessionId);
    const plainPendingWrites = f.db.mcpServer.update.mock.calls.filter(
      (call: [{ data: { pendingOauthSessionId?: string | null } }]) =>
        typeof call[0].data.pendingOauthSessionId === "string",
    );
    expect(plainPendingWrites).toEqual([]);
  });
  it("does not mark a catalog row failed when a probe loses the pending id", async () => {
    const f = fixture();
    f.setRow({
      catalogId: "notion",
      connectionState: "awaiting-consent",
      pendingOauthSessionId: null,
      enabled: true,
      revision: 2,
      updatedAt: new Date(),
    });
    f.oauth.begin.mockImplementationOnce(async () => {
      f.setRow({ pendingOauthSessionId: "winner" });
      throw new Error("probe failed");
    });
    const result = await f.service.connect(actor, {
      catalogId: "notion",
      connectionId: "connection",
    });
    expect(result).toMatchObject({ status: "replaced", authorizationUrl: null });
    expect(f.row().pendingOauthSessionId).toBe("winner");
    expect(f.row().connectionState).not.toBe("discovery-failed");
  });
  it("creates an unassigned connection and delegates OAuth without inventing client parameters", async () => {
    const f = fixture();
    const result = await f.service.connect(actor, { catalogId: "gitlab" });
    expect(f.db.mcpServer.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        catalogId: "gitlab",
        endpoint: "https://gitlab.com/api/v4/mcp",
        transport: "streamable_http",
      }),
    });
    expect(f.db.botMcpServer.createMany).not.toHaveBeenCalled();
    expect(f.oauth.begin).toHaveBeenCalledWith({
      serverId: result.connection.id,
      ...actor,
      redirectUri: "https://app.example.test/api/oauth/done",
      sessionId: expect.any(String),
    });
    expect(result.connection.state).toBe("awaiting-consent");
    expect(result.authorizationUrl).toBe("https://example.test/authorize");
  });
  it.each(["jenkins", "kubernetes", "google-cloud", "azure", "unknown"])(
    "refuses unavailable %s before creating a connection",
    async (catalogId) => {
      const f = fixture();
      await expect(f.service.connect(actor, { catalogId })).rejects.toThrow();
      expect(f.db.mcpServer.create).not.toHaveBeenCalled();
      expect(f.oauth.begin).not.toHaveBeenCalled();
    },
  );
  it("reports client registration needs by error type and redacts other provider failures", async () => {
    const f = fixture();
    f.oauth.begin.mockRejectedValueOnce(
      new McpClientRegistrationRequiredError(new Error("synthetic provider text")),
    );
    expect((await f.service.connect(actor, { catalogId: "notion" })).connection.state).toBe(
      "needs-client-registration",
    );
    // Provider wording never decides the state.
    f.oauth.begin.mockRejectedValueOnce(
      new Error("Incompatible auth server: does not support dynamic client registration"),
    );
    expect((await f.service.connect(actor, { catalogId: "notion" })).connection.state).toBe(
      "discovery-failed",
    );
    f.oauth.begin.mockRejectedValueOnce(new Error("Bearer fake-secret"));
    const failed = await f.service.connect(actor, { catalogId: "notion" });
    expect(failed.connection.state).toBe("discovery-failed");
    expect(JSON.stringify(failed)).not.toContain("fake-secret");
  });
  it.each([
    ["already_connected", "connected"],
    ["authorization_not_requested", "discovery-failed"],
    ["replaced", "awaiting-consent"],
  ] as const)("releases the reservation when a catalog sign-in ends %s", async (status, state) => {
    const f = fixture();
    vi.spyOn(McpConnector.prototype, "inspectServer").mockResolvedValue(manifest);
    f.setRow({ catalogId: "notion", pendingOauthSessionId: null });
    f.oauth.begin.mockImplementationOnce(async () => ({ status }) as never);
    const result = await f.service.connect(actor, { catalogId: "notion" });
    expect(f.row().pendingOauthSessionId).toBeNull();
    expect(result.connection.state).toBe(state);
  });
  it.each(["already_connected", "authorization_not_requested", "replaced"] as const)(
    "releases the reservation when a sign-in ends %s",
    async (status) => {
      const f = fixture();
      vi.spyOn(McpConnector.prototype, "inspectServer").mockResolvedValue(manifest);
      f.setRow({ catalogId: null, connectionState: "not-connected", pendingOauthSessionId: null });
      f.oauth.begin.mockImplementationOnce(async () => ({ status }) as never);
      await f.service.beginAuthorization(actor, {
        serverId: "connection",
        redirectUri: "https://app.example.test/api/oauth/done",
      });
      expect(f.row().pendingOauthSessionId).toBeNull();
    },
  );
  it("stores encrypted token material, discovers before Connected, and revokes it with grants", async () => {
    const f = fixture();
    const token = randomBytes(24).toString("hex");
    vi.spyOn(McpConnector.prototype, "inspectServer").mockImplementation(async (server) => {
      const stored = f.secretRows.get(server.secretId!)!;
      expect(stored.ciphertext).not.toContain(token);
      expect(JSON.parse(f.secretStore.load(stored.ciphertext, stored.id))).toEqual({
        secret: token,
      });
      return manifest;
    });
    const result = await f.service.connect(actor, { catalogId: "github", token });
    expect(result.connection.state).toBe("connected");
    expect(f.oauth.begin).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(await f.service.list(actor))).not.toContain(token);
    await f.service.assign(actor, {
      connectionId: result.connection.id,
      botIds: ["bot"],
      toolIds: ["synthetic_read"],
    });
    await f.service.revoke(actor, result.connection.id);
    expect(f.row().secretId).toBeNull();
    expect(f.secretRows.size).toBe(0);
    expect(await f.service.grants(actor, result.connection.id)).toEqual([
      { botId: "bot", access: "custom", toolIds: [], needsReview: true },
    ]);
  });
  it("reports a bad token only as discovery-failed", async () => {
    const f = fixture();
    const token = randomBytes(24).toString("hex");
    vi.spyOn(McpConnector.prototype, "inspectServer").mockRejectedValue(new Error(token));
    const result = await f.service.connect(actor, { catalogId: "github", token });
    expect(result.connection.state).toBe("discovery-failed");
    expect(JSON.stringify(result)).not.toContain(token);
    expect(result.connection.manifest).toBeNull();
  });
  it("advertises configured OAuth without returning client values and rejects missing app configuration", async () => {
    vi.stubEnv("GITHUB_MCP_CLIENT_ID", "");
    vi.stubEnv("GITHUB_MCP_CLIENT_SECRET", "");
    const f = fixture();
    expect(
      (await f.service.list(actor)).catalog.find((d) => d.id === "github")?.oauthAvailable,
    ).toBe(false);
    await expect(
      f.service.connect(actor, { catalogId: "github", authKind: "oauth" }),
    ).rejects.toThrow("not configured");
    const client = randomBytes(12).toString("hex");
    const secret = randomBytes(24).toString("hex");
    vi.stubEnv("GITHUB_MCP_CLIENT_ID", client);
    vi.stubEnv("GITHUB_MCP_CLIENT_SECRET", secret);
    const listed = await f.service.list(actor);
    expect(listed.catalog.find((d) => d.id === "github")?.oauthAvailable).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(listed)).not.toContain(client);
    await f.service.connect(actor, { catalogId: "github", authKind: "oauth" });
    expect(f.oauth.begin).toHaveBeenCalledWith(
      expect.objectContaining({
        clientInformation: {
          client_id: client,
          client_secret: secret,
          token_endpoint_auth_method: "client_secret_post",
        },
      }),
    );
  });
  it("persists resource constraints with a new revision and invalidates earlier approvals", async () => {
    const f = fixture();
    f.setRow({ catalogId: "atlassian" });
    const resourceConstraints = { jiraProjects: ["DEMO"], confluenceSpaces: ["DOCS"] };
    await f.service.assign(actor, {
      connectionId: "connection",
      botIds: [],
      toolIds: [],
      resourceConstraints,
    });
    expect(f.row().resourceConstraints).toEqual(resourceConstraints);
    expect((await f.service.list(actor)).connections[0]?.resourceConstraints).toEqual(
      resourceConstraints,
    );
    expect(f.row().revision).toBe(2);
    expect(f.db.externalEffect.updateMany).toHaveBeenCalled();
    await expect(
      f.service.assign(actor, {
        connectionId: "connection",
        botIds: [],
        toolIds: [],
        resourceConstraints: { jiraProjects: ["bad key"] },
      }),
    ).rejects.toThrow();
  });
  it("keeps custom stdio discovery behind the configured executable allowlist", async () => {
    const connect = vi.spyOn(McpSession.prototype, "connectStdio").mockResolvedValue();
    vi.spyOn(McpSession.prototype, "listTools").mockResolvedValue({ tools: [] });
    const disabled = fixture();
    disabled.setRow({ catalogId: null, transport: "stdio", command: "/synthetic/server" });
    await expect(disabled.service.tools(actor, "connection")).rejects.toThrow(
      "not allowed to run here",
    );
    expect(connect).not.toHaveBeenCalled();
    const enabled = fixture({ stdioEnabled: true, allowedCommands: ["/synthetic/server"] });
    enabled.setRow({ catalogId: null, transport: "stdio", command: "/synthetic/server" });
    await enabled.service.tools(actor, "connection");
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "/synthetic/server",
        allowedCommands: ["/synthetic/server"],
      }),
    );
  });

  it("captures a manifest on completion and records discovery failures", async () => {
    const f = fixture();
    const inspect = vi
      .spyOn(McpConnector.prototype, "inspectServer")
      .mockResolvedValueOnce(manifest)
      .mockRejectedValueOnce(new Error("fake-secret"));
    await f.service.capture(actor, "connection");
    expect(f.row().manifest).toEqual(manifest);
    expect(f.row().connectionState).toBe("connected");
    await f.service.capture(actor, "connection");
    expect(f.row().connectionState).toBe("connected");
    expect(f.row().lastError).toBe("Could not reach this integration. Try again.");
    expect(JSON.stringify(f.row().recentErrors)).not.toContain("fake-secret");
    expect(inspect).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["an auth failure", new McpReauthorizationRequiredError("connection"), "needs-sign-in"],
    ["any other failure", new Error("fake-secret"), "connected"],
  ])("records %s on every custom server discovery", async (_, failure, state) => {
    const f = fixture();
    f.setRow({ catalogId: null });
    vi.spyOn(McpConnector.prototype, "inspectServer")
      .mockResolvedValueOnce(manifest)
      .mockRejectedValueOnce(failure);
    await f.service.capture(actor, "connection");
    expect(f.row().connectionState).toBe("connected");
    await expect(f.service.capture(actor, "connection")).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Could not connect this server. Check its configuration and try again.",
    });
    expect(f.row().connectionState).toBe(state);
    if (state === "connected")
      expect(f.row().lastError).toBe("Could not reach this integration. Try again.");
    expect(JSON.stringify(f.row())).not.toContain("fake-secret");
  });
  it.each([
    ["programs are off", {}],
    ["only other programs are allowed", { stdioEnabled: true, allowedCommands: ["/bin/other"] }],
  ])("says that the installation does not allow a program when %s", async (_, stdio) => {
    const f = fixture(stdio);
    f.setRow({
      catalogId: null,
      connectionState: "disconnected",
      transport: "stdio",
      command: "/bin/tea",
      endpoint: null,
    });
    const message =
      "This program is not allowed to run here. In the desktop app, add it under Settings > MCP > Edit config. On a server, its operator has to allow it first.";
    await expect(f.service.capture(actor, "connection")).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message,
    });
    expect(f.row()).toMatchObject({ connectionState: "discovery-failed", lastError: message });
  });
  it("says that the computer of a local program is not connected", async () => {
    const f = fixture();
    f.setRow({ catalogId: null, transport: "stdio", command: "/bin/tea", endpoint: null });
    vi.spyOn(McpConnector.prototype, "inspectServer").mockRejectedValueOnce(
      new McpComputerNotConnectedError(),
    );
    const message =
      "The computer that runs this program is not connected. Open the desktop app on it, then try again.";
    await expect(f.service.capture(actor, "connection")).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message,
    });
    expect(f.row().lastError).toBe(message);
  });
  it("keeps a connected custom server connected when re-authorization starts", async () => {
    const f = fixture();
    f.setRow({ catalogId: null, connectionState: "connected", revision: 4 });
    await f.service.beginAuthorization(actor, {
      serverId: "connection",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    expect(f.row()).toMatchObject({ connectionState: "connected", revision: 4 });
    vi.spyOn(McpConnector.prototype, "inspectServer").mockResolvedValue(manifest);
    await f.service.capture(actor, "connection");
    expect(f.row().connectionState).toBe("connected");
  });
  it("binds a re-authorization to its oauth session without changing a working connection", async () => {
    const f = fixture();
    f.setRow({ catalogId: null, connectionState: "connected", revision: 4 });
    const started = await f.service.beginAuthorization(actor, {
      serverId: "connection",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    expect(started).toMatchObject({ status: "authorization_required" });
    if (started.status !== "authorization_required") throw new Error("sign-in was not requested");
    expect(f.row()).toMatchObject({
      connectionState: "connected",
      revision: 4,
      pendingOauthSessionId: started.sessionId,
    });
  });
  it("records a re-authorization only after discovery, and keeps the connection when the old tokens return", async () => {
    const f = fixture();
    f.setRow({
      catalogId: null,
      connectionState: "connected",
      revision: 4,
      pendingOauthSessionId: "session",
    });
    vi.spyOn(McpConnector.prototype, "inspectServer").mockResolvedValue(manifest);
    await f.service.capture(actor, "connection", "session");
    expect(f.row()).toMatchObject({
      connectionState: "connected",
      pendingOauthSessionId: null,
      lastError: null,
    });
    expect(f.oauth.discardPriorConnected).toHaveBeenCalledWith("session");

    f.setRow({
      connectionState: "connected",
      pendingOauthSessionId: "session",
      lastError: null,
    });
    vi.spyOn(McpConnector.prototype, "inspectServer").mockRejectedValue(new Error("fake-secret"));
    f.oauth.restorePriorConnected.mockResolvedValue(true);
    await expect(f.service.capture(actor, "connection", "session")).rejects.toThrow();
    expect(f.oauth.restorePriorConnected).toHaveBeenCalledWith("connection", "session", actor);
    expect(f.row()).toMatchObject({
      connectionState: "connected",
      pendingOauthSessionId: null,
      lastError: "Could not reach this integration. Try again.",
    });

    f.setRow({
      connectionState: "connected",
      pendingOauthSessionId: "session",
      lastError: null,
    });
    f.oauth.restorePriorConnected.mockResolvedValue(false);
    await expect(f.service.capture(actor, "connection", "session")).rejects.toThrow();
    expect(f.row()).toMatchObject({
      connectionState: "needs-sign-in",
      pendingOauthSessionId: null,
      lastError: "Needs sign-in.",
    });
  });
  it("settles a re-authorization attempt even when restoring the old tokens changes the secret id", async () => {
    const f = fixture();
    f.setRow({
      catalogId: null,
      secretId: "old-secret",
      connectionState: "connected",
      pendingOauthSessionId: "session",
      lastError: null,
    });
    vi.spyOn(McpConnector.prototype, "inspectServer").mockRejectedValue(
      new McpReauthorizationRequiredError("connection"),
    );
    // A real restore writes the prior tokens back under a new secret id while the pending
    // id is still reserved, exactly like a live restorePriorConnected would.
    f.oauth.restorePriorConnected.mockImplementation(async () => {
      f.setRow({ secretId: "restored-secret" });
      return true;
    });
    await expect(f.service.capture(actor, "connection", "session")).rejects.toThrow();
    expect(f.row()).toMatchObject({
      connectionState: "connected",
      pendingOauthSessionId: null,
      secretId: "restored-secret",
      lastError: "Needs sign-in (refresh_unavailable).",
    });
  });
  it("does not let an older oauth session change a newer attempt", async () => {
    const f = fixture();
    f.setRow({
      catalogId: null,
      connectionState: "connected",
      revision: 4,
      pendingOauthSessionId: "newer",
    });
    vi.spyOn(McpConnector.prototype, "inspectServer").mockRejectedValue(new Error("fake-secret"));
    await expect(f.service.capture(actor, "connection", "older")).rejects.toThrow();
    expect(f.row()).toMatchObject({
      connectionState: "connected",
      revision: 4,
      pendingOauthSessionId: "newer",
    });
    expect(f.row().lastError).toBeUndefined();
  });
  it("does not let a slower begin rebind a server a faster begin already claimed", async () => {
    const f = fixture();
    f.setRow({
      catalogId: null,
      connectionState: "not-connected",
      pendingOauthSessionId: null,
    });
    const input = {
      serverId: "connection",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    };
    f.oauth.begin.mockImplementationOnce(async () => {
      await f.service.beginAuthorization(actor, input);
      return {
        status: "authorization_required" as const,
        sessionId: "slow",
        authorizationUrl: "https://example.test/authorize-slow",
      };
    });
    const slow = await f.service.beginAuthorization(actor, input);
    expect(slow).toEqual({ status: "replaced" });
    expect(f.row().pendingOauthSessionId).toEqual(expect.any(String));
    expect(f.oauth.begin).toHaveBeenCalledTimes(2);
  });
  it("does not let a slower begin rebind a server after a faster attempt finishes", async () => {
    const f = fixture();
    const startedAt = new Date("2026-09-25T12:00:00.000Z");
    f.setRow({
      catalogId: null,
      connectionState: "not-connected",
      pendingOauthSessionId: null,
      updatedAt: startedAt,
    });
    const input = {
      serverId: "connection",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    };
    f.oauth.begin.mockImplementationOnce(async () => {
      f.setRow({
        pendingOauthSessionId: null,
        connectionState: "connected",
        updatedAt: new Date("2026-09-25T12:00:02.000Z"),
      });
      return {
        status: "authorization_required" as const,
        sessionId: "slow",
        authorizationUrl: "https://example.test/authorize-slow",
      };
    });
    const slow = await f.service.beginAuthorization(actor, input);
    expect(slow).toEqual({ status: "replaced" });
    expect(f.row().pendingOauthSessionId).toBeNull();
  });
  it("replaces an expired pending sign-in when that id is still the one stored", async () => {
    const f = fixture();
    f.setRow({
      catalogId: null,
      connectionState: "not-connected",
      pendingOauthSessionId: "stale",
    });
    f.db.mcpOAuthSession.findFirst.mockResolvedValue({
      id: "stale",
      createdAt: new Date(Date.now() - 11 * 60 * 1000),
    });
    const result = await f.service.beginAuthorization(actor, {
      serverId: "connection",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    expect(result).toMatchObject({ status: "authorization_required" });
    if (result.status !== "authorization_required") throw new Error("sign-in was not requested");
    expect(f.row().pendingOauthSessionId).toBe(result.sessionId);
    expect(f.db.mcpServer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.not.objectContaining({ updatedAt: expect.anything() }),
      }),
    );
    expect(f.db.mcpServer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ pendingOauthSessionId: "stale" }),
      }),
    );
  });
  it("clears only the matching pending session when sign-in is cancelled", async () => {
    const f = fixture();
    f.setRow({
      catalogId: null,
      connectionState: "not-connected",
      pendingOauthSessionId: "ours",
    });
    await f.service.cancelAuthorization(actor, { serverId: "connection", sessionId: "other" });
    expect(f.row().pendingOauthSessionId).toBe("ours");
    await f.service.cancelAuthorization(actor, { serverId: "connection", sessionId: "ours" });
    expect(f.row().pendingOauthSessionId).toBeNull();
  });
  it("keeps a connected custom server connected when the sign-in probe times out", async () => {
    const f = fixture();
    f.setRow({ catalogId: null, connectionState: "connected", lastError: null });
    const failure = new Error("timed out");
    failure.name = "TimeoutError";
    f.oauth.begin.mockRejectedValue(failure);
    const read = vi.spyOn(McpConnector.prototype, "resourceTools").mockResolvedValue([]);
    await expect(
      f.service.beginAuthorization(actor, {
        serverId: "connection",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      }),
    ).rejects.toBe(failure);
    expect(f.row()).toMatchObject({
      connectionState: "connected",
      lastError: "Could not reach this integration. Try again.",
    });
    await expect(f.service.resourceTools(actor, "connection", "jira")).resolves.toEqual([]);
    expect(read).toHaveBeenCalled();
  });
  it("clears a custom server's earlier result while its browser sign-in is pending", async () => {
    const f = fixture();
    f.setRow({ catalogId: null, connectionState: "discovery-failed" });
    await f.service.beginAuthorization(actor, {
      serverId: "connection",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    expect(f.row().connectionState).toBe("not-connected");
  });
  it.each([
    [
      "a sign-in challenge without browser authorization",
      Object.assign(new Error("fake-provider-response"), { code: "MCP_OAUTH_UNAVAILABLE" }),
      "needs-sign-in",
    ],
    ["any other probe failure", new Error("fake-provider-response"), "discovery-failed"],
  ])("records %s when a custom server's OAuth probe fails", async (_, failure, state) => {
    const f = fixture();
    f.setRow({ catalogId: null, connectionState: "not-connected" });
    f.oauth.begin.mockRejectedValue(failure);
    await expect(
      f.service.beginAuthorization(actor, {
        serverId: "connection",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      }),
    ).rejects.toBe(failure);
    expect(f.row().connectionState).toBe(state);
    expect(JSON.stringify(f.row())).not.toContain("fake-provider-response");
  });
  it("requires a new explicit review when an assigned tool definition changes", async () => {
    const f = fixture();
    await f.service.assign(actor, {
      connectionId: "connection",
      botIds: ["bot"],
      toolIds: ["synthetic_read"],
      spaceToolPolicies: { synthetic_read: "allow" },
    });
    vi.spyOn(McpConnector.prototype, "inspectServer").mockResolvedValue({
      ...manifest,
      tools: manifest.tools.map((tool) => ({ ...tool, inputSchemaDigest: "f".repeat(64) })),
    });
    await f.service.capture(actor, "connection");
    expect(await f.service.grants(actor, "connection")).toEqual([
      { botId: "bot", access: "custom", toolIds: [], needsReview: true },
    ]);
    expect(f.row().spaceAllowedTools).toEqual([]);
    expect(f.row().spaceToolPolicies).toEqual({});
    expect(f.row().revision).toBe(3);
  });

  it("does not resurrect a connection revoked during discovery", async () => {
    const f = fixture();
    vi.spyOn(McpConnector.prototype, "inspectServer").mockImplementation(async () => {
      f.setRow({ enabled: false, revision: 2, connectionState: "not-connected" });
      return manifest;
    });
    await f.service.capture(actor, "connection");
    expect(f.row().connectionState).toBe("not-connected");
    expect(f.row().enabled).toBe(false);
  });
  it("stores exact grants and invalidates approvals when grants change", async () => {
    const f = fixture();
    expect(
      await f.service.assign(actor, {
        connectionId: "connection",
        botIds: ["bot"],
        toolIds: ["synthetic_read"],
      }),
    ).toEqual([
      { botId: "bot", access: "custom", toolIds: ["synthetic_read"], needsReview: false },
    ]);
    expect(f.row().spaceAllowedTools).toEqual(["synthetic_read"]);
    expect(f.row().revision).toBe(2);
    expect(f.db.botMcpServer.upsert).toHaveBeenCalledWith({
      where: { botId_serverId: { botId: "bot", serverId: "connection" } },
      create: expect.objectContaining({
        allowAllTools: false,
        needsReview: false,
        allowedTools: ["synthetic_read"],
      }),
      update: expect.objectContaining({ allowedTools: ["synthetic_read"] }),
    });
    expect(f.db.externalEffect.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "denied" } }),
    );
    await f.service.assign(actor, {
      connectionId: "connection",
      overrides: [{ botId: "bot", access: "inherit", toolIds: [] }],
      toolIds: [],
    });
    expect(await f.service.grants(actor, "connection")).toEqual([]);
  });
  it("preserves an omitted removal while saving the space tools", async () => {
    const f = fixture();
    await f.service.assign(actor, {
      connectionId: "connection",
      toolIds: ["synthetic_read"],
      overrides: [{ botId: "bot", access: "none", toolIds: [] }],
    });
    await f.service.assign(actor, {
      connectionId: "connection",
      toolIds: [],
      overrides: [],
    });
    expect(await f.service.grants(actor, "connection")).toEqual([
      { botId: "bot", access: "none", toolIds: [], needsReview: false },
    ]);
  });
  it("persists owner read policies, returns them, preserves omitted policies and supports Ask first", async () => {
    const f = fixture();
    const input = { connectionId: "connection", botIds: ["bot"], toolIds: ["synthetic_read"] };
    await f.service.assign(actor, { ...input, spaceToolPolicies: { synthetic_read: "allow" } });
    expect(f.row().spaceToolPolicies).toEqual({ synthetic_read: "allow" });
    expect((await f.service.list(actor)).connections[0]?.spaceToolPolicies).toEqual({
      synthetic_read: "allow",
    });
    await f.service.assign(actor, input);
    expect(f.row().spaceToolPolicies).toEqual({ synthetic_read: "allow" });
    await f.service.assign(actor, { ...input, spaceToolPolicies: { synthetic_read: "ask-first" } });
    expect(f.row().spaceToolPolicies).toEqual({ synthetic_read: "ask-first" });
    expect(f.row().revision).toBe(4);
    expect(f.db.externalEffect.updateMany).toHaveBeenCalledTimes(3);
    expect(f.db.spaceMember.findUnique).toHaveBeenCalledWith({ where: { spaceId_userId: actor } });
  });
  it.each(["member", "admin"])(
    "rejects policy updates from a space %s before any mutation",
    async (role) => {
      const f = fixture();
      f.db.spaceMember.findUnique.mockResolvedValue({ role });
      await expect(
        f.service.assign(actor, {
          connectionId: "connection",
          botIds: ["bot"],
          toolIds: ["synthetic_read"],
          spaceToolPolicies: { synthetic_read: "allow" },
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(f.db.botMcpServer.deleteMany).not.toHaveBeenCalled();
      expect(f.db.mcpServer.update).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["synthetic_update", "Synthetic write"],
    ["synthetic_read", "Read and delete an item"],
    ["synthetic_opaque", "An unknown action"],
  ])("rejects owner allow for write-classified %s before any mutation", async (id, description) => {
    const f = fixture();
    f.setRow({ manifest: { ...manifest, tools: [{ ...manifest.tools[0]!, id, description }] } });
    await expect(
      f.service.assign(actor, {
        connectionId: "connection",
        botIds: ["bot"],
        toolIds: [id],
        spaceToolPolicies: { [id]: "allow" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(f.row().spaceToolPolicies).toEqual({});
    expect(f.db.botMcpServer.deleteMany).not.toHaveBeenCalled();
    expect(f.db.mcpServer.update).not.toHaveBeenCalled();
  });
  it("rejects uncaptured and malformed policies", async () => {
    const f = fixture();
    for (const policies of [
      { absent_read: "allow" },
      { synthetic_read: "invalid" },
      { synthetic_read: { approval: "allow" } },
    ]) {
      await expect(
        f.service.assign(actor, {
          connectionId: "connection",
          botIds: [],
          toolIds: [],
          spaceToolPolicies: policies as never,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(f.db.botMcpServer.deleteMany).not.toHaveBeenCalled();
  });
  it("rejects foreign owners, bots, uncaptured tools, and unconnected accounts", async () => {
    const f = fixture();
    for (const other of [
      { ...actor, userId: "other" },
      { ...actor, spaceId: "other" },
    ]) {
      await expect(f.service.resourceTools(other, "connection", "notion")).rejects.toThrow();
      await expect(
        f.service.searchResources(other, {
          connectionId: "connection",
          kind: "notion",
          toolId: "synthetic_search",
          args: {},
        }),
      ).rejects.toThrow();
      await expect(f.service.grants(other, "connection")).rejects.toThrow();
      await expect(f.service.revoke(other, "connection")).rejects.toThrow();
      await expect(
        f.service.connect(other, {
          catalogId: "github",
          connectionId: "connection",
          token: "synthetic-test-value",
        }),
      ).rejects.toThrow();
      await expect(
        f.service.assign(other, { connectionId: "connection", botIds: ["bot"], toolIds: [] }),
      ).rejects.toThrow();
    }
    await expect(
      f.service.assign(actor, { connectionId: "connection", botIds: ["other"], toolIds: [] }),
    ).rejects.toThrow();
    await expect(
      f.service.assign(actor, {
        connectionId: "connection",
        botIds: ["bot"],
        toolIds: ["invented"],
      }),
    ).rejects.toThrow();
    f.setRow({ connectionState: "awaiting-consent" });
    await expect(
      f.service.assign(actor, { connectionId: "connection", botIds: ["bot"], toolIds: [] }),
    ).rejects.toThrow();
    expect(f.db.botMcpServer.createMany).not.toHaveBeenCalled();
  });
  it.each(["not-connected", "cancelled"] as const)(
    "revokes access, OAuth attempts and pending approvals into %s",
    async (state) => {
      const f = fixture();
      f.setRow({ spaceToolPolicies: { synthetic_read: "allow" } });
      await f.service.revoke(actor, "connection", state);
      expect(f.row()).toMatchObject({
        enabled: false,
        connectionState: state,
        spaceAllowedTools: [],
        spaceToolPolicies: {},
        revision: 2,
      });
      expect(f.db.botMcpServer.updateMany).toHaveBeenCalled();
      expect(f.db.mcpOAuthSession.deleteMany).toHaveBeenCalled();
      expect(f.db.externalEffect.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          spaceId: actor.spaceId,
          run: { userId: actor.userId },
          status: { in: ["intended", "approved"] },
        }),
        data: { status: "denied" },
      });
      expect(f.oauth.forgetPending).toHaveBeenCalledWith({ serverId: "connection", ...actor });
    },
  );
  it("asks for a review of a suspended limit after a reconnect", async () => {
    const f = fixture();
    const save = (access: "custom" | "none", toolIds: string[]) =>
      f.service.assign(actor, {
        connectionId: "connection",
        toolIds: ["synthetic_read"],
        overrides: [{ botId: "bot", access, toolIds }],
      });
    await save("custom", ["synthetic_read"]);
    await save("none", []);
    expect(await f.service.grants(actor, "connection")).toEqual([
      { botId: "bot", access: "none", toolIds: ["synthetic_read"], needsReview: false },
    ]);
    await f.service.revoke(actor, "connection");
    expect(await f.service.grants(actor, "connection")).toEqual([
      { botId: "bot", access: "none", toolIds: [], needsReview: true },
    ]);
  });
  it("keeps an explicit removal through revoke and reconnect", async () => {
    const f = fixture();
    await f.service.assign(actor, {
      connectionId: "connection",
      toolIds: ["synthetic_read"],
      overrides: [{ botId: "bot", access: "none", toolIds: [] }],
    });
    await f.service.revoke(actor, "connection");
    expect(await f.service.grants(actor, "connection")).toEqual([
      { botId: "bot", access: "none", toolIds: [], needsReview: false },
    ]);
    f.setRow({ enabled: true, connectionState: "awaiting-consent" });
    vi.spyOn(f.service, "tools").mockResolvedValue(manifest);
    await f.service.capture(actor, "connection");
    expect(f.row().spaceAllowedTools).toEqual(["synthetic_read"]);
    expect(await f.service.grants(actor, "connection")).toEqual([
      { botId: "bot", access: "none", toolIds: [], needsReview: false },
    ]);
  });
  it("keeps a narrowed allowlist when the same connection signs in again", async () => {
    const f = fixture();
    const wider = captureIntegrationManifest(
      [
        {
          name: "synthetic_read",
          description: "Synthetic test fixture, not a vendor tool",
          inputSchema: { type: "object" },
        },
        {
          name: "synthetic_delete",
          description: "Synthetic test fixture, not a vendor tool",
          inputSchema: { type: "object" },
        },
      ],
      "synthetic-1",
    );
    f.setRow({ catalogId: "notion", endpoint: "https://mcp.notion.com/mcp", name: "Notion" });
    await f.service.assign(actor, {
      connectionId: "connection",
      toolIds: ["synthetic_read"],
      spaceToolPolicies: { synthetic_read: "allow" },
    });
    f.oauth.begin.mockImplementation(async (input: { sessionId: string }) => ({
      status: "authorization_required" as const,
      sessionId: input.sessionId,
      authorizationUrl: "https://example.test/authorize",
    }));
    vi.spyOn(f.service, "tools").mockResolvedValue(wider);
    const started = await f.service.connect(actor, {
      catalogId: "notion",
      connectionId: "connection",
    });
    await f.service.capture(actor, "connection", started.sessionId!);
    expect(f.row().spaceAllowedTools).toEqual(["synthetic_read"]);
    expect(f.row().spaceToolPolicies).toEqual({ synthetic_read: "allow" });
    expect(f.row().needsReview).toBe(true);
    expect(f.row().spaceAllowedTools).not.toContain("synthetic_delete");
  });
});

it("asks for a review when a tool no longer says it only reads after signing in again", async () => {
  const f = fixture();
  const tools = (readOnlyHint: boolean) => ({
    ...manifest,
    tools: manifest.tools.map((tool) => ({ ...tool, annotations: { readOnlyHint } })),
  });
  f.setRow({
    connectionState: "awaiting-consent",
    manifest: tools(true),
    spaceAllowedTools: ["synthetic_read"],
  } as unknown as Partial<McpServer>);
  vi.spyOn(f.service, "tools").mockResolvedValue(tools(false));
  await f.service.capture(actor, "connection");
  expect(f.row()).toMatchObject({ needsReview: true, spaceAllowedTools: [] });
});

describe("connection recovery and health", () => {
  it("does not replace a successful concurrent token refresh with an older sign-in failure", async () => {
    const f = fixture();
    f.setRow({ secretId: "old-secret", lastError: null });
    vi.spyOn(f.service, "tools").mockImplementation(async () => {
      f.setRow({ secretId: "refreshed-secret", connectionState: "connected" });
      throw new McpReauthorizationRequiredError("connection", "invalid_token");
    });
    await f.service.capture(actor, "connection");
    expect(f.row()).toMatchObject({
      secretId: "refreshed-secret",
      connectionState: "connected",
      lastError: null,
    });
  });
  it("preserves unchanged tools, grants and owner policies across successful health checks", async () => {
    const f = fixture();
    await f.service.assign(actor, {
      connectionId: "connection",
      botIds: ["bot"],
      toolIds: ["synthetic_read"],
      spaceToolPolicies: { synthetic_read: "allow" },
    });
    const revision = f.row().revision;
    vi.spyOn(McpConnector.prototype, "inspectServer").mockResolvedValue(manifest);
    await f.service.capture(actor, "connection");
    expect(f.row().revision).toBe(revision);
    expect(f.row().lastSuccessAt).toBeInstanceOf(Date);
    expect(await f.service.grants(actor, "connection")).toEqual([
      { botId: "bot", access: "custom", toolIds: ["synthetic_read"], needsReview: false },
    ]);
  });
  it("expires consent after ten minutes and removes its credentials and sessions", async () => {
    const f = fixture();
    f.setRow({
      connectionState: "awaiting-consent",
      consentStartedAt: new Date(Date.now() - 600_001),
    });
    await f.service.expireConsent({ ...actor, isDeploymentOwner: true } as never);
    expect(f.row()).toMatchObject({
      connectionState: "not-connected",
      enabled: false,
      lastError: "Sign-in timed out.",
      consentStartedAt: null,
    });
    expect(f.db.mcpOAuthSession.deleteMany).toHaveBeenCalled();
    expect(f.oauth.forgetPending).toHaveBeenCalled();
    expect(f.db.mcpServer.findMany.mock.calls[0]?.[0]).not.toHaveProperty(
      "where.isDeploymentOwner",
    );
  });
  it("does not expire a sign-in that completed after the expiry query", async () => {
    const f = fixture();
    f.setRow({
      connectionState: "awaiting-consent",
      consentStartedAt: new Date(Date.now() - 600_001),
    });
    const query = f.db.mcpServer.findMany.getMockImplementation()!;
    f.db.mcpServer.findMany.mockImplementationOnce(async () => {
      const rows = await query();
      f.setRow({ connectionState: "connected", revision: 2 });
      return rows;
    });
    await f.service.expireConsent(actor);
    expect(f.row().connectionState).toBe("connected");
    expect(f.db.mcpOAuthSession.deleteMany).not.toHaveBeenCalled();
  });
  it("cancels the current connection even after the session revision changed", async () => {
    const f = fixture();
    f.setRow({ revision: 9, connectionState: "awaiting-consent" });
    await f.service.revoke(actor, "connection", "cancelled");
    expect(f.row()).toMatchObject({ enabled: false, connectionState: "cancelled", revision: 10 });
  });
  it("only schedules health checks for granted connections due after thirty minutes", async () => {
    const f = fixture();
    f.db.mcpServer.findMany.mockResolvedValue([]);
    await f.service.checkGranted();
    expect(f.db.mcpServer.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          enabled: true,
          connectionState: "connected",
          needsReview: false,
          spaceAllowedTools: { not: [] },
          OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: expect.any(Date) } }],
        }),
      }),
    );
    const query = f.db.mcpServer.findMany.mock.calls.at(-1)![0] as {
      where: { OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: Date } }] };
    };
    expect(Date.now() - query.where.OR[1].lastCheckedAt.lte.getTime()).toBeGreaterThanOrEqual(
      1_800_000,
    );
  });
  it.each([
    { kind: "desktop", connectionId: null, assignable: true },
    { kind: "desktop", connectionId: "saved-container", assignable: false },
    { kind: "desktop", connectionId: "", assignable: false },
    { kind: "docker", connectionId: null, assignable: false },
    { kind: "unknown", connectionId: null, assignable: false },
  ])(
    "checks host CLI assignment against actual placement: %j",
    async ({ assignable, ...computer }) => {
      const f = fixture();
      f.setRow({ transport: "host-cli" });
      // Return the row even if the query would exclude it to exercise the shared predicate too.
      f.db.bot.findMany.mockResolvedValue([{ id: "bot", computer }]);
      const assignment = f.service.assign(actor, {
        connectionId: "connection",
        botIds: ["bot"],
        toolIds: ["synthetic_read"],
      });
      if (assignable) {
        await expect(assignment).resolves.toEqual([
          { botId: "bot", access: "custom", toolIds: ["synthetic_read"], needsReview: false },
        ]);
        expect(f.db.botMcpServer.upsert).toHaveBeenCalledOnce();
      } else {
        await expect(assignment).rejects.toBeInstanceOf(IsolationError);
        expect(f.db.botMcpServer.upsert).not.toHaveBeenCalled();
        expect(f.db.mcpServer.update).not.toHaveBeenCalled();
        expect(f.db.externalEffect.updateMany).not.toHaveBeenCalled();
      }
      expect(f.db.bot.findMany).toHaveBeenCalledExactlyOnceWith({
        where: {
          id: { in: ["bot"] },
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
          computer: { connectionId: null },
        },
        select: { id: true, computer: { select: { kind: true, connectionId: true } } },
      });
    },
  );
  it("creates a host grant without copying a credential into the secret store", async () => {
    const f = fixture();
    vi.spyOn(f.service, "hostSignIns").mockResolvedValue([
      {
        id: "github",
        command: "gh",
        state: "signed-in",
        identity: "test-account",
        workspace: "github.example.test",
        checkedAt: new Date().toISOString(),
      },
    ]);
    const result = await f.service.connect(actor, { catalogId: "github", authKind: "host" });
    expect(result.connection).toMatchObject({
      state: "connected",
      transport: "host-cli",
      manifest: { account: "test-account" },
    });
    expect(f.db.secret.create).not.toHaveBeenCalled();
    expect(f.row().secretId).toBeNull();
    await f.service.assign(actor, {
      connectionId: result.connection.id,
      botIds: ["bot"],
      toolIds: ["execute_command"],
    });
    expect(f.db.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ computer: { connectionId: null } }),
      }),
    );
    await expect(
      f.service.assign(actor, {
        connectionId: result.connection.id,
        botIds: ["bot"],
        toolIds: ["execute_command"],
        spaceToolPolicies: { execute_command: "allow" },
      }),
    ).rejects.toThrow("Writes always ask");
  });
});

describe("explicit tool review", () => {
  it("saves a bot selection, clears review, and explicitly widens the space ceiling", async () => {
    const f = fixture();
    f.setRow({ needsReview: true });
    await f.service.reviewTools(actor, {
      connectionId: "connection",
      revision: 1,
      botId: "bot",
      toolIds: ["synthetic_read"],
      approveSpace: true,
    });
    expect(f.db.botMcpServer.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          botId: "bot",
          access: "custom",
          allowedTools: ["synthetic_read"],
          needsReview: false,
          allowAllTools: false,
        }),
        update: expect.objectContaining({ allowedTools: ["synthetic_read"], needsReview: false }),
      }),
    );
    expect(f.row().spaceAllowedTools).toEqual(["synthetic_read"]);
    expect(f.row().needsReview).toBe(false);
    expect(f.db.externalEffect.updateMany).toHaveBeenCalled();
  });
  it("does not change the space ceiling during bot-only review", async () => {
    const f = fixture();
    f.setRow({ spaceAllowedTools: ["synthetic_read"], needsReview: false });
    f.db.spaceMember.findUnique.mockResolvedValue({ role: "member" });
    await f.service.reviewTools(actor, {
      connectionId: "connection",
      revision: 1,
      botId: "bot",
      toolIds: ["synthetic_read"],
      approveSpace: false,
    });
    expect(f.row().spaceAllowedTools).toEqual(["synthetic_read"]);
    expect(f.db.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ spaceId: "space", userId: "owner", archivedAt: null }),
      }),
    );
  });
  it.each([
    { botId: "other-bot", connectionId: "connection" },
    { botId: "bot", connectionId: "other-server" },
  ])("refuses a foreign bot or server", async (input) => {
    const f = fixture();
    await expect(
      f.service.reviewTools(actor, { ...input, toolIds: ["synthetic_read"], approveSpace: true }),
    ).rejects.toThrow();
    expect(f.db.botMcpServer.upsert).not.toHaveBeenCalled();
    expect(f.db.mcpServer.update).not.toHaveBeenCalled();
  });
  it("refuses cross-space and cross-owner access", async () => {
    const f = fixture();
    for (const caller of [
      { ...actor, spaceId: "other-space" },
      { ...actor, userId: "other-user" },
    ])
      await expect(
        f.service.reviewTools(caller, {
          connectionId: "connection",
          revision: 1,
          botId: "bot",
          toolIds: ["synthetic_read"],
          approveSpace: true,
        }),
      ).rejects.toThrow();
    expect(f.db.botMcpServer.upsert).not.toHaveBeenCalled();
  });
  it.each([undefined, "bot"])("refuses non-owner space permission changes", async (botId) => {
    const f = fixture();
    f.db.spaceMember.findUnique.mockResolvedValue({ role: "member" });
    await expect(
      f.service.reviewTools(actor, {
        connectionId: "connection",
        revision: 1,
        botId,
        toolIds: ["synthetic_read"],
        approveSpace: true,
      }),
    ).rejects.toThrow("Only the space owner");
    expect(f.db.botMcpServer.upsert).not.toHaveBeenCalled();
    expect(f.db.mcpServer.update).not.toHaveBeenCalled();
  });
  it("refuses a member bot-only review while the server needs review even inside the space ceiling", async () => {
    const f = fixture();
    f.setRow({ needsReview: true, spaceAllowedTools: ["synthetic_read"] });
    f.db.spaceMember.findUnique.mockResolvedValue({ role: "member" });
    await expect(
      f.service.reviewTools(actor, {
        connectionId: "connection",
        revision: 1,
        botId: "bot",
        toolIds: ["synthetic_read"],
        approveSpace: false,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Ask the space owner to review these tools in Settings.",
    });
    expect(f.db.botMcpServer.upsert).not.toHaveBeenCalled();
    expect(f.db.mcpServer.update).not.toHaveBeenCalled();
    expect(f.db.mcpServer.updateMany).not.toHaveBeenCalled();
    expect(f.db.externalEffect.updateMany).not.toHaveBeenCalled();
    expect(f.row().spaceAllowedTools).toEqual(["synthetic_read"]);
    expect(f.row().needsReview).toBe(true);
  });
  it("refuses a bot selection outside the space ceiling and uncaptured tools", async () => {
    const f = fixture();
    await expect(
      f.service.reviewTools(actor, {
        connectionId: "connection",
        revision: 1,
        botId: "bot",
        toolIds: ["synthetic_read"],
        approveSpace: false,
      }),
    ).rejects.toThrow("Ask the space owner");
    await expect(
      f.service.reviewTools(actor, {
        connectionId: "connection",
        revision: 1,
        botId: "bot",
        toolIds: ["uncaptured"],
        approveSpace: true,
      }),
    ).rejects.toThrow("Review the available tools");
    expect(f.db.botMcpServer.upsert).not.toHaveBeenCalled();
  });
  it("does not let the older assign RPC bypass the space owner boundary", async () => {
    const f = fixture();
    f.db.spaceMember.findUnique.mockResolvedValue({ role: "member" });
    await expect(
      f.service.assign(actor, {
        connectionId: "connection",
        revision: 1,
        overrides: [],
        toolIds: ["synthetic_read"],
      }),
    ).rejects.toThrow("Only the space owner");
    expect(f.db.mcpServer.update).not.toHaveBeenCalled();
  });
  it("returns review facts without granting tools or discovering remotely", async () => {
    const f = fixture();
    const value = await f.service.toolReview(actor, {
      connectionId: "connection",
      revision: 1,
      botId: "bot",
    });
    expect(value.manifest).toEqual(manifest);
    expect(value.canApproveSpace).toBe(true);
    expect(f.db.mcpServer.update).not.toHaveBeenCalled();
    expect(f.db.botMcpServer.upsert).not.toHaveBeenCalled();
  });
});

it("refuses stale review before changing permissions", async () => {
  const f = fixture();
  f.setRow({ revision: 2 });
  await expect(
    f.service.reviewTools(actor, {
      connectionId: "connection",
      revision: 1,
      botId: "bot",
      toolIds: ["synthetic_read"],
      approveSpace: true,
    }),
  ).rejects.toThrow("Tools changed");
  expect(f.db.botMcpServer.upsert).not.toHaveBeenCalled();
  expect(f.db.mcpServer.update).not.toHaveBeenCalled();
});
