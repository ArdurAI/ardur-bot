import { randomUUID } from "node:crypto";
import type {
  EncryptedSecretStore,
  McpHostClient,
  McpOAuthBroker,
  RemoteConnectorDependencies,
} from "@ardurbot/adapters";
import {
  assertSafeRemoteUrl,
  bumpMcpServerRevision,
  CONSENT_TTL_MS,
  captureIntegrationManifest,
  connectableIntegration,
  hostIntegrationTools,
  INTEGRATION_HEALTH_INTERVAL_MS,
  integrationById,
  integrationCatalog,
  integrationFailure,
  isMcpOAuthAttemptReplaced,
  lockMcpServerRevision,
  McpClientRegistrationRequiredError,
  McpComputerNotConnectedError,
  McpConnector,
  McpProgramNotAllowedError,
  McpReauthorizationRequiredError,
} from "@ardurbot/adapters";
import type {
  Actor,
  HostIntegration,
  IntegrationConnection,
  IntegrationManifest,
  IntegrationResourceConstraints,
  IntegrationResourceKind,
  SpaceToolPolicies,
} from "@ardurbot/contracts";
import {
  computerRunsOnHost,
  IntegrationManifestSchema,
  IntegrationResourceConstraintsSchema,
  IntegrationStateSchema,
  MCP_INVALID_TOKEN_CODE,
  mcpSignInDiagnostic,
  SpaceToolPoliciesSchema,
} from "@ardurbot/contracts";
import { integrationToolKind } from "@ardurbot/core";
import type { McpServer, PrismaClient } from "@ardurbot/db";
import { IsolationError, Prisma } from "@ardurbot/db";
import { ORPCError } from "@orpc/server";

type Owner = Pick<Actor, "spaceId" | "userId">;

export function connectionDto(
  server: McpServer,
  needsReview = server.needsReview,
): IntegrationConnection {
  const manifest = IntegrationManifestSchema.safeParse(server.manifest);
  return {
    id: server.id,
    catalogId: server.catalogId ?? "",
    state: IntegrationStateSchema.parse(server.connectionState),
    revision: server.revision,
    manifest: manifest.success ? manifest.data : null,
    needsReview,
    spaceAllowedTools: Array.isArray(server.spaceAllowedTools)
      ? server.spaceAllowedTools.filter((id): id is string => typeof id === "string")
      : [],
    transport: server.transport,
    consentStartedAt: server.consentStartedAt?.toISOString() ?? null,
    lastCheckedAt: server.lastCheckedAt?.toISOString() ?? null,
    lastSuccessAt: server.lastSuccessAt?.toISOString() ?? null,
    lastUsedAt: server.lastUsedAt?.toISOString() ?? null,
    lastError: server.lastError ?? null,
    recentErrors: Array.isArray(server.recentErrors)
      ? (server.recentErrors as Array<{ at: string; message: string }>)
      : [],
    resourceConstraints:
      IntegrationResourceConstraintsSchema.safeParse(server.resourceConstraints).data ?? {},
    spaceToolPolicies: SpaceToolPoliciesSchema.safeParse(server.spaceToolPolicies).data ?? {},
  };
}

/** Trusted catalog lifecycle. All row lookups are scoped to the signed-in owner and space. */
type BotServer = { botId: string; serverId: string; spaceId: string; userId: string };

/** Bots with their own limit, including those that are switched off and will get it back. */
export const limitedToSomeTools = {
  OR: [{ access: "custom" }, { access: "none", NOT: { allowedTools: { equals: [] } } }],
} satisfies Prisma.BotMcpServerWhereInput;

/** Switches a server off for one bot. The bot's own limit stays stored for `switchServerOn`. */
export async function switchServerOff(tx: Prisma.TransactionClient, row: BotServer) {
  await tx.botMcpServer.updateMany({
    where: { ...row, access: "inherit" },
    data: { access: "none", allowedTools: [] },
  });
  // "No tools" is a limit too; without this mark it would look like "no limit".
  await tx.botMcpServer.updateMany({
    where: { ...row, access: "custom", allowedTools: { equals: [] } },
    data: { access: "none", needsReview: true },
  });
  await tx.botMcpServer.updateMany({
    where: { ...row, access: "custom" },
    data: { access: "none" },
  });
  await tx.botMcpServer.createMany({ data: [{ ...row, access: "none" }], skipDuplicates: true });
}

export async function switchServerOn(tx: Prisma.TransactionClient, row: BotServer) {
  await tx.botMcpServer.updateMany({
    where: {
      ...row,
      access: "none",
      OR: [{ needsReview: true }, { NOT: { allowedTools: { equals: [] } } }],
    },
    data: { access: "custom" },
  });
  await tx.botMcpServer.deleteMany({ where: { ...row, access: "none" } });
}

export class IntegrationConnections {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly oauth: McpOAuthBroker,
    private readonly secrets: EncryptedSecretStore,
    private readonly webOrigin: string,
    private readonly network: RemoteConnectorDependencies = {},
    private readonly stdio: {
      stdioEnabled?: boolean;
      allowedCommands?: string[];
      hostMcp?: McpHostClient;
    } = {},
    readonly hostSignIns: (actor: Owner) => Promise<HostIntegration[]> = async () => [],
  ) {}

  async list(actor: Owner) {
    await this.expireConsent(actor);
    const servers = await this.prisma.mcpServer.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId, catalogId: { not: null } },
      include: { assignments: true },
      orderBy: { createdAt: "desc" },
    });
    return {
      webUrl: new URL("/", this.webOrigin).toString(),
      hostSignIns: await this.hostSignIns(actor),
      catalog: integrationCatalog.map((descriptor) => ({
        ...descriptor,
        oauthAvailable: Boolean(this.oauthApp(descriptor.id)),
      })),
      connections: servers.map((row) => connectionDto(row)),
    };
  }

  async owned(actor: Owner, id: string): Promise<McpServer> {
    const server = await this.prisma.mcpServer.findFirst({
      where: { id, spaceId: actor.spaceId, userId: actor.userId },
    });
    if (!server) throw new IsolationError();
    return server;
  }

  async tools(actor: Owner, id: string): Promise<IntegrationManifest> {
    const server = await this.owned(actor, id);
    if (!server.enabled) throw new Error("Connect this integration first.");
    if (server.transport === "host-cli") return this.hostManifest(actor, server.catalogId!);
    const connector = new McpConnector(
      this.prisma,
      this.secrets,
      { network: this.network, ...this.stdio },
      this.oauth,
    );
    try {
      return await connector.inspectServer(server, {
        operationId: "integrations.discover",
        traceId: "integrations.discover",
        spaceId: actor.spaceId,
        userId: actor.userId,
        signal: AbortSignal.timeout(30_000),
      });
    } finally {
      await connector.close();
    }
  }

  private async hostManifest(actor: Owner, catalogId: string): Promise<IntegrationManifest> {
    const identity = (await this.hostSignIns(actor)).find((entry) => entry.id === catalogId);
    if (identity?.state === "needs-sign-in")
      throw new McpReauthorizationRequiredError(catalogId, "host_sign_in_required");
    if (identity?.state !== "signed-in") throw new Error("Host sign-in is unavailable.");
    return {
      ...captureIntegrationManifest(hostIntegrationTools, "1"),
      account: identity.identity,
      workspace: identity.workspace,
      scopes: [],
    };
  }

  private async connectHost(actor: Owner, catalogId: string, connectionId?: string) {
    const descriptor = integrationById(catalogId);
    if (!descriptor?.hostCli) throw new IsolationError();
    const manifest = await this.hostManifest(actor, catalogId);
    const existing = connectionId ? await this.owned(actor, connectionId) : null;
    if (existing && (existing.catalogId !== catalogId || existing.transport !== "host-cli"))
      throw new IsolationError();
    if (existing) await this.revoke(actor, existing.id);
    const data = {
      ...actor,
      catalogId,
      name: descriptor.name,
      transport: "host-cli",
      enabled: true,
      connectionState: "connected",
      manifest,
      lastSuccessAt: new Date(),
      lastCheckedAt: new Date(),
      lastError: null,
      secretId: null,
    };
    const server = existing
      ? await this.prisma.mcpServer.update({ where: { id: existing.id }, data })
      : await this.prisma.mcpServer.create({
          data: { ...data, slug: `host-${catalogId}-${randomUUID().slice(0, 8)}` },
        });
    return { connection: connectionDto(server), authorizationUrl: null, sessionId: null };
  }

  /**
   * Compare-and-set the pending session before any probe. The id this call observed,
   * live or expired, is replaced only while it is still the stored value.
   */
  private async claimSignIn(
    actor: Owner,
    server: McpServer,
  ): Promise<{ status: "replaced" | "disabled" } | { sessionId: string }> {
    if (!server.enabled) return { status: "disabled" };
    const sessionId = randomUUID();
    const reserved = await this.prisma.mcpServer.updateMany({
      where: {
        id: server.id,
        spaceId: actor.spaceId,
        userId: actor.userId,
        enabled: true,
        pendingOauthSessionId: server.pendingOauthSessionId ?? null,
      },
      data: {
        pendingOauthSessionId: sessionId,
        ...(!server.catalogId && server.connectionState !== "connected"
          ? { connectionState: "not-connected" }
          : {}),
      },
    });
    if (!reserved.count) return { status: "replaced" };
    return { sessionId };
  }

  async beginAuthorization(actor: Owner, input: { serverId: string; redirectUri: string }) {
    const server = await this.owned(actor, input.serverId);
    const claimed = await this.claimSignIn(actor, server);
    if ("status" in claimed) return claimed;
    const sessionId = claimed.sessionId;
    let started: Awaited<ReturnType<McpOAuthBroker["begin"]>>;
    try {
      started = await this.oauth.begin({
        ...input,
        spaceId: actor.spaceId,
        userId: actor.userId,
        sessionId,
      });
    } catch (error) {
      const released = await this.releaseAttempt(actor, server.id, sessionId);
      if (isMcpOAuthAttemptReplaced(error)) return { status: "replaced" as const };
      if (released && !server.catalogId) await this.recordFailure(actor, server, error);
      throw error;
    }
    if (started.status !== "authorization_required") {
      const released = await this.releaseAttempt(actor, server.id, sessionId);
      if (released && started.status !== "replaced") await this.capture(actor, input.serverId);
      return released ? started : { status: "replaced" as const };
    }
    const current = await this.owned(actor, server.id);
    if (current.pendingOauthSessionId !== sessionId) {
      await this.releaseAttempt(actor, server.id, sessionId);
      return { status: "replaced" as const };
    }
    return { ...started, sessionId };
  }

  /**
   * Drop this attempt's OAuth session row and in-memory state, and its pending id when it
   * still holds it. A newer id stays. An attempt that lost the id after its session was
   * stored calls this too, so repeated connects never pile up against the pending limit.
   */
  private async releaseAttempt(actor: Owner, serverId: string, sessionId: string) {
    const released = await this.prisma.mcpServer.updateMany({
      where: {
        id: serverId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        enabled: true,
        pendingOauthSessionId: sessionId,
      },
      data: { pendingOauthSessionId: null },
    });
    this.oauth.discardSession(sessionId);
    await this.prisma.mcpOAuthSession.deleteMany({
      where: { id: sessionId, spaceId: actor.spaceId, userId: actor.userId },
    });
    return released.count > 0;
  }

  /** Drop this attempt's pending id. A different id is left alone. */
  async cancelAuthorization(actor: Owner, input: { serverId: string; sessionId: string }) {
    await this.prisma.mcpServer.updateMany({
      where: {
        id: input.serverId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        enabled: true,
        pendingOauthSessionId: input.sessionId,
      },
      data: { pendingOauthSessionId: null, consentStartedAt: null },
    });
    await this.prisma.mcpOAuthSession.deleteMany({
      where: {
        id: input.sessionId,
        serverId: input.serverId,
        spaceId: actor.spaceId,
        userId: actor.userId,
      },
    });
    this.oauth.discardSession(input.sessionId);
  }

  private oauthApp(catalogId: string) {
    const app = integrationById(catalogId)?.oauthApp;
    const clientId = app && process.env[app.clientIdEnv]?.trim();
    const clientSecret = app && process.env[app.clientSecretEnv]?.trim();
    return clientId && clientSecret
      ? {
          client_id: clientId,
          client_secret: clientSecret,
          token_endpoint_auth_method: "client_secret_post" as const,
        }
      : undefined;
  }

  async connect(
    actor: Owner,
    input: {
      catalogId: string;
      connectionId?: string;
      host?: string;
      token?: string;
      authKind?: "oauth" | "token" | "host";
      oauthClient?: { clientId: string; clientSecret?: string };
    },
  ) {
    actor = { spaceId: actor.spaceId, userId: actor.userId };
    if (input.authKind === "host")
      return this.connectHost(actor, input.catalogId, input.connectionId);
    const prior = input.connectionId ? await this.owned(actor, input.connectionId) : null;
    const descriptor = connectableIntegration(
      input.catalogId,
      input.host ?? (prior?.catalogId === "azure" ? (prior.endpoint ?? undefined) : undefined),
    );
    if (descriptor.transport === "host-cli")
      throw new ORPCError("BAD_REQUEST", { message: "Use the sign-in on this computer." });
    const authKind = input.authKind ?? descriptor.authKind;
    let oauthApp = input.oauthClient
      ? {
          client_id: input.oauthClient.clientId,
          ...(input.oauthClient.clientSecret
            ? { client_secret: input.oauthClient.clientSecret }
            : {}),
          token_endpoint_auth_method: input.oauthClient.clientSecret
            ? ("client_secret_post" as const)
            : ("none" as const),
        }
      : this.oauthApp(descriptor.id);
    if (!oauthApp && prior?.secretId && prior.catalogId === descriptor.id) {
      const secret = await this.prisma.secret.findFirst({
        where: { id: prior.secretId, ...actor },
      });
      if (secret) {
        try {
          const stored = JSON.parse(this.secrets.load(secret.ciphertext, secret.id)) as {
            oauth?: { clientInformation?: typeof oauthApp };
          };
          oauthApp = stored.oauth?.clientInformation;
        } catch {
          throw new ORPCError("BAD_REQUEST", { message: "Enter the client registration again." });
        }
      }
    }
    if (
      authKind === "token" &&
      (descriptor.authKind !== "token" ||
        !input.token ||
        input.token.length > 16_384 ||
        /\s/.test(input.token))
    )
      throw new ORPCError("BAD_REQUEST", {
        message: "Enter a valid token.",
        data: { code: MCP_INVALID_TOKEN_CODE },
      });
    if (authKind === "oauth" && (input.token || (descriptor.authKind === "token" && !oauthApp)))
      throw new ORPCError("BAD_REQUEST", {
        message: "Sign-in is not configured for this integration.",
      });
    // Uses the existing DNS/IP checks, without a vendor exemption.
    await assertSafeRemoteUrl(descriptor.endpoint!, this.network.resolveHostname);
    let server: McpServer;
    let oauthSessionId = "";
    const replaced = async () => ({
      connection: connectionDto(await this.owned(actor, server.id)),
      authorizationUrl: null,
      sessionId: null,
      status: "replaced" as const,
    });
    if (input.connectionId) {
      server = await this.owned(actor, input.connectionId);
      if (
        server.catalogId !== descriptor.id ||
        (input.host && server.endpoint !== descriptor.endpoint)
      )
        throw new IsolationError();
      // Re-sign-in drops credentials but keeps the tool choices capture compares.
      await this.revoke(actor, server.id, "not-connected", undefined, { preserveGrants: true });
      server = await this.prisma.mcpServer.update({
        where: { id: server.id },
        data: {
          enabled: true,
          connectionState: "awaiting-consent",
          consentStartedAt: new Date(),
          lastError: null,
        },
      });
    } else {
      const id = randomUUID();
      server = await this.prisma.mcpServer.create({
        data: {
          id,
          spaceId: actor.spaceId,
          userId: actor.userId,
          slug: `catalog-${descriptor.id}-${id.slice(0, 8)}`,
          name: descriptor.name,
          transport: "streamable_http",
          endpoint: descriptor.endpoint,
          catalogId: descriptor.id,
          connectionState: "awaiting-consent",
          consentStartedAt: new Date(),
        },
      });
    }
    try {
      if (authKind === "token") {
        const stored = await this.secrets.put(JSON.stringify({ secret: input.token }), {
          operationId: "integrations.connect",
          traceId: "integrations.connect",
          ...actor,
          signal: AbortSignal.timeout(30_000),
        });
        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${server.id}))`;
          const current = await tx.mcpServer.findFirst({
            where: { id: server.id, ...actor, enabled: true, revision: server.revision },
          });
          if (!current) throw new IsolationError();
          await tx.secret.create({ data: { ...stored, ...actor, kind: "mcp" } });
          await tx.mcpServer.update({ where: { id: server.id }, data: { secretId: stored.id } });
        });
        await this.capture(actor, server.id);
        return {
          connection: connectionDto(await this.owned(actor, server.id)),
          authorizationUrl: null,
          sessionId: null,
        };
      }
      const claimed = await this.claimSignIn(actor, server);
      if ("status" in claimed) return await replaced();
      oauthSessionId = claimed.sessionId;
      const started = await this.oauth.begin({
        serverId: server.id,
        spaceId: actor.spaceId,
        userId: actor.userId,
        redirectUri: new URL("/api/oauth/done", this.webOrigin).toString(),
        sessionId: oauthSessionId,
        ...(oauthApp ? { clientInformation: oauthApp } : {}),
      });
      if (started.status === "authorization_required") {
        const current = await this.owned(actor, server.id);
        if (current.pendingOauthSessionId !== oauthSessionId) {
          await this.releaseAttempt(actor, server.id, oauthSessionId);
          return await replaced();
        }
        return {
          connection: connectionDto(current),
          authorizationUrl: started.authorizationUrl,
          sessionId: started.sessionId,
        };
      }
      // Every other result ends this attempt and releases its reservation.
      if (started.status === "already_connected") {
        if (!(await this.releaseAttempt(actor, server.id, oauthSessionId))) return await replaced();
        await this.capture(actor, server.id);
      } else if (
        started.status === "replaced" ||
        !(await this.markAttemptFailed(actor, server.id, oauthSessionId, "discovery-failed"))
      ) {
        await this.releaseAttempt(actor, server.id, oauthSessionId);
        return await replaced();
      }
      return {
        connection: connectionDto(await this.owned(actor, server.id)),
        authorizationUrl: null,
        sessionId: null,
      };
    } catch (error) {
      if (isMcpOAuthAttemptReplaced(error)) {
        if (oauthSessionId) await this.releaseAttempt(actor, server.id, oauthSessionId);
        return await replaced();
      }
      const failedState =
        error instanceof McpClientRegistrationRequiredError
          ? "needs-client-registration"
          : "discovery-failed";
      if (oauthSessionId) {
        if (!(await this.markAttemptFailed(actor, server.id, oauthSessionId, failedState)))
          return await replaced();
      } else {
        await this.prisma.mcpServer.updateMany({
          where: { id: server.id, enabled: true, revision: server.revision },
          data: { connectionState: failedState },
        });
      }
      // Provider errors may contain authorization codes or tokens. Return only a state.
      return {
        connection: connectionDto(await this.owned(actor, server.id)),
        authorizationUrl: null,
        sessionId: null,
      };
    }
  }

  /** Mark this attempt failed only while it still holds the pending id. */
  private async markAttemptFailed(
    actor: Owner,
    serverId: string,
    sessionId: string,
    state: "discovery-failed" | "needs-client-registration",
  ) {
    if (!sessionId) return false;
    const marked = await this.prisma.mcpServer.updateMany({
      where: {
        id: serverId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        enabled: true,
        pendingOauthSessionId: sessionId,
      },
      data: { connectionState: state, pendingOauthSessionId: null },
    });
    return marked.count > 0;
  }

  async capture(actor: Owner, id: string, oauthSessionId?: string): Promise<void> {
    const server = await this.owned(actor, id);
    if (!server.enabled) return;
    try {
      const manifest = await this.tools(actor, id);
      const previous = IntegrationManifestSchema.safeParse(server.manifest);
      // Optional profile scopes or a profile endpoint outage must not erase a known identity.
      if (
        previous.success &&
        (server.connectionState === "connected" || server.connectionState === "awaiting-consent")
      ) {
        manifest.account ??= previous.data.account;
        manifest.workspace ??= previous.data.workspace;
      }
      const tools = (value: IntegrationManifest) =>
        JSON.stringify([...value.tools].sort((a, b) => a.id.localeCompare(b.id)));
      const changed =
        !previous.success ||
        tools(previous.data) !== tools(manifest) ||
        previous.data.account !== manifest.account ||
        previous.data.workspace !== manifest.workspace;
      // Same connection, signing in again: unchanged tool definitions keep the
      // owner's allowlist. Tools the vendor added are not allowed until review.
      const sameSignIn =
        server.connectionState === "awaiting-consent" &&
        previous.success &&
        previous.data.account === manifest.account &&
        previous.data.workspace === manifest.workspace &&
        previous.data.tools.every((tool) => {
          const next = manifest.tools.find((item) => item.id === tool.id);
          return (
            !next ||
            (next.inputSchemaDigest === tool.inputSchemaDigest &&
              next.description === tool.description &&
              next.annotations?.readOnlyHint === tool.annotations?.readOnlyHint &&
              next.annotations?.destructiveHint === tool.annotations?.destructiveHint)
          );
        });
      const keptAllowed = (Array.isArray(server.spaceAllowedTools) ? server.spaceAllowedTools : [])
        .filter((id): id is string => typeof id === "string")
        .filter((id) => manifest.tools.some((tool) => tool.id === id));
      const parsedPolicies = SpaceToolPoliciesSchema.safeParse(server.spaceToolPolicies);
      const keptPolicies = Object.fromEntries(
        Object.entries(parsedPolicies.success ? parsedPolicies.data : {}).filter(([id]) =>
          keptAllowed.includes(id),
        ),
      );
      const addedTools =
        previous.success &&
        manifest.tools.some((tool) => previous.data.tools.every((item) => item.id !== tool.id));
      const grants = sameSignIn
        ? {
            spaceAllowedTools: keptAllowed,
            spaceToolPolicies: keptPolicies,
            needsReview: addedTools || Boolean(server.needsReview),
          }
        : {
            spaceAllowedTools: previous.success ? [] : manifest.tools.map((tool) => tool.id),
            spaceToolPolicies: {},
            needsReview: previous.success,
          };
      await this.prisma.$transaction(async (tx) => {
        await lockMcpServerRevision(tx, id, actor);
        const where = {
          enabled: true,
          revision: server.revision,
          ...(oauthSessionId ? { pendingOauthSessionId: oauthSessionId } : {}),
        };
        const data = {
          manifest,
          connectionState: "connected",
          consentStartedAt: null,
          lastCheckedAt: new Date(),
          lastSuccessAt: new Date(),
          lastError: null,
          ...(oauthSessionId ? { pendingOauthSessionId: null } : {}),
        };
        const captured = changed
          ? await bumpMcpServerRevision(
              tx,
              id,
              actor,
              {
                ...data,
                ...grants,
              },
              where,
            )
          : (
              await tx.mcpServer.updateMany({
                where: { ...where, id, spaceId: actor.spaceId, userId: actor.userId },
                data,
              })
            ).count > 0;
        if (!captured) return;
        if (oauthSessionId) this.oauth.discardPriorConnected(oauthSessionId);
        if (!changed) return;
        // A refreshed manifest never silently inherits grants to an older tool definition.
        await tx.botMcpServer.updateMany({
          where: {
            serverId: id,
            spaceId: actor.spaceId,
            userId: actor.userId,
            ...limitedToSomeTools,
          },
          data: { allowedTools: [], allowAllTools: false, needsReview: true },
        });
        await this.invalidateApprovals(tx, actor, server);
      });
      await McpConnector.invalidateConnection(id, actor);
    } catch (error) {
      await this.recordFailure(actor, server, error, oauthSessionId);
      if (!server.catalogId)
        throw new ORPCError("PRECONDITION_FAILED", {
          message:
            error instanceof McpProgramNotAllowedError ||
            error instanceof McpComputerNotConnectedError
              ? error.message
              : "Could not connect this server. Check its configuration and try again.",
        });
    }
  }

  private async recordFailure(
    actor: Owner,
    server: McpServer,
    error: unknown,
    oauthSessionId?: string,
  ) {
    const message = integrationFailure(error);
    const kept = oauthSessionId
      ? await this.oauth.restorePriorConnected(server.id, oauthSessionId, actor)
      : false;
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${server.id}))`;
      const where = {
        id: server.id,
        spaceId: actor.spaceId,
        userId: actor.userId,
        enabled: true,
        ...(oauthSessionId
          ? { pendingOauthSessionId: oauthSessionId }
          : { revision: server.revision }),
      };
      const current = await tx.mcpServer.findFirst({ where });
      if (!current) return;
      if (oauthSessionId && current.pendingOauthSessionId !== oauthSessionId) return;
      if (!oauthSessionId && current.revision !== server.revision) return;
      // A rejected older token must not invalidate a successful concurrent refresh.
      // An attempt with its own oauthSessionId always settles below instead: it already
      // matched on that id, so it cannot be the stale read this guard protects against.
      if (
        !oauthSessionId &&
        error instanceof McpReauthorizationRequiredError &&
        current.secretId !== server.secretId &&
        current.connectionState === "connected"
      )
        return;
      const wasConnected =
        server.connectionState === "connected" || current.connectionState === "connected";
      const keep = kept && wasConnected;
      const needsSignIn = message.startsWith("Needs sign-in");
      const droppedReauth = Boolean(oauthSessionId) && wasConnected && !keep && !needsSignIn;
      await tx.mcpServer.updateMany({
        where,
        data: {
          // A connected server, catalog or custom, stays connected through a failed
          // read. A failed re-authorization keeps it too when the previous tokens
          // were written back. A server that is not connected is marked failed.
          ...(keep
            ? { connectionState: "connected" }
            : needsSignIn || droppedReauth
              ? { connectionState: "needs-sign-in" }
              : current.connectionState === "connected"
                ? {}
                : { connectionState: "discovery-failed" }),
          lastCheckedAt: new Date(),
          lastError: droppedReauth ? mcpSignInDiagnostic() : message,
          ...(oauthSessionId ? { pendingOauthSessionId: null } : {}),
          recentErrors: [
            ...(Array.isArray(current.recentErrors) ? current.recentErrors : []),
            {
              at: new Date().toISOString(),
              message: droppedReauth ? mcpSignInDiagnostic() : message,
            },
          ].slice(-10),
        },
      });
    });
  }

  async expireConsent(actor?: Owner) {
    const cutoff = new Date(Date.now() - CONSENT_TTL_MS);
    const rows = await this.prisma.mcpServer.findMany({
      where: {
        ...(actor ? { userId: actor.userId, spaceId: actor.spaceId } : {}),
        connectionState: "awaiting-consent",
        consentStartedAt: { lte: cutoff },
      },
    });
    for (const row of rows) {
      if (
        row.connectionState !== "awaiting-consent" ||
        (row.consentStartedAt?.getTime() ?? row.updatedAt?.getTime() ?? Date.now()) >
          Date.now() - CONSENT_TTL_MS
      )
        continue;
      await this.revoke({ userId: row.userId, spaceId: row.spaceId }, row.id, "not-connected", {
        revision: row.revision,
        cutoff,
      });
    }
  }

  /** A bounded, non-overlapping sweep. Only integrations granted to a bot make network calls. */
  async checkGranted() {
    await this.expireConsent();
    const rows = await this.prisma.mcpServer.findMany({
      where: {
        enabled: true,
        catalogId: { not: null },
        connectionState: "connected",
        needsReview: false,
        spaceAllowedTools: { not: [] },
        OR: [
          { lastCheckedAt: null },
          { lastCheckedAt: { lte: new Date(Date.now() - INTEGRATION_HEALTH_INTERVAL_MS) } },
        ],
      },
      take: 50,
      orderBy: { lastCheckedAt: { sort: "asc", nulls: "first" } },
    });
    for (const row of rows)
      await this.capture({ userId: row.userId, spaceId: row.spaceId }, row.id);
  }

  startHealthChecks() {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      void this.checkGranted()
        .catch(() => undefined)
        .finally(() => {
          running = false;
        });
    }, 60_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  async grants(actor: Owner, id: string) {
    await this.owned(actor, id);
    const rows = await this.prisma.botMcpServer.findMany({
      where: { serverId: id, spaceId: actor.spaceId, userId: actor.userId },
    });
    return rows.map((row) => ({
      botId: row.botId,
      access: (row.access === "none" ? "none" : row.access === "inherit" ? "inherit" : "custom") as
        | "none"
        | "inherit"
        | "custom",
      needsReview: row.needsReview || row.allowAllTools,
      toolIds: row.needsReview || row.allowAllTools ? [] : (row.allowedTools as string[]),
    }));
  }

  async assign(
    actor: Owner,
    input: {
      connectionId: string;
      revision?: number;
      botIds?: string[];
      overrides?: Array<{
        botId: string;
        access: "inherit" | "custom" | "none";
        toolIds: string[];
      }>;
      toolIds: string[];
      spaceToolPolicies?: SpaceToolPolicies;
      resourceConstraints?: IntegrationResourceConstraints;
    },
    kind: "catalog" | "mcp" = "catalog",
  ) {
    await this.prisma.$transaction(async (tx) => {
      await lockMcpServerRevision(tx, input.connectionId, actor);
      const server = await tx.mcpServer.findFirst({
        where: {
          id: input.connectionId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          enabled: true,
        },
      });
      if (
        !server ||
        (kind === "catalog"
          ? !server.catalogId || !integrationById(server.catalogId)?.available
          : Boolean(server.catalogId))
      )
        throw new IsolationError();
      if (input.revision !== undefined && server.revision !== input.revision)
        throw new ORPCError("CONFLICT", {
          message: "Tools changed. Review them again before allowing access.",
        });
      const manifest = IntegrationManifestSchema.safeParse(server.manifest);
      if (server.connectionState !== "connected" || !manifest.success)
        throw new ORPCError("BAD_REQUEST", {
          message: "Connect this integration before choosing tools.",
        });
      const descriptor = server.catalogId ? integrationById(server.catalogId) : undefined;
      const constraints =
        input.resourceConstraints === undefined
          ? undefined
          : IntegrationResourceConstraintsSchema.parse(input.resourceConstraints);
      if (
        constraints &&
        ((constraints.notion && server.catalogId !== "notion") ||
          ((constraints.jiraProjects || constraints.confluenceSpaces) &&
            server.catalogId !== "atlassian"))
      )
        throw new ORPCError("BAD_REQUEST", {
          message: "Choose destinations for this integration.",
        });
      const names = new Set(
        manifest.data.tools
          .filter((tool) => descriptor?.toolPolicies[tool.id]?.approval !== "disabled")
          .map((tool) => tool.id),
      );
      if (input.toolIds.some((id) => !names.has(id)))
        throw new ORPCError("BAD_REQUEST", {
          message: "Review the available tools and try again.",
        });
      let spaceToolPolicies: SpaceToolPolicies | undefined;
      if (input.spaceToolPolicies !== undefined) {
        const member = await tx.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
        });
        if (member?.role !== "owner")
          throw new ORPCError("FORBIDDEN", {
            message: "Only the space owner can change read approvals.",
          });
        const parsed = SpaceToolPoliciesSchema.safeParse(input.spaceToolPolicies);
        if (!parsed.success)
          throw new ORPCError("BAD_REQUEST", {
            message: "Review the tool policies and try again.",
          });
        spaceToolPolicies = parsed.data;
        const tools = new Map(manifest.data.tools.map((tool) => [tool.id, tool]));
        for (const [id, approval] of Object.entries(spaceToolPolicies)) {
          const tool = tools.get(id);
          if (!tool || !names.has(id))
            throw new ORPCError("BAD_REQUEST", {
              message: "Review the available tools and try again.",
            });
          if (approval === "allow" && integrationToolKind(tool.id, tool.description) !== "read")
            throw new ORPCError("BAD_REQUEST", {
              message: "Writes always ask. Only read tools can be allowed without asking.",
            });
        }
      }
      const overrides =
        input.overrides ??
        (input.botIds ?? []).map((botId) => ({
          botId,
          access: "custom" as const,
          toolIds: input.toolIds,
        }));
      const botIds = [...new Set(overrides.map((override) => override.botId))];
      if (
        botIds.length !== overrides.length ||
        overrides.some(
          (override) =>
            override.toolIds.some((id) => !input.toolIds.includes(id)) ||
            (override.access !== "custom" && override.toolIds.length > 0),
        )
      )
        throw new ORPCError("BAD_REQUEST", {
          message: "Review the available tools and try again.",
        });
      const candidates = await tx.bot.findMany({
        where: {
          id: { in: botIds },
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
          ...(server.transport === "host-cli" ? { computer: { connectionId: null } } : {}),
        },
        select: { id: true, computer: { select: { kind: true, connectionId: true } } },
      });
      const bots =
        server.transport === "host-cli"
          ? candidates.filter((bot) => computerRunsOnHost(bot.computer))
          : candidates;
      if (bots.length !== botIds.length) throw new IsolationError();
      const toolIds = [...new Set(input.toolIds)];
      const currentTools = Array.isArray(server.spaceAllowedTools) ? server.spaceAllowedTools : [];
      if (
        server.needsReview ||
        toolIds.length !== currentTools.length ||
        toolIds.some((id) => !currentTools.includes(id))
      ) {
        const member = await tx.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
        });
        if (member?.role !== "owner")
          throw new ORPCError("FORBIDDEN", {
            message: "Only the space owner can allow tools for the space.",
          });
      }
      for (const override of overrides) {
        if (override.access === "inherit") {
          await tx.botMcpServer.deleteMany({
            where: {
              botId: override.botId,
              serverId: server.id,
              spaceId: actor.spaceId,
              userId: actor.userId,
            },
          });
        } else if (override.access === "none") {
          await switchServerOff(tx, {
            botId: override.botId,
            serverId: server.id,
            spaceId: actor.spaceId,
            userId: actor.userId,
          });
        } else {
          await tx.botMcpServer.upsert({
            where: { botId_serverId: { botId: override.botId, serverId: server.id } },
            create: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              serverId: server.id,
              botId: override.botId,
              access: override.access,
              allowAllTools: false,
              needsReview: false,
              allowedTools: override.toolIds,
            },
            update: {
              access: override.access,
              allowAllTools: false,
              needsReview: false,
              allowedTools: override.toolIds,
            },
          });
        }
      }
      await bumpMcpServerRevision(tx, server.id, actor, {
        spaceAllowedTools: toolIds,
        needsReview: false,
        ...(constraints === undefined ? {} : { resourceConstraints: constraints }),
        ...(spaceToolPolicies === undefined ? {} : { spaceToolPolicies }),
      });
      await this.invalidateApprovals(tx, actor, server);
    });
    return this.grants(actor, input.connectionId);
  }

  async toolReview(actor: Owner, input: { connectionId: string; botId?: string }) {
    const server = await this.owned(actor, input.connectionId);
    if (input.botId) await this.reviewBot(this.prisma, actor, input.botId, server);
    const member = await this.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
    });
    const manifest = IntegrationManifestSchema.parse(server.manifest);
    return {
      revision: server.revision,
      manifest: {
        ...manifest,
        tools: manifest.tools.filter(
          (tool) =>
            !server.catalogId ||
            integrationById(server.catalogId)?.toolPolicies[tool.id]?.approval !== "disabled",
        ),
      },
      spaceAllowedTools: Array.isArray(server.spaceAllowedTools)
        ? server.spaceAllowedTools.filter((id): id is string => typeof id === "string")
        : [],
      canApproveSpace: member?.role === "owner",
      spaceNeedsReview: server.needsReview,
    };
  }

  private async reviewBot(
    tx: Prisma.TransactionClient | PrismaClient,
    actor: Owner,
    botId: string,
    server: McpServer,
  ) {
    const bots = await tx.bot.findMany({
      where: {
        id: { in: [botId] },
        spaceId: actor.spaceId,
        userId: actor.userId,
        archivedAt: null,
      },
      select: { id: true, computer: { select: { kind: true, connectionId: true } } },
    });
    if (
      bots.length !== 1 ||
      (server.transport === "host-cli" && !computerRunsOnHost(bots[0]!.computer))
    )
      throw new IsolationError();
  }

  async reviewTools(
    actor: Owner,
    input: {
      connectionId: string;
      revision: number;
      botId?: string;
      toolIds: string[];
      approveSpace: boolean;
    },
  ) {
    await this.prisma.$transaction(async (tx) => {
      await lockMcpServerRevision(tx, input.connectionId, actor);
      const server = await tx.mcpServer.findFirst({
        where: {
          id: input.connectionId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          enabled: true,
        },
      });
      if (!server) throw new IsolationError();
      if (server.revision !== input.revision)
        throw new ORPCError("CONFLICT", {
          message: "Tools changed. Review them again before allowing access.",
        });
      if (input.botId) await this.reviewBot(tx, actor, input.botId, server);
      const manifest = IntegrationManifestSchema.safeParse(server.manifest);
      if (server.connectionState !== "connected" || !manifest.success)
        throw new ORPCError("BAD_REQUEST", {
          message: "Connect this integration before choosing tools.",
        });
      const descriptor = server.catalogId ? integrationById(server.catalogId) : undefined;
      const offered = new Set(
        manifest.data.tools
          .filter((tool) => descriptor?.toolPolicies[tool.id]?.approval !== "disabled")
          .map((tool) => tool.id),
      );
      const selected = [...new Set(input.toolIds)];
      if (selected.some((id) => !offered.has(id)))
        throw new ORPCError("BAD_REQUEST", {
          message: "Review the available tools and try again.",
        });
      const space = Array.isArray(server.spaceAllowedTools)
        ? server.spaceAllowedTools.filter((id): id is string => typeof id === "string")
        : [];
      if (!input.botId || input.approveSpace) {
        const member = await tx.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
        });
        if (member?.role !== "owner")
          throw new ORPCError("FORBIDDEN", {
            message: "Only the space owner can allow tools for the space.",
          });
      } else if (server.needsReview || selected.some((id) => !space.includes(id))) {
        throw new ORPCError("FORBIDDEN", {
          message: "Ask the space owner to review these tools in Settings.",
        });
      }
      if (input.botId) {
        await tx.botMcpServer.upsert({
          where: { botId_serverId: { botId: input.botId, serverId: server.id } },
          create: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            serverId: server.id,
            botId: input.botId,
            access: "custom",
            allowAllTools: false,
            allowedTools: selected,
            needsReview: false,
          },
          update: {
            access: "custom",
            allowAllTools: false,
            allowedTools: selected,
            needsReview: false,
          },
        });
      }
      await bumpMcpServerRevision(tx, server.id, actor, {
        ...(!input.botId || input.approveSpace
          ? {
              spaceAllowedTools:
                input.botId && !server.needsReview
                  ? [...new Set([...space.filter((id) => offered.has(id)), ...selected])]
                  : selected,
              needsReview: false,
            }
          : {}),
      });
      await this.invalidateApprovals(tx, actor, server);
    });
    return { ok: true as const };
  }

  async revoke(
    actor: Owner,
    id: string,
    state: "not-connected" | "cancelled" = "not-connected",
    expired?: { revision: number; cutoff: Date },
    options?: { preserveGrants?: boolean },
  ) {
    actor = { spaceId: actor.spaceId, userId: actor.userId };
    const server = await this.owned(actor, id);
    if (!server.catalogId) throw new IsolationError();
    const revoked = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${id}))`;
      const current = await tx.mcpServer.findFirst({ where: { id, ...actor } });
      if (!current) throw new IsolationError();
      if (
        expired &&
        (current.revision !== expired.revision ||
          current.connectionState !== "awaiting-consent" ||
          (current.consentStartedAt ?? current.updatedAt) > expired.cutoff)
      )
        return false;
      await tx.mcpServer.update({
        where: { id },
        data: {
          enabled: false,
          connectionState: state,
          consentStartedAt: null,
          lastError: expired ? "Sign-in timed out." : null,
          secretId: null,
          resourceConstraints: {},
          revision: { increment: 1 },
          ...(options?.preserveGrants
            ? {}
            : {
                manifest: Prisma.DbNull,
                spaceAllowedTools: [],
                spaceToolPolicies: {},
              }),
        },
      });
      if (current.secretId)
        await tx.secret.deleteMany({
          where: { id: current.secretId, ...actor },
        });
      await tx.botMcpServer.updateMany({
        where: {
          serverId: id,
          spaceId: actor.spaceId,
          userId: actor.userId,
          ...limitedToSomeTools,
        },
        data: { allowedTools: [], needsReview: true },
      });
      await tx.mcpOAuthSession.deleteMany({
        where: { serverId: id, spaceId: actor.spaceId, userId: actor.userId },
      });
      await this.invalidateApprovals(tx, actor, server);
      return true;
    });
    if (!revoked) return { ok: true as const };
    this.oauth.forgetPending({ serverId: id, ...actor });
    await McpConnector.invalidateConnection(id, actor);
    return { ok: true as const };
  }

  async resourceTools(actor: Owner, id: string, kind: IntegrationResourceKind) {
    return this.withResourceConnector(actor, id, (connector, server) =>
      connector.resourceTools(server, kind, this.resourceContext(actor)),
    );
  }

  async searchResources(
    actor: Owner,
    input: {
      connectionId: string;
      kind: IntegrationResourceKind;
      toolId: string;
      args: Record<string, string>;
    },
  ) {
    return this.withResourceConnector(actor, input.connectionId, (connector, server) =>
      connector.searchResources(
        server,
        input.kind,
        input.toolId,
        input.args,
        this.resourceContext(actor),
      ),
    );
  }

  private resourceContext(actor: Owner) {
    return {
      ...actor,
      operationId: "integrations.resources",
      traceId: "integrations.resources",
      signal: AbortSignal.timeout(30_000),
    };
  }

  private async withResourceConnector<T>(
    actor: Owner,
    id: string,
    read: (connector: McpConnector, server: McpServer) => Promise<T>,
  ): Promise<T> {
    const server = await this.owned(actor, id);
    if (!server.enabled || server.connectionState !== "connected")
      throw new ORPCError("BAD_REQUEST", { message: "Connect this integration first." });
    const connector = new McpConnector(
      this.prisma,
      this.secrets,
      { network: this.network, ...this.stdio },
      this.oauth,
    );
    try {
      return await read(connector, server);
    } catch {
      throw new ORPCError("BAD_REQUEST", {
        message: "Could not load destinations; check the search fields and try again.",
      });
    } finally {
      await connector.close();
    }
  }

  private async invalidateApprovals(tx: Prisma.TransactionClient, actor: Owner, server: McpServer) {
    await tx.externalEffect.updateMany({
      where: {
        spaceId: actor.spaceId,
        run: { userId: actor.userId },
        status: { in: ["intended", "approved"] },
        OR: [
          { kind: { startsWith: `mcp__${server.slug}__` } },
          { request: { path: ["3", "resourceId"], equals: server.id } },
          { request: { path: ["2", "route", "resourceId"], equals: server.id } },
        ],
      },
      data: { status: "denied" },
    });
  }
}
