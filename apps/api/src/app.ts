import { createPrivateKey, randomUUID, sign, X509Certificate } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import type {
  AgentRuntime,
  JobPublisher,
  ManagedConnectorProvider,
  MessagingSurface,
  RealtimeFanout,
  SandboxProvider,
  TransactionalEmailProvider,
} from "@ardurbot/adapter-kit";
import type {
  ComposioProvider,
  ConnectorRegistry,
  DestinationEmulator,
  RemoteConnectorDependencies,
} from "@ardurbot/adapters";
import {
  applyMessagingOutboundStatus,
  ChatSdkMessagingSurface,
  ComposioConnector,
  createBackgroundJobHandlers,
  createCloudAgentConnection,
  createConnectorStack,
  createEvidenceSealRecovery,
  createJobReconciler,
  createMemoryLifecycle,
  createMessagingContextLoader,
  createMessagingTeamChatSender,
  createRunEvidenceRecorder,
  createRunExecutor,
  createRunSandbox,
  createRunSecretWriter,
  createWebProvider,
  destroyBot,
  deviceThreadProjection,
  drainForShutdown,
  EmailEmulator,
  EncryptedSecretStore,
  ExpoPushProvider,
  expireComputerControl,
  FleetCatalog,
  GraphileJobPublisher,
  InMemoryJobQueue,
  InMemoryRealtimeFanout,
  InstalledConnectorProvider,
  IntegrationProviderSettings,
  isComposioEnabled,
  isMessagingSurfaceEnabled,
  isPipedreamEnabled,
  LocalAgentHomeStore,
  LocalArtifactStore,
  McpConnector,
  McpOAuthBroker,
  messagingPlatformsFromEnv,
  PiAgentRuntime,
  PiOAuthLogins,
  PipedreamConnector,
  PostgresRealtimeFanout,
  pipedreamConfigFromEnv,
  piSessionsRoot,
  placeRunComputer,
  pushTokenPath,
  RestartDrain,
  reconcileBoardOutcomes,
  reconcileCloudAgents,
  reconcileComputerUpdates,
  reconcileMemoryDelivery,
  recordStandaloneUsage,
  removePiUserSessions,
  ScriptedAgentRuntime,
  SmtpEmailProvider,
  SpaceMemoryProviderResolver,
  toTeamChatInbound,
} from "@ardurbot/adapters";
import { blockedAuthPaths, createAuth } from "@ardurbot/auth";
import { homeSignedText, LOCAL_SETTINGS_TOKEN_HEADER } from "@ardurbot/contracts";
import { reachableByOthers, signupPolicyFromEnv } from "@ardurbot/core";
import type { Pool, PrismaClient } from "@ardurbot/db";
import {
  adoptComputersWithoutProvider,
  createDb,
  createFilingLockPool,
  createPool,
  createThreadEvents,
  findMembership,
  parsePositiveInteger,
  provisionMessagingIdentity,
  requireMembership,
} from "@ardurbot/db";
import { guardrailConfigFromEnv } from "@ardurbot/host-runtime/host-guardrails";
import type { Logger } from "@ardurbot/logging";
import {
  createServiceLogger,
  enrichLogContext,
  getLogger,
  installLogger,
  SERVICE_NAMES,
} from "@ardurbot/logging";
import { requestLogging } from "@ardurbot/logging/hono";
import { ORPCError, onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { mountExportRoutes } from "./account-export.js";
import { loadAppEnv } from "./app-env.js";
import { warnAutoReviewConfiguration } from "./auto-review-status.js";
import { backfillRuntimePins } from "./backfill-runtime-pins.js";
import { boardCloseRetry, boardOwnerRun } from "./board.js";
import { deviceReadResponse } from "./device-read-response.js";
import { sayDiskFull } from "./disk-full.js";
import type { AppEnv } from "./env.js";
import { mountEvidenceRoutes } from "./evidence.js";
import { reconcileFleetSecretCleanup } from "./fleet.js";
import { goalBoardDeliveryRetry } from "./goal-board.js";
import { HostBridge } from "./host-bridge.js";
import { mountHostMcpRoutes } from "./host-mcp-routes.js";
import { runsToolPrograms, sourceHostIntegrations } from "./host-status.js";
import { ensureInstanceIdentity } from "./instance-identity.js";
import { IntegrationConnections } from "./integration-connections.js";
import { integrationOAuthReturn } from "./integration-oauth-return.js";
import { createLearningService } from "./learning.js";
import { LocalImportRequests } from "./local-import-requests.js";
import { mountLocalSettings, validLocalSettingsToken } from "./local-settings.js";
import { LocalToolPrograms } from "./local-tool-programs.js";
import { createLegacyChatDispatch, mountMessagingDispatch } from "./messaging-dispatch.js";
import {
  createMessagingInboundHandler,
  teamChatSenderCanWakeMessageRoutines,
  tryAnswerInvitation,
  tryRedeemLinkCode,
  wakeMessageRoutines,
} from "./messaging-inbound.js";
import { mountMessagingWebhookRoutes } from "./messaging-webhook.js";
import type { OwnerPasswordReset } from "./owner-password-reset.js";
import { ownerPasswordReset } from "./owner-password-reset.js";
import { mountRemoteDevices } from "./remote-devices.js";
import { mountApiRequestBodyLimits } from "./request-body-limit.js";
import { createRestartDrainRoutes } from "./restart-drain.js";
import { createRouter } from "./router.js";
import { mountScreenTarget } from "./screen-proxy.js";
import { createServerDeviceListener, mountDesktopListenerState } from "./server-device-listener.js";
import { mountSystemRoutines } from "./system/routines.js";
import { isDeferredReservationLost, TeamChatBridge } from "./team-chat-bridge.js";
import { ModelTeamChatEngagementJudge, TEAM_CHAT_JUDGE_USAGE_PURPOSE } from "./team-chat-judge.js";
import {
  PendingTeamChatInbound,
  prefersTeamChatSurface,
  settleWithTimeout,
  TEAM_CHAT_STARTUP_SHUTDOWN_MS,
} from "./team-chat-startup.js";
import { createTerminalRoutes } from "./terminal-routes.js";
import { installTerminalWebSocket } from "./terminal-websocket.js";
import { mountVoiceHttpRoutes } from "./voice.js";
import { mountWebhookHttpRoutes } from "./webhook.js";

export interface AppHandles {
  startDeviceListener: () => Promise<void>;
  installTerminal: (server: Parameters<typeof installTerminalWebSocket>[0]) => void;
  app: Hono;
  prisma: PrismaClient;
  jobs: JobPublisher;
  sandbox: SandboxProvider;
  /** The stand-in destination of scripted tests. */
  connector: DestinationEmulator | undefined;
  composio?: ComposioProvider;
  connectors: ConnectorRegistry;
  messaging?: MessagingSurface;
  email?: TransactionalEmailProvider;
  executor: ReturnType<typeof createRunExecutor>;
  runtime: AgentRuntime;
  passwordReset: OwnerPasswordReset;
  stop: () => Promise<void>;
}

export async function createApp(
  overrides: Partial<AppEnv> & {
    prisma?: PrismaClient;
    realtime?: RealtimeFanout;
    sandbox?: SandboxProvider;
    composio?: ComposioProvider;
    pipedream?: ManagedConnectorProvider;
    messaging?: MessagingSurface;
    email?: TransactionalEmailProvider;
    remoteConnectors?: RemoteConnectorDependencies;
    logger?: Logger;
    runtime?: AgentRuntime;
  } = {},
): Promise<AppHandles> {
  const {
    prisma: prismaOverride,
    realtime: realtimeOverride,
    sandbox: sandboxOverride,
    composio: composioOverride,
    pipedream: pipedreamOverride,
    messaging: messagingOverride,
    email: emailOverride,
    remoteConnectors,
    logger: loggerOverride,
    runtime: runtimeOverride,
    ...envOverrides
  } = overrides;
  const env = { ...loadAppEnv(), ...envOverrides };
  const logger = loggerOverride ?? createServiceLogger({ service: SERVICE_NAMES.api });
  installLogger(logger);
  warnAutoReviewConfiguration(logger);
  const created = prismaOverride
    ? { prisma: prismaOverride, pool: undefined, lockPool: undefined }
    : {
        ...createDb(env.databaseUrl, {
          poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 4),
          applicationName: "ardurbot-api",
        }),
        lockPool: createFilingLockPool(env.databaseUrl, { applicationName: "ardurbot-api" }),
      };
  const { prisma } = created;
  const realtime =
    realtimeOverride ??
    (created.pool
      ? new PostgresRealtimeFanout({
          connectionString: env.realtimeDatabaseUrl,
          publisher: created.pool,
        })
      : new InMemoryRealtimeFanout());
  const secrets = new EncryptedSecretStore(env.encryptionKey);
  const instance = await ensureInstanceIdentity(prisma, secrets);
  const deviceListener = createServerDeviceListener(env, instance, secrets);
  await backfillRuntimePins({ prisma, secrets, logger });

  const environmentSignupPolicy = signupPolicyFromEnv(env);
  const deploymentSettings = await prisma.deploymentSettings.upsert({
    where: { id: "default" },
    create: {
      id: "default",
      signupsEnabled: environmentSignupPolicy.enabled,
      signupAllowlist: environmentSignupPolicy.allowlist.join(","),
      signupPolicyInitialized: true,
    },
    update: {},
  });
  if (!deploymentSettings.signupPolicyInitialized) {
    // Older versions created this row with schema defaults even though auth
    // still enforced the environment policy. Copy that effective policy once
    // so upgrades preserve behavior before Settings becomes authoritative.
    await prisma.deploymentSettings.updateMany({
      where: { id: "default", signupPolicyInitialized: false },
      data: {
        signupsEnabled: environmentSignupPolicy.enabled,
        signupAllowlist: environmentSignupPolicy.allowlist.join(","),
        signupPolicyInitialized: true,
      },
    });
  }

  const jobKind = env.wakeupDriver;
  const inMemoryJobs = jobKind === "memory" ? new InMemoryJobQueue() : undefined;
  // prismaOverride skips createDb, so there is no shared pool. The previous
  // GraphileJobPublisher(databaseUrl) path opened its own connections; keep a
  // bounded pool for that override path instead of passing undefined.
  let ownedJobPool: Pool | undefined;
  if (!inMemoryJobs && !created.pool) {
    ownedJobPool = createPool(env.databaseUrl, {
      poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 4),
      applicationName: "ardurbot-api-jobs",
    });
  }
  const jobPool = created.pool ?? ownedJobPool;
  const jobs = inMemoryJobs
    ? inMemoryJobs
    : new GraphileJobPublisher(
        jobPool ??
          (() => {
            throw new Error("Graphile job publisher requires a PostgreSQL pool");
          })(),
      );
  const localPrograms = new LocalToolPrograms({
    prisma,
    secrets,
    root: path.join(path.resolve(env.dataDir), "tool-programs"),
    guard: guardrailConfigFromEnv(),
    available: (userId) => runsToolPrograms(prisma, userId, env.sandboxProvider),
  });
  const hostBridge = new HostBridge(prisma, env.encryptionKey, localPrograms);
  const events = createThreadEvents(prisma, realtime, {
    runSecretWriter: createRunSecretWriter(secrets),
    jobs,
  });
  const sandbox: SandboxProvider =
    sandboxOverride ??
    createRunSandbox(env.sandboxProvider, {
      hostClient: {
        request: (operation, context) => hostBridge.fleetRequest(operation, context),
        result: (operation, context) => hostBridge.fleetResult(operation, context),
        health: async () => hostBridge.hub.health,
      },
      supervisorUrl: env.sandboxSupervisorUrl,
      supervisorToken: env.sandboxSupervisorToken,
      e2bApiKey: env.e2bApiKey,
      daytonaApiKey: env.daytonaApiKey,
      daytonaApiUrl: env.daytonaApiUrl,
      daytonaTarget: env.daytonaTarget,
      boxApiKey: env.boxApiKey,
      boxApiUrl: env.boxApiUrl,
      dataDir: env.dataDir,
      prisma,
      secrets,
    });
  // After createRunSandbox, which refuses an unknown name: a typo must not be saved in the rows.
  const adopted = await adoptComputersWithoutProvider(prisma, env.sandboxProvider);
  if (adopted) logger.info("computers adopted by the configured provider", { count: adopted });
  const mcpOAuth = new McpOAuthBroker(prisma, secrets, remoteConnectors);
  const integrationConnections = new IntegrationConnections(
    prisma,
    mcpOAuth,
    secrets,
    env.webOrigin,
    remoteConnectors,
    {
      stdioEnabled: env.mcpStdioEnabled,
      allowedCommands: env.mcpStdioAllowedCommands,
      hostMcp: hostBridge,
    },
    async (actor) =>
      (await sourceHostIntegrations(prisma, actor.userId, env.sandboxProvider)) ??
      (await hostBridge.status(actor.userId))?.health?.integrations ??
      [],
  );
  const stopIntegrationHealth = integrationConnections.startHealthChecks();
  const memoryProviders = new SpaceMemoryProviderResolver(prisma, secrets);
  const oauthLogins = new PiOAuthLogins();
  const home = new LocalAgentHomeStore(env.dataDir);
  const fleetPlacementCatalog = new FleetCatalog(
    prisma,
    secrets,
    {
      supervisorUrl: env.sandboxSupervisorUrl,
      supervisorToken: env.sandboxSupervisorToken,
    },
    sandbox,
  );
  const artifacts = new LocalArtifactStore(env.dataDir);
  const memoryLifecycleDeps = { prisma, secrets, jobs, dataDir: env.dataDir };
  const { memory, service: memoryDocuments } = createMemoryLifecycle(memoryLifecycleDeps);
  const localImportRequests = new LocalImportRequests(jobs);
  const mcp = new McpConnector(
    prisma,
    secrets,
    {
      sandbox,
      hostMcp: hostBridge,
      stdioEnabled: env.mcpStdioEnabled,
      allowedCommands: env.mcpStdioAllowedCommands,
      network: remoteConnectors,
      events,
    },
    mcpOAuth,
  );
  const pipedreamConfig = pipedreamConfigFromEnv(env);
  const pipedream =
    pipedreamOverride ??
    (isPipedreamEnabled(pipedreamConfig) ? new PipedreamConnector(pipedreamConfig) : undefined);
  // Webhook sinks stay here; outbound Dispatch receivers belong to the worker.
  const messagingPlatforms = messagingPlatformsFromEnv(env);
  const messaging =
    messagingOverride ??
    (isMessagingSurfaceEnabled(messagingPlatforms, {
      deploymentModelKey: env.deploymentModelKey,
      openSignup: env.messagingOpenSignup,
    })
      ? new ChatSdkMessagingSurface(messagingPlatforms)
      : undefined);
  const localEmailEmulator =
    !emailOverride && !env.smtpUrl && env.emailEmulator
      ? new EmailEmulator((message) => {
          getLogger().info("email emulator captured message", {
            "email.subject": message.subject,
          });
        })
      : undefined;
  if (localEmailEmulator && !isLoopbackHost(env.apiHost)) {
    throw new Error("EMAIL_EMULATOR requires API_HOST to be a loopback host");
  }
  if (localEmailEmulator && reachableByOthers(env.webOrigin, env.authUrl)) {
    throw new Error("EMAIL_EMULATOR is for local development. Set SMTP_URL for a public address.");
  }
  const email: TransactionalEmailProvider | undefined =
    emailOverride ??
    (env.smtpUrl
      ? new SmtpEmailProvider({ url: env.smtpUrl, from: env.emailFrom ?? "" })
      : localEmailEmulator);
  const installed = new InstalledConnectorProvider(prisma, secrets, remoteConnectors);
  const integrationSettings = new IntegrationProviderSettings(prisma, secrets, env.encryptionKey, {
    composio:
      composioOverride ??
      (isComposioEnabled(env.composioApiKey)
        ? new ComposioConnector(env.composioApiKey)
        : undefined),
    pipedream,
  });
  const stack = createConnectorStack(
    false,
    composioOverride,
    [
      installed,
      ...integrationSettings
        .providers()
        .filter((provider) => !composioOverride || provider.describe().id !== "composio"),
      mcp,
    ],
    { testDestination: env.agentRuntime === "scripted" },
  );
  const connector = stack.destination;
  await connector?.start();
  integrationSettings.warmDirectories();
  const runtime =
    runtimeOverride ??
    (env.agentRuntime === "scripted"
      ? new ScriptedAgentRuntime()
      : new PiAgentRuntime({
          sessionRoot: env.piSessionRecording ? piSessionsRoot(env.dataDir) : undefined,
        }));
  const notifications = new ExpoPushProvider(env.dataDir);
  const auth = createAuth(prisma, {
    secret: env.authSecret,
    baseURL: env.authUrl,
    webOrigin: env.webOrigin,
    signupsEnabled: env.signupsEnabled,
    signupAllowlist: env.signupAllowlist,
    email,
    onEmailError: (error) => getLogger().error("transactional email delivery failed", error),
    extraOrigins: [
      "ardurbot://",
      "exp://",
      "exp://*",
      "http://localhost:8081",
      "http://127.0.0.1:8081",
      "http://localhost:19006",
      "http://127.0.0.1:19006",
    ],
    beforeDeleteUser: async (userId) => {
      const bots = await prisma.bot.findMany({
        where: { userId },
        select: { id: true, userId: true, spaceId: true, name: true, archivedAt: true },
      });
      await Promise.all(
        bots.map((bot) =>
          destroyBot(
            { prisma, sandbox, home, jobs, artifacts, dataDir: env.dataDir },
            bot,
            {
              operationId: `account-delete:${userId}`,
              traceId: `account-delete:${userId}`,
              spaceId: bot.spaceId,
              userId,
              botId: bot.id,
              signal: new AbortController().signal,
            },
            { deleteMemories: true },
          ),
        ),
      );
      await removePiUserSessions(env.dataDir, userId);
      await rm(pushTokenPath(env.dataDir, userId), { force: true }).catch(() => undefined);
      // Last: ending the bots' work above still goes through the paired computer.
      await hostBridge.disconnect(userId);
    },
  });
  // One provider instance so emulator launches and polls share the same Map.
  const cloudAgent = createCloudAgentConnection({
    CLOUD_AGENT_PROVIDER: env.cloudAgentProvider,
    CURSOR_API_KEY: env.cursorApiKey,
    CLOUD_AGENT_SPACE_ID: env.cloudAgentSpaceId,
  });
  const restartDrain = new RestartDrain(prisma);
  await restartDrain.initialize();
  const shutdown = new AbortController();
  const executor = createRunExecutor({
    evidenceRecorder: createRunEvidenceRecorder({ prisma, secretStore: secrets }),
    prisma,
    lockPool: created.lockPool,
    runtime,
    sandbox,
    memory,
    memoryDocuments,
    memoryProviders,
    home,
    artifacts,
    connector: stack.connector,
    connectors: stack.connector,
    listConnectedPluginSlugs: async (userId) => {
      const provider = await integrationSettings.resolve("composio");
      if (!provider) return [];
      return provider.listConnectedExternalIds({
        userId,
        spaceId: "",
        operationId: "connections.sync",
        traceId: "connections.sync",
        signal: AbortSignal.timeout(15_000),
      });
    },
    secrets: [
      env.deploymentModelKey ?? "",
      env.composioApiKey ?? "",
      env.cursorApiKey ?? "",
      process.env.TYPESAFE_API_KEY ?? "",
    ].filter(Boolean),
    placement: (runId, signal) =>
      placeRunComputer(
        { prisma, sandbox, home, jobs, events, dataDir: env.dataDir },
        fleetPlacementCatalog,
        runId,
        signal,
      ),
    secretStore: secrets,
    secretHttp: remoteConnectors,
    mcpProgramsForBots: env.mcpStdioEnabled ? env.mcpStdioAllowedCommands : [],
    deploymentModelKey: env.deploymentModelKey,
    dataDir: env.dataDir,
    notifications,
    jobs,
    events,
    messaging: messaging ? createMessagingContextLoader(prisma) : undefined,
    web: createWebProvider(),
    cloudAgent,
    shutdownSignal: shutdown.signal,
    restartDrain,
  });

  const jobHandlers = createBackgroundJobHandlers({
    dataDir: env.dataDir,
    lockPool: created.lockPool,
    executor,
    prisma,
    sandbox,
    home,
    jobs,
    events,
    workerId: "api",
    localImport: {
      apiUrl: process.env.API_INTERNAL_URL ?? process.env.API_URL ?? "http://127.0.0.1:3100",
      encryptionKey: env.encryptionKey,
      packaged: process.env.ARDURBOT_HOST_BRIDGE === "api",
      reply: (id, response) => localImportRequests.complete(id, response),
    },
    memoryDocuments,
    runtime,
    secretStore: secrets,
    memoryProviders,
    deploymentModelKey: env.deploymentModelKey,
    messaging,
    cloudAgent,
  });
  if (inMemoryJobs) {
    await inMemoryJobs.start(jobHandlers);
  }
  const reconciler = inMemoryJobs
    ? createJobReconciler({
        prisma,
        jobs,
        reconcileCloudAgents: () => reconcileCloudAgents({ prisma, jobs, cloudAgent }),
        reconcileComputerUpdates: () => reconcileComputerUpdates({ prisma, jobs }),
        reconcileMemory: () => reconcileMemoryDelivery(memoryLifecycleDeps, memoryDocuments),
        reconcileEvidence: createEvidenceSealRecovery({ prisma, jobs }),
        // No worker runs beside the in-memory queue, so this reconciler also sweeps board closes.
        reconcileBoardOutcomes: (signal) =>
          reconcileBoardOutcomes(
            {
              prisma,
              dataDir: env.dataDir,
              lockPool: created.lockPool,
              ownerRun: boardOwnerRun(hostBridge),
            },
            { signal, pendingCloses: true },
          ),
        reconcileLocalImport: async () => {
          await jobs.enqueue({
            name: "local-import.refresh",
            payload: {},
            replaceKey: "local-import:refresh",
          });
        },
        reconcileBriefs: () =>
          jobs.enqueue({
            name: "briefs.maintain",
            payload: {},
            replaceKey: "briefs.maintain:drain",
          }),
      })
    : undefined;
  reconciler?.start();
  const boardCloses = boardCloseRetry({
    prisma,
    dataDir: env.dataDir,
    lockPool: created.lockPool,
    hostBridge,
  });
  boardCloses?.start();
  const goalBoardDeliveries = goalBoardDeliveryRetry({
    prisma,
    dataDir: env.dataDir,
    lockPool: created.lockPool,
    hostBridge,
  });
  goalBoardDeliveries?.start();
  let fleetCleanupTask: Promise<void> | undefined;
  const sweepFleetSecrets = () => {
    if (fleetCleanupTask) return;
    fleetCleanupTask = reconcileFleetSecretCleanup(prisma, hostBridge)
      .catch((error) => logger.error("fleet credential cleanup failed", error))
      .finally(() => {
        fleetCleanupTask = undefined;
      });
  };
  sweepFleetSecrets();
  const fleetCleanupTimer = setInterval(sweepFleetSecrets, 30_000);

  const terminals = createTerminalRoutes({
    prisma,
    sandbox,
    trustedOrigin: (origin) => isTrustedOrigin(origin, env),
    disconnected: async (grant) => {
      await expireComputerControl(
        { prisma, sandbox, jobs, events },
        grant.computerId,
        grant.context.leaseId,
        new Date(),
        { fence: grant.context.fence, providerRef: grant.context.generation },
      );
    },
  });
  const router = createRouter({
    listenerState: deviceListener.state,
    trustedDesktopHints: deviceListener.trustedDesktopHints,
    runtime,
    resolveComparisonPin: (bot) =>
      executor.resolveModel({ spaceId: bot.spaceId, userId: bot.userId, botId: bot.id }, true),
    terminals,
    hostBridge,
    localImportRequests,
    cloudAgent,
    prisma,
    lockPool: created.lockPool,
    events,
    auth,
    jobs,
    sandbox,
    memory,
    memoryDocuments,
    memoryProviders,
    home,
    secrets,
    oauthLogins,
    integrationSettings,
    integrationConnections,
    mcpOAuth,
    composio: stack.composio,
    connectors: stack.connector,
    remoteConnectors,
    artifacts,
    dataDir: env.dataDir,
    messaging: {
      enabled: Boolean(messaging),
      providers: messaging?.platforms().map((platform) => platform.provider) ?? [],
      openSignup: env.messagingOpenSignup,
    },
    env: {
      deploymentKind: env.deploymentKind,
      agentRuntime: env.agentRuntime,
      defaultProvider: env.defaultProvider,
      defaultModel: env.defaultModel,
      teamChatJudgeProvider: env.teamChatJudgeProvider,
      teamChatJudgeModel: env.teamChatJudgeModel,
      deploymentModelKey: env.deploymentModelKey,
      webOrigin: env.webOrigin,
      privacyPolicyUrl: env.privacyPolicyUrl,
      screenProxySecret: env.screenProxySecret,
      sandboxProvider: env.sandboxProvider,
      sandboxSupervisorUrl: env.sandboxSupervisorUrl,
      sandboxSupervisorToken: env.sandboxSupervisorToken,
      gitSha: env.gitSha,
      updaterUrl: env.updaterUrl,
      updaterToken: env.updaterToken,
      imageTag: env.imageTag,
      integrationsCatalogUrl: env.integrationsCatalogUrl,
      mcpStdioEnabled: env.mcpStdioEnabled,
      mcpStdioAllowedCommands: env.mcpStdioAllowedCommands,
    },
  });
  const rpc = new RPCHandler(router, {
    // The first one is the outermost, so the log still gets the error itself.
    clientInterceptors: [
      sayDiskFull,
      onError((error, { path }) => logUnexpectedRpcError(error, path)),
    ],
  });
  const app = new Hono();
  app.use("*", requestLogging(logger));
  app.route("/api/oauth/done", integrationOAuthReturn(mcpOAuth, integrationConnections));
  app.use(
    "*",
    cors({
      origin: (origin) => {
        if (!origin) return env.webOrigin;
        return isTrustedOrigin(origin, env) ? origin : "";
      },
      credentials: true,
    }),
  );
  app.get("/api/auth/capabilities", (c) =>
    c.json({
      passwordReset: Boolean(email),
      resetUrl: email ? new URL("/reset-password", env.webOrigin).href : null,
    }),
  );
  if (localEmailEmulator && env.nodeEnv === "development") {
    app.get(
      "/api/dev/emails",
      () =>
        new Response(JSON.stringify(localEmailEmulator.sent), {
          headers: { "cache-control": "no-store", "content-type": "application/json" },
        }),
    );
  }
  mountApiRequestBodyLimits(app);
  mountScreenTarget(app, prisma, env.screenProxySecret);
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    const path = new URL(c.req.url).pathname.replace("/api/auth", "");
    if (blockedAuthPaths.some((blocked) => path.startsWith(blocked))) {
      return c.json({ error: "Not available in version 1" }, 404);
    }
    if (
      [
        "/sign-out",
        "/revoke-session",
        "/revoke-sessions",
        "/revoke-other-sessions",
        "/delete-user",
      ].includes(path)
    ) {
      const origin = c.req.header("origin");
      if (c.req.method !== "POST" || (origin && !isTrustedOrigin(origin, env)))
        return c.json({ error: "Forbidden" }, 403);
      const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
      if (session?.user) await terminals.gateway?.revokeUser(session.user.id);
    }
    return auth.handler(c.req.raw);
  });
  mountSystemRoutines(app, prisma, env.desktopStackToken);
  mountLocalSettings(app, { token: env.desktopStackToken, prisma, rpc });
  mountDesktopListenerState(app, env.desktopStackToken, deviceListener);
  app.post("/local/device-listener", async (c) => {
    c.header("cache-control", "no-store");
    if (!validLocalSettingsToken(env.desktopStackToken, c.req.header(LOCAL_SETTINGS_TOKEN_HEADER)))
      return c.json({ message: "Open device settings on your Mac." }, 403);
    return c.json({
      certificate: instance.certificate,
      privateKey: secrets.load(instance.privateKeyCiphertext, instance.instanceId),
      certificateFingerprint: instance.certificateFingerprint,
      instanceId: instance.instanceId,
    });
  });
  const homePrivateKey = createPrivateKey(
    secrets.load(instance.privateKeyCiphertext, instance.instanceId),
  );
  mountRemoteDevices(app, {
    shutdown: shutdown.signal,
    prisma,
    events,
    jobs,

    homeProof: (challenge) => ({
      certificate: new X509Certificate(instance.certificate).raw.toString("base64"),
      signature: sign(
        "sha256",
        Buffer.from(homeSignedText(instance.instanceId, instance.fingerprint, challenge)),
        homePrivateKey,
      ).toString("base64"),
    }),
    read: async (grant, procedure, input) => {
      const actor = await requireMembership(prisma, grant.userId, grant.spaceId);
      const { response } = await rpc.handle(
        new Request(`http://home/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: input }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
      return deviceThreadProjection(await deviceReadResponse(response, procedure), grant.spaceId);
    },
  });
  app.use("/rpc/*", async (c, next) => {
    const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
    const requestedSpaceId = c.req.header("x-ardurbot-space-id");
    const actor = session?.user
      ? await findMembership(prisma, session.user.id, requestedSpaceId)
      : null;
    if (actor) {
      enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
    }
    const { matched, response } = await rpc.handle(c.req.raw, {
      prefix: "/rpc",
      context: {
        actor,
        signal: c.req.raw.signal,
        authSessionId: session?.session.id,
        authHeaders: sessionHeaders(c.req.raw),
        origin: c.req.header("origin"),
      },
    });
    if (matched) return c.newResponse(response.body, response);
    await next();
  });
  mountVoiceHttpRoutes(app, { prisma, secrets }, async (c) => {
    const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
    if (!session?.user) return null;
    const spaceId = c.req.header("x-ardurbot-space-id");
    const actor = await findMembership(prisma, session.user.id, spaceId);
    if (actor) enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
    return actor;
  });
  mountExportRoutes(
    app,
    {
      prisma,
      memory,
      memoryDocuments,
      home,
      artifacts,
      exportLearning: createLearningService({ prisma, jobs, memoryDocuments, secrets })
        .exportLearning,
    },
    async (c) => {
      const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
      return session?.user ? findMembership(prisma, session.user.id, c.req.query("spaceId")) : null;
    },
  );
  mountEvidenceRoutes(app, prisma, async (c) => {
    const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
    return session?.user ? findMembership(prisma, session.user.id, c.req.query("spaceId")) : null;
  });
  mountWebhookHttpRoutes(app, { prisma, secrets, events, jobs });
  mountMessagingDispatch(app, { prisma, secrets, events, jobs });
  // Shared with stop so a shutdown during retry delays does not restart polling.
  let messagingStopped = false;
  let clearMessagingRetryDelay: (() => void) | undefined;
  let messagingInitTask: Promise<void> | undefined;
  let clearTeamChatRetryDelay: (() => void) | undefined;
  let teamChatInitTask: Promise<void> | undefined;
  // Messaging webhooks only exist when the surface is enabled.
  let teamChatBridge: TeamChatBridge | undefined;
  /** Constructed even before start() succeeds so stop() can cancel in-flight startup. */
  let teamChatBridgeInstance: TeamChatBridge | undefined;
  const pendingTeamChatInbound = new PendingTeamChatInbound();
  if (messaging) {
    const inboundDeps = {
      prisma,
      events,
      jobs,
      provision: (request, policyEnv) =>
        provisionMessagingIdentity(prisma, request, policyEnv, {
          sandboxProvider: env.sandboxProvider,
        }),
      openSignup: env.messagingOpenSignup,
      signupPolicy: {
        signupsEnabled: env.signupsEnabled,
        signupAllowlist: env.signupAllowlist,
      },
      typing: (threadId) => {
        // Keep conversation addresses out of trace ids — those reach logs
        // and telemetry, a different trust boundary than the database.
        const operationId = `messaging.typing:${randomUUID()}`;
        return messaging.sendTyping(threadId, {
          operationId,
          traceId: operationId,
          spaceId: "",
          userId: "",
          // Cosmetic side call: the wait is bounded so a stalled vendor
          // response never holds our callback chain (the Chat SDK adapter
          // API cannot cancel the underlying request itself).
          signal: AbortSignal.timeout(2000),
        });
      },
    } satisfies Parameters<typeof createMessagingInboundHandler>[0];
    const inbound = createMessagingInboundHandler(inboundDeps);
    const handleTeamChatInbound = async (
      bridge: TeamChatBridge,
      event: Parameters<typeof wakeMessageRoutines>[2],
    ) => {
      const mapped = toTeamChatInbound(event);
      if (!mapped) {
        await inbound(event);
        return;
      }
      // A link code is for the app. The bot must not read it as a message.
      if (event.isDirect && (await tryRedeemLinkCode(inboundDeps, event, env.teamChatBotId)))
        return;
      if (event.isDirect && (await tryAnswerInvitation(inboundDeps, event))) return;
      const canWake =
        env.teamChatBotId !== undefined &&
        (await teamChatSenderCanWakeMessageRoutines(inboundDeps, event, env.teamChatBotId));
      if (!canWake) {
        await bridge.receive(mapped);
        return;
      }

      // Persist a non-reconcilable row until routine routing owns or releases
      // the message, so the timer cannot start a second TeamChat run.
      const target = await bridge.receive(mapped, { queueAgent: false });
      if (!target.deferred) return;
      const leaseHeartbeat = await bridge.startDeferredReservationHeartbeat(
        target.externalMessageId,
      );
      let woken = false;
      bridge.markRoutineWakeInFlight(target.externalMessageId);
      try {
        const wakePromise = wakeMessageRoutines(inboundDeps, target, event, {
          // Must match TeamChatBridge ExternalConversation / recovery provider.
          deliveryProvider: bridge.providerId,
          externalMessageId: target.externalMessageId,
        });
        try {
          woken = await Promise.race([wakePromise, leaseHeartbeat.lost]);
        } catch (error) {
          if (isDeferredReservationLost(error)) {
            // Lease loss must not start a fallback agent beside an in-flight
            // wake: re-hold exclusive ownership while awaiting that wake, then
            // resolve from its settled result.
            let hold: { stop: () => void } | undefined;
            try {
              hold = await bridge.startDeferredReservationHeartbeat(target.externalMessageId);
            } catch {
              // Row already left deferred; wake CAS / resolve decide the winner.
            }
            try {
              try {
                woken = await wakePromise;
              } catch (wakeError) {
                const released = await bridge.resolveDeferredMessage(
                  target.externalMessageId,
                  "agent",
                  mapped.kind,
                );
                if (!released) {
                  throw new Error("Team chat deferred message ownership conflict", {
                    cause: wakeError,
                  });
                }
                await bridge.reconcileOnce();
                getLogger().error(
                  "team chat routine wake failed after deferred lease loss",
                  wakeError,
                );
                return;
              }
            } finally {
              hold?.stop();
            }
          } else {
            await bridge.resolveDeferredMessage(target.externalMessageId, "agent", mapped.kind);
            await bridge.reconcileOnce();
            throw error;
          }
        }
        const resolved = await bridge.resolveDeferredMessage(
          target.externalMessageId,
          woken ? "routine" : "agent",
          mapped.kind,
        );
        if (!resolved) {
          throw new Error("Team chat deferred message ownership conflict");
        }
        if (!woken) await bridge.reconcileOnce();
      } finally {
        bridge.clearRoutineWakeInFlight(target.externalMessageId);
        leaseHeartbeat.stop();
      }
    };
    const flushPendingTeamChatInbound = (bridge: TeamChatBridge) => {
      pendingTeamChatInbound.flush((event) => handleTeamChatInbound(bridge, event));
    };
    if (env.teamChatBotId) {
      const judge =
        env.teamChatJudgeProvider && env.teamChatJudgeModel
          ? new ModelTeamChatEngagementJudge({
              resolvePinnedModel: executor.resolveModel,
              prisma,
              runtime,
              secrets,
              deploymentProvider: env.defaultProvider,
              deploymentModel: env.defaultModel,
              deploymentModelKey: env.deploymentModelKey,
              providerOverride: env.teamChatJudgeProvider,
              modelOverride: env.teamChatJudgeModel,
              recordUsage: (usage, scope) =>
                recordStandaloneUsage(
                  { prisma },
                  { ...scope, purpose: TEAM_CHAT_JUDGE_USAGE_PURPOSE },
                  usage,
                ),
            })
          : new ModelTeamChatEngagementJudge({
              resolvePinnedModel: executor.resolveModel,
              prisma,
              runtime,
              secrets,
              deploymentProvider: env.defaultProvider,
              deploymentModel: env.defaultModel,
              deploymentModelKey: env.deploymentModelKey,
              recordUsage: (usage, scope) =>
                recordStandaloneUsage(
                  { prisma },
                  { ...scope, purpose: TEAM_CHAT_JUDGE_USAGE_PURPOSE },
                  usage,
                ),
            });
      const bridge = new TeamChatBridge({
        prisma,
        events,
        jobs,
        send: createMessagingTeamChatSender(messaging),
        providerId: "slack",
        botId: env.teamChatBotId,
        judge,
      });
      teamChatBridgeInstance = bridge;
      try {
        await bridge.start();
        teamChatBridge = bridge;
      } catch (error) {
        getLogger().error("team chat bridge failed to start; retrying", error);
        teamChatInitTask = (async () => {
          let delayMs = 2_000;
          while (!messagingStopped) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delayMs);
              clearTeamChatRetryDelay = () => {
                clearTimeout(timer);
                clearTeamChatRetryDelay = undefined;
                resolve();
              };
            });
            clearTeamChatRetryDelay = undefined;
            if (messagingStopped) return;
            try {
              await bridge.start();
              if (messagingStopped) {
                await bridge.stop();
                return;
              }
              teamChatBridge = bridge;
              flushPendingTeamChatInbound(bridge);
              return;
            } catch (retryError) {
              if (
                retryError instanceof Error &&
                retryError.message === "Team chat bridge start cancelled"
              ) {
                return;
              }
              getLogger().error("team chat bridge failed to start; retrying", retryError);
              delayMs = Math.min(delayMs * 5, 30_000);
            }
          }
        })();
      }
    }
    const legacyChatDispatch = createLegacyChatDispatch(
      { prisma, secrets, events, jobs },
      env.slackBotToken,
    );
    messaging.onInbound(async (event) => {
      if (event.type !== "message") {
        await applyMessagingOutboundStatus(prisma, event);
        return;
      }
      if (await legacyChatDispatch(event)) return;
      if (prefersTeamChatSurface(event, env.teamChatBotId)) {
        const bridge = teamChatBridge;
        if (bridge) {
          await handleTeamChatInbound(bridge, event);
          return;
        }
        // Bridge is still starting (or retrying). Do not fall through to the
        // personal-line inbound path — that bypasses externalMessage ownership
        // and can wake routines for unlinked TeamChat senders.
        if (teamChatInitTask) {
          const pending = pendingTeamChatInbound.enqueue(event);
          if (!pending) {
            throw new Error("Team chat inbound buffer is full");
          }
          await pending;
          return;
        }
        throw new Error("Team chat bridge is unavailable");
      }
      await inbound(event);
    });
    mountMessagingWebhookRoutes(app, { messaging });
    // Initialize passive legacy adapters for webhook identity and outbound delivery.
    messagingInitTask = (async () => {
      const delayMs = [0, 2_000, 10_000];
      for (let attempt = 0; attempt < delayMs.length; attempt += 1) {
        if (messagingStopped) return;
        if (delayMs[attempt]! > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delayMs[attempt]);
            clearMessagingRetryDelay = () => {
              clearTimeout(timer);
              clearMessagingRetryDelay = undefined;
              resolve();
            };
          });
          clearMessagingRetryDelay = undefined;
        }
        if (messagingStopped) return;
        try {
          await messaging.initialize?.();
          return;
        } catch (error) {
          getLogger().error(
            attempt === delayMs.length - 1
              ? "messaging surface initialize failed"
              : "messaging surface initialize failed; retrying",
            error,
          );
        }
      }
    })();
  }

  mountHostMcpRoutes(app, { prisma, secrets, hostBridge });
  app.post("/api/host-bridge/pair", async (c) => {
    const origin = c.req.header("origin");
    if (origin && !isTrustedOrigin(origin, env)) return c.json({ error: "Forbidden" }, 403);
    const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
    if (!session?.user) return c.json({ error: "Unauthorized" }, 401);
    const deployment = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
    if (deployment?.ownerUserId !== session.user.id) return c.json({ error: "Forbidden" }, 403);
    try {
      return c.json(await hostBridge.pair(session.user.id));
    } catch {
      return c.json(
        { error: "Disconnect the existing host before connecting this computer." },
        409,
      );
    }
  });
  app.get("/api/host-bridge/health", (c) => {
    if (!hostBridge.isWorker(c.req.header("authorization")))
      return c.json({ error: "Unauthorized" }, 401);
    return c.json(hostBridge.hub.health);
  });
  app.post("/api/local-import/result", async (c) => {
    if (!hostBridge.isWorker(c.req.header("authorization")))
      return c.json({ error: "Unauthorized" }, 401);
    const text = await c.req.text();
    if (Buffer.byteLength(text) > 8 * 1024 * 1024)
      return c.json({ error: "Result too large" }, 413);
    try {
      const reply = JSON.parse(text) as { requestId: string; response?: unknown };
      if (typeof reply.requestId !== "string") return c.json({ error: "Invalid result" }, 400);
      localImportRequests.complete(reply.requestId, reply.response);
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "Invalid result" }, 400);
    }
  });

  app.route("/api/restart-drain", createRestartDrainRoutes(restartDrain, env.updaterToken));

  app.get("/health", (c) =>
    c.json({
      ok: true,
      runtime: env.agentRuntime,
      sandbox: env.sandboxProvider,
      composio: Boolean(stack.composio),
      pipedream: Boolean(pipedream),
      messaging: Boolean(messaging),
      email: email?.describe().id ?? null,
      jobs: jobKind,
      realtime: realtime.describe().id,
      revision: env.gitSha ?? null,
    }),
  );

  return {
    startDeviceListener: deviceListener.start,
    installTerminal: (server) => {
      installTerminalWebSocket(server, terminals.gateway, (origin) => isTrustedOrigin(origin, env));
      hostBridge.install(server);
    },
    app,
    prisma,
    jobs,
    sandbox,
    connector,
    composio: stack.composio,
    connectors: stack.connector,
    messaging,
    email,
    executor,
    runtime,
    passwordReset: ownerPasswordReset(prisma, auth),
    stop: async () => {
      // Keep host callbacks and tool transports available until saved progress is durable.
      await drainForShutdown(restartDrain, shutdown);
      await deviceListener.stop();
      stopIntegrationHealth();
      clearInterval(fleetCleanupTimer);
      hostBridge.hub.detach();
      await localPrograms.close();
      await terminals.gateway?.stop();
      oauthLogins.abortAll();
      messagingStopped = true;
      clearMessagingRetryDelay?.();
      clearTeamChatRetryDelay?.();
      pendingTeamChatInbound.reject(new Error("Team chat bridge stopped before startup"));
      // Cancel in-flight start() before awaiting the retry task so stop() cannot
      // sit on DB/reconcile work that bridge.start() is still running.
      await settleWithTimeout(
        teamChatBridgeInstance ? teamChatBridgeInstance.stop().catch(() => undefined) : undefined,
        TEAM_CHAT_STARTUP_SHUTDOWN_MS,
      );
      await messagingInitTask?.catch(() => undefined);
      await settleWithTimeout(teamChatInitTask, TEAM_CHAT_STARTUP_SHUTDOWN_MS);
      await messaging?.shutdown?.();
      await teamChatBridge?.stop();
      await email?.drain?.();
      await reconciler?.stop();
      await boardCloses?.stop();
      await goalBoardDeliveries?.stop();
      await settleWithTimeout(fleetCleanupTask, TEAM_CHAT_STARTUP_SHUTDOWN_MS);
      await settleWithTimeout(jobs.close(), 5_000);
      await realtime.close();
      await connector?.stop();
      await mcp.close();
      await prisma.$disconnect().catch(() => undefined);
      await created.pool?.end().catch(() => undefined);
      await created.lockPool?.end().catch(() => undefined);
      await ownedJobPool?.end().catch(() => undefined);
      await logger.flush({ timeoutMs: 2_000 });
    },
  };
}

function isTrustedOrigin(origin: string, env: AppEnv) {
  if (!origin) return true;
  if (origin === env.webOrigin || origin === env.apiUrl || origin === env.authUrl) return true;
  if (origin.startsWith("ardurbot://") || origin.startsWith("exp://")) return true;
  try {
    const host = new URL(origin).hostname;
    return isLoopbackHost(host);
  } catch {
    return false;
  }
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function sessionHeaders(request: Request) {
  const headers = new Headers(request.headers);
  const authz = headers.get("authorization");
  if (authz?.toLowerCase().startsWith("bearer ") && !headers.get("cookie")) {
    headers.set("cookie", `better-auth.session_token=${authz.slice(7).trim()}`);
  }
  return headers;
}

/**
 * An ORPCError is a decision the router made (BAD_REQUEST, UNAUTHORIZED, ...) and reaches the
 * caller intact. Everything else is flattened into an opaque "Internal server error", so
 * unless it is logged here the only record of what actually broke is gone.
 *
 * The cause chain matters as much as the message: undici and most SDKs report a bare
 * "fetch failed" and keep the host and errno one level down.
 */
export function logUnexpectedRpcError(error: unknown, path: readonly string[]): void {
  if (error instanceof ORPCError) return;
  const where = `rpc ${path.join("/")} failed`;
  getLogger().error(where, error);
}
