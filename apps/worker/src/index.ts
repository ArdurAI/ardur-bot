import type { JobPublisher, JobWorkerHost } from "@ardurbot/adapter-kit";
import {
  ComposioConnector,
  createHostClient,
  drainForShutdown,
  FleetCatalog,
  IntegrationProviderSettings,
  placeRunComputer,
  RestartDrain,
} from "@ardurbot/adapters";
import { loadRootEnv } from "@ardurbot/core/node/load-root-env";
import { stopWhenParentIsGone } from "@ardurbot/core/node/parent-is-gone";
import { secretEnvironment } from "@ardurbot/core/node/service-secrets";
import { createMessagingReceivers } from "./messaging-receivers.js";

loadRootEnv();

import {
  BoardService,
  backfillRuntimePins,
  ChatSdkMessagingSurface,
  createBackgroundJobHandlers,
  createBoardNotificationDelivery,
  createCloudAgentConnection,
  createConnectorStack,
  createEvidenceSealRecovery,
  createJobReconciler,
  createMemoryLifecycle,
  createMessagingContextLoader,
  createPostgresReconciliationLeadership,
  createRunEvidenceRecorder,
  createRunExecutor,
  createRunSandbox,
  createRunSecretWriter,
  createWebProvider,
  databaseCapacityBackoffMs,
  EncryptedSecretStore,
  ExpoPushProvider,
  GraphileJobPublisher,
  GraphileJobWorkerHost,
  InMemoryJobQueue,
  InstalledConnectorProvider,
  isComposioEnabled,
  isMessagingSurfaceEnabled,
  isPipedreamEnabled,
  LocalAgentHomeStore,
  LocalArtifactStore,
  McpConnector,
  McpOAuthBroker,
  MessagingInstallationSettings,
  messagingEnvFromProcess,
  messagingPlatformsFromEnv,
  PiAgentRuntime,
  PipedreamConnector,
  PostgresRealtimeFanout,
  pipedreamConfigFromEnv,
  reconcileBoardOutcomes,
  reconcileCloudAgents,
  reconcileComputerUpdates,
  reconcileMemoryDelivery,
  releaseRunsOfStoppedWorkers,
  resolveDeploymentModel,
  resolvePiSessionRoot,
  resolveSandboxProvider,
  ScriptedAgentRuntime,
  SpaceMemoryProviderResolver,
} from "@ardurbot/adapters";
import { resolveEncryptionKey, resolveSupervisorToken } from "@ardurbot/core";
import {
  createDb,
  createFilingLockPool,
  createThreadEvents,
  isDatabaseUnreachable,
  isTooManyDatabaseConnections,
  parsePositiveInteger,
} from "@ardurbot/db";
import { SERVICE_NAMES } from "@ardurbot/logging";
import { createRootLogger } from "@ardurbot/logging/axiom";

const logger = createRootLogger(SERVICE_NAMES.worker);

async function main() {
  const env = secretEnvironment();
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  // Shared by Prisma, graphile-worker, and reconciliation — one pool instead of
  // separate ones. Keep this modest: graphile holds a LISTEN client, and the
  // reconciler and messaging receivers each hold an advisory-lock client for the
  // process lifetime (namespace 1380019075, ids 1 and 2). Board notifications
  // take a transaction lock (id 3) for one tick and return that client. Board
  // filings use lockPool (max 6, id 4) so a held filing lock cannot starve the
  // writes it protects. A larger shared max just competes for Postgres
  // max_connections (53300).
  const { prisma, pool } = createDb(databaseUrl, {
    poolMax: parsePositiveInteger(env.DB_POOL_MAX, 8),
    applicationName: "ardurbot-worker",
  });
  const lockPool = createFilingLockPool(databaseUrl, { applicationName: "ardurbot-worker" });
  const realtime = new PostgresRealtimeFanout({
    connectionString: env.REALTIME_DATABASE_URL ?? databaseUrl,
    publisher: pool,
  });
  const secrets = new EncryptedSecretStore(resolveEncryptionKey(env));
  await backfillRuntimePins({ prisma, secrets, logger });
  const inMemoryJobs = env.WAKEUP_DRIVER === "memory" ? new InMemoryJobQueue() : undefined;
  const jobs: JobPublisher = inMemoryJobs ?? new GraphileJobPublisher(pool);
  const events = createThreadEvents(prisma, realtime, {
    runSecretWriter: createRunSecretWriter(secrets),
    jobs,
  });

  const dataDir = env.DATA_DIR ?? "./data";
  const runtime =
    env.AGENT_RUNTIME === "scripted"
      ? new ScriptedAgentRuntime()
      : new PiAgentRuntime({ sessionRoot: resolvePiSessionRoot(dataDir) });
  // Same resolver the API uses, so both processes agree on provider, model and key.
  const { key: deploymentModelKey } = resolveDeploymentModel(env);
  const sandboxProvider = resolveSandboxProvider(env);
  const sandbox = createRunSandbox(sandboxProvider, {
    supervisorUrl: env.SANDBOX_SUPERVISOR_URL ?? "http://127.0.0.1:7091",
    supervisorToken: sandboxProvider === "docker" ? resolveSupervisorToken(env) : undefined,
    e2bApiKey: env.E2B_API_KEY,
    daytonaApiKey: env.DAYTONA_API_KEY,
    daytonaApiUrl: env.DAYTONA_API_URL,
    daytonaTarget: env.DAYTONA_TARGET,
    boxApiKey: env.BOX_API_KEY,
    boxApiUrl: env.BOX_API_URL ?? env.BOX_BASE_URL,
    dataDir,
    prisma,
    secrets,
  });
  const mcpOAuth = new McpOAuthBroker(prisma, secrets);
  const mcpStdioEnabled = env.MCP_STDIO_ENABLED === "true";
  const mcpAllowedCommands = (env.MCP_STDIO_ALLOWED_COMMANDS ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const mcp = new McpConnector(
    prisma,
    secrets,
    {
      sandbox,
      hostMcp: createHostClient(),
      stdioEnabled: mcpStdioEnabled,
      allowedCommands: mcpAllowedCommands,
      events,
    },
    mcpOAuth,
  );
  const pipedreamConfig = pipedreamConfigFromEnv({
    pipedreamClientId: env.PIPEDREAM_CLIENT_ID,
    pipedreamClientSecret: env.PIPEDREAM_CLIENT_SECRET,
    pipedreamProjectId: env.PIPEDREAM_PROJECT_ID,
    pipedreamEnvironment: env.PIPEDREAM_ENVIRONMENT,
    encryptionKey: resolveEncryptionKey(env),
  });
  const pipedream = isPipedreamEnabled(pipedreamConfig)
    ? new PipedreamConnector(pipedreamConfig)
    : undefined;
  // Legacy delivery stays passive; Dispatch receivers below own outbound connections.
  const messagingPlatforms = messagingPlatformsFromEnv(messagingEnvFromProcess(env));
  const messaging = isMessagingSurfaceEnabled(messagingPlatforms, {
    deploymentModelKey,
    openSignup: env.MESSAGING_OPEN_SIGNUP === "true",
  })
    ? new ChatSdkMessagingSurface(messagingPlatforms)
    : undefined;
  const integrationSettings = new IntegrationProviderSettings(
    prisma,
    secrets,
    resolveEncryptionKey(env),
    {
      composio: isComposioEnabled(env.COMPOSIO_API_KEY)
        ? new ComposioConnector(env.COMPOSIO_API_KEY)
        : undefined,
      pipedream,
    },
  );
  const stack = createConnectorStack(
    false,
    undefined,
    [new InstalledConnectorProvider(prisma, secrets), ...integrationSettings.providers(), mcp],
    { testDestination: env.AGENT_RUNTIME === "scripted" },
  );
  const connector = stack.destination;
  await connector?.start();
  integrationSettings.warmDirectories();
  const memoryProviders = new SpaceMemoryProviderResolver(prisma, secrets);
  const home = new LocalAgentHomeStore(dataDir);
  const fleetPlacementCatalog = new FleetCatalog(
    prisma,
    secrets,
    {
      supervisorUrl: env.SANDBOX_SUPERVISOR_URL,
      supervisorToken: env.SANDBOX_SUPERVISOR_TOKEN,
    },
    sandbox,
  );
  const artifacts = new LocalArtifactStore(dataDir);
  const jobHost: JobWorkerHost =
    inMemoryJobs ??
    new GraphileJobWorkerHost(pool, {
      concurrency: parsePositiveInteger(env.GRAPHILE_WORKER_CONCURRENCY, 4),
    });
  // One provider instance so emulator launches and polls share the same Map.
  const cloudAgent = createCloudAgentConnection();
  const memoryLifecycleDeps = { prisma, secrets, jobs, dataDir };
  const { memory, service: memoryDocuments } = createMemoryLifecycle(memoryLifecycleDeps);
  const shutdown = new AbortController();
  const restartDrain = new RestartDrain(prisma);
  await restartDrain.initialize();
  const executor = createRunExecutor({
    evidenceRecorder: createRunEvidenceRecorder({ prisma, secretStore: secrets }),
    restartDrain,
    shutdownSignal: shutdown.signal,
    prisma,
    lockPool,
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
      deploymentModelKey ?? "",
      env.COMPOSIO_API_KEY ?? "",
      env.CURSOR_API_KEY ?? "",
      env.TYPESAFE_API_KEY ?? "",
    ].filter(Boolean),
    placement: (runId, signal) =>
      placeRunComputer(
        { prisma, sandbox, home, jobs, events, dataDir },
        fleetPlacementCatalog,
        runId,
        signal,
      ),
    secretStore: secrets,
    mcpProgramsForBots: mcpStdioEnabled ? mcpAllowedCommands : [],
    deploymentModelKey,
    dataDir,
    notifications: new ExpoPushProvider(dataDir),
    jobs,
    events,
    messaging: messaging ? createMessagingContextLoader(prisma) : undefined,
    web: createWebProvider(),
    cloudAgent,
  });

  // Includes the proposal-only learning.review handler; all mutations stay in the regular executor.
  const jobHandlers = createBackgroundJobHandlers({
    dataDir,
    lockPool,
    executor,
    prisma,
    sandbox,
    home,
    jobs,
    events,
    workerId: process.pid.toString(),
    localImport: {
      apiUrl: env.API_INTERNAL_URL ?? env.API_URL ?? "http://127.0.0.1:3100",
      encryptionKey: resolveEncryptionKey(env),
      packaged: env.ARDURBOT_HOST_BRIDGE === "api",
    },
    runtime,
    secretStore: secrets,
    memoryProviders,
    memoryDocuments,
    deploymentModelKey,
    messaging,
    cloudAgent,
  });
  // The desktop app starts one worker on this machine. A run that a closed app left behind
  // continues now instead of when its hold runs out.
  // Never set this for workers in containers; releaseRunsOfStoppedWorkers says why.
  if (env.ARDURBOT_LOCAL_WORKER === "true") {
    try {
      const runIds = await releaseRunsOfStoppedWorkers(prisma, { ownId: process.pid.toString() });
      if (runIds.length) logger.info("runs of a stopped worker released", { runIds });
    } catch (error) {
      logger.warn("runs of a stopped worker keep their hold", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // graphile-worker run() connects through the shared pool. createPool already
  // retries connect() on 53300 a finite number of times. Keep retrying start
  // until Postgres has capacity: exhausting then returning from main().catch
  // left a live process that held connections but never ran jobs or registered
  // signal handlers, even after capacity returned. Do not exit(1) here; that
  // crash-loops into the same saturated Postgres. GraphileJobWorkerHost also
  // observes runner.promise after start and restarts with the same backoff if
  // the runner dies later on 53300 (unhandledRejection still swallows that
  // code so we do not Docker crash-loop on transient completeJob failures).
  for (let attempt = 0; ; attempt += 1) {
    try {
      await jobHost.start(jobHandlers);
      break;
    } catch (error) {
      if (!isTooManyDatabaseConnections(error)) throw error;
      logger.error("worker job host start waiting on database capacity", error);
      await new Promise((resolve) => setTimeout(resolve, databaseCapacityBackoffMs(attempt)));
    }
  }
  const reconciler = createJobReconciler({
    prisma,
    jobs,
    events,
    leadership: createPostgresReconciliationLeadership(pool),
    reconcileEvidence: createEvidenceSealRecovery({ prisma, jobs }),
    reconcileCloudAgents: () => reconcileCloudAgents({ prisma, jobs, cloudAgent }),
    reconcileComputerUpdates: () => reconcileComputerUpdates({ prisma, jobs }),
    reconcileMemory: () => reconcileMemoryDelivery(memoryLifecycleDeps, memoryDocuments),
    // The board notification tick below sweeps pending closes; this only finishes run outcomes.
    reconcileBoardOutcomes: (signal) =>
      reconcileBoardOutcomes({ prisma, dataDir, lockPool }, { signal }),
  });
  reconciler.start();
  const boardNotifications = createBoardNotificationDelivery({
    prisma,
    notifications: new ExpoPushProvider(dataDir),
    pool,
    board: new BoardService({ prisma, dataDir, lockPool }),
  });
  boardNotifications.start();
  const chatReceivers = createMessagingReceivers({
    prisma,
    pool,
    jobs,
    events,
    settings: new MessagingInstallationSettings(prisma, secrets),
  });
  chatReceivers.start();

  const stopOnce = async () => {
    const drained = drainForShutdown(restartDrain, shutdown);
    // Takes no new jobs from here on, and settles when the running ones have returned.
    const jobsStopped = jobHost.stop();
    jobsStopped.catch(() => undefined);
    let finished = false;
    try {
      await chatReceivers.stop();
      await boardNotifications.stop();
      await reconciler.stop();
      await drained;
      await jobHost.drain?.(5_000);
      finished = await Promise.race([
        jobsStopped.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
      ]);
      await jobs.close();
      await realtime.close();
      await connector?.stop();
      await mcp.close();
      await prisma.$disconnect().catch(() => undefined);
      if (finished) {
        await pool.end().catch(() => undefined);
        await lockPool.end().catch(() => undefined);
      }
    } finally {
      await logger.flush({ timeoutMs: 2_000 });
      // Last, because the unfinished jobs still run until the process ends: another worker must not
      // take one while it can still have an effect here. Every caller exits right after this.
      if (!finished) {
        await Promise.race([
          jobHost.releaseUnfinishedJobs?.().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      }
    }
  };
  // Every caller waits for the same stop: an error meanwhile must not end the process early.
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= stopOnce());
  const stopAndExit = () =>
    void stop().then(
      () => process.exit(0),
      (error) => {
        logger.error("worker did not stop cleanly", error);
        process.exit(1);
      },
    );
  // Not `once`: without a listener, a second signal would end the process in the middle of this.
  process.on("SIGTERM", stopAndExit);
  process.on("SIGINT", stopAndExit);
  // The desktop app that started this process is gone: the next one brings its own worker.
  stopWhenParentIsGone(stopAndExit);
  // When the program that started this one is gone, nobody reads the output any more. Each log line
  // then fails, and logging that failure fails again, without an end.
  for (const output of [process.stdout, process.stderr]) output.on("error", stopAndExit);
  // graphile-worker fires completeJob() without awaiting it. When pool.connect()
  // then hits Postgres 53300, that rejection is unhandled. Exiting here is the
  // crash loop: Docker restarts the process before Postgres has reaped the old
  // backends, so the next boot cannot connect either. A database that is stopped or
  // restarting is the same case: it comes back without this process, and where nothing
  // restarts the worker, no bot would answer again. Stay up on those rejections only —
  // do not resume after uncaughtException (Node leaves the process in an undefined state).
  process.on("uncaughtException", (error) => {
    logger.error("uncaughtException", error);
    void stop().finally(() => process.exit(1));
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("unhandledRejection", reason);
    if (isTooManyDatabaseConnections(reason) || isDatabaseUnreachable(reason)) return;
    void stop().finally(() => process.exit(1));
  });

  logger.info("worker ready");
}

main().catch(async (error) => {
  logger.error("worker startup failed", error);
  await logger.flush({ timeoutMs: 2_000 });
  // jobHost.start retries 53300 without bound above, so a saturated Postgres at
  // that step does not reach here. Other startup failures still exit.
  process.exit(1);
});
