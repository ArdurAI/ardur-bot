import type { ChildProcess, SpawnOptions } from "node:child_process";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, rename, rmdir, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DesktopLocalStackState } from "@ardurbot/contracts";
import type { PasswordResetQuestion } from "@ardurbot/contracts/password-reset-channel";
import { hostGuardPaths } from "./host-service.js";
import { localFoldersFile } from "./local-folders.js";
import { writeServiceLog } from "./local-logs.js";
import type { EmbeddedPostgresLike, EmbeddedPostgresOptions } from "./local-postgres.js";
import {
  APP_DATABASE_USER,
  DATABASE_NAME,
  EMBEDDED_POSTGRES_FLAGS,
  embeddedInitdbFlags,
  FORBIDDEN_PORTS,
  initialisePrivately,
  MissingDatabaseBinariesError,
  missingLanguage,
  POSTGRES_USER,
  postgresProcess,
  postgresServesFolder,
  readPersistedPort,
  recordedPostmasterPort,
  stopOwnedPostgres,
  writePersistedPort,
} from "./local-postgres.js";
import { askPasswordReset } from "./password-reset-question.js";
import { isArdurBotHealth } from "./setup-config.js";
import { readPrivateFile, writePrivateFile } from "./setup-store.js";

const STOP_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 8_000;
const READY_BUDGET_MS = 60_000;
/** An unpackaged run compiles the API and worker sources with tsx first, which can take minutes. */
const SOURCE_READY_BUDGET_MS = 5 * 60_000;
const RESTART_WINDOW_MS = 5 * 60_000;
/** How long a start waits for the API of an app that just crashed to give its port back. */
const API_PORT_WAIT_MS = 10_000;
const API_PORT_CHECK_MS = 250;
/** How often a server an earlier run left is asked whether it still serves this folder. */
const ADOPTED_CHECK_MS = 10_000;
/** The timeout of the third check, after two failed ones, before an adopted server is reported down. */
const ADOPTED_FINAL_CHECK_MS = 15_000;
/** The worker's structured log line once its job host is running. */
const WORKER_READY = '"message":"worker ready"';
const SECRET_KEYS = {
  /** The superuser's, for maintenance and for proving a server serves this folder. */
  POSTGRES_PASSWORD: 16,
  /** The application role's. Not a cluster secret: a new one is set on the role at start. */
  APP_DATABASE_PASSWORD: 16,
  BETTER_AUTH_SECRET: 32,
  ENCRYPTION_KEY: 32,
  SCREEN_PROXY_SECRET: 32,
  SANDBOX_SUPERVISOR_TOKEN: 32,
} as const;
/** Replacing either of these would lock the person out of an existing database. */
const CLUSTER_SECRETS = ["POSTGRES_PASSWORD", "ENCRYPTION_KEY"] as const;
const DATABASE_STOPPED = "The database stopped.";
const DATABASE_NOT_STARTED =
  "The database could not start. Retry, or restart the computer if it happens again.";
const DISK_FULL = "The disk is full. Free some space, then Retry.";
const languageMissing = (language: string) =>
  `The database needs the system language ${language}. Add it to this computer, then Retry.`;
/** Postgres writes its log in files of 16 MB, and needs a new one to start after a full disk. */
const DATABASE_START_BYTES = 32 * 1024 * 1024;
/** A new database takes more, and what a failed one took can be free again when this is asked. */
const NEW_DATABASE_BYTES = 128 * 1024 * 1024;
const NO_FREE_PORT = "No free local port was found. Close other apps, then Retry.";
const DATA_FOLDER_UNWRITABLE =
  "The app data folder could not be written. Check its permissions and free disk space, then Retry.";
const SETTINGS_UNSAVED =
  "The app could not save its database settings. Check free disk space, then Retry.";
const SETTINGS_UNREADABLE =
  "The app could not read its database settings. Check the permissions of the app data folder, then Retry.";
/** Shown where a Reset local data button sits beside it: the setup window and the failure dialog. */
const SETTINGS_MISSING =
  "The app's database settings are missing. Choose Reset local data, or restore secrets.env from a backup.";
/** What a reset moves aside; ports and granted folders are kept. */
const LOCAL_DATA = ["postgres", "data", "secrets.env"] as const;
const RESET_FAILED = "Could not reset local data. Try again.";
const DATA_IN_USE = "A local data file is in use; close whatever is using it and try again.";
const DATA_UNWRITABLE =
  "Ardur cannot move its local data. Check the permissions of its data folder, then try Reset local data again.";

type SecretKey = keyof typeof SECRET_KEYS;
type ServiceName = "api" | "worker";

/**
 * A step before the services start failed. The message is the sentence the window shows;
 * `detail` goes to the local-mode log only. `offerReset` means only a reset clears it.
 */
class LocalModeFailure extends Error {
  constructor(
    message: string,
    readonly detail = "",
    readonly offerReset = false,
  ) {
    super(message);
  }
}

export interface LocalModeDependencies {
  userDataDir: string;
  packaged: boolean;
  resourcesPath: string;
  appPath: string;
  execPath: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Applies migrations as the application role; older callers may prepare the role here too. */
  migrate: (input: { adminUrl: string; databaseUrl: string; signal: AbortSignal }) => Promise<void>;
  /** Guided mode separates role/database creation from schema changes. */
  prepareApplicationDatabase?: (input: {
    adminUrl: string;
    databaseUrl: string;
    signal: AbortSignal;
  }) => Promise<void>;
  applicationDatabaseReady?: (input: {
    databaseUrl: string;
    signal: AbortSignal;
  }) => Promise<boolean>;
  migrationsReady?: (input: { databaseUrl: string; signal: AbortSignal }) => Promise<boolean>;
  countEnabledRoutines?: (databaseUrl: string) => Promise<number>;
  /** May load the embedded binaries first; a missing package rejects with its name. */
  postgresFactory: (
    options: EmbeddedPostgresOptions,
  ) => EmbeddedPostgresLike | Promise<EmbeddedPostgresLike>;
  /** Stops a server a previous run left in the data folder, once it proved it serves it. */
  stopAdoptedPostgres: (databaseDir: string) => Promise<void>;
  /** Whether the server on `port` answers for this data folder; a real connection by default. */
  postgresServes?: (input: {
    port: number;
    password: string;
    databaseDir: string;
    timeoutMs?: number;
  }) => Promise<boolean>;
  /** Free space on the disk of a folder, for this person. */
  freeBytes?: (folder: string) => Promise<number>;
  allocatePort: () => Promise<number>;
  portAvailable: (port: number) => Promise<boolean>;
  /** How long a start waits for the API's saved port; ten seconds by default. */
  apiPortWaitMs?: number;
  randomHex: (bytes: number) => string;
  now: () => number;
  /** Delay before the next restart of a crashed service; doubles from one second by default. */
  restartDelayMs?: (restarts: number) => number;
  /** Interval of the check on an adopted server after ready; ten seconds by default. */
  adoptedCheckMs?: number;
  onState?: (state: DesktopLocalStackState) => void;
  /** `offerReset`: only Reset local data clears this failure, so the sentence names it. */
  onFailed?: (message: string, offerReset: boolean) => void;
}

export function migrationsDir(input: {
  packaged: boolean;
  resourcesPath: string;
  appPath: string;
}): string {
  if (input.packaged) return path.join(input.resourcesPath, "migrations");
  return path.resolve(input.appPath, "..", "..", "packages", "db", "prisma", "migrations");
}

/**
 * Where the packaged services start. They look for `.env` and a job queue config from their
 * working folder upwards, so it must have no parent that another project or user can write to:
 * not the folder the app was opened from, and not the app's own, which an AppImage mounts in /tmp.
 */
export function packagedServiceFolder(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  execPath: string,
): string {
  if (platform !== "win32") return "/";
  return path.win32.parse(env.SystemRoot || env.WINDIR || execPath).root;
}

/** `--import` takes a module specifier: a Windows path such as `D:\x` is read as a URL with scheme `d:`. */
export function localServiceLaunch(input: {
  service: ServiceName;
  packaged: boolean;
  execPath: string;
  resourcesPath: string;
  appPath: string;
}) {
  const entry = input.service === "api" ? "api" : "worker";
  if (!input.packaged) {
    return {
      command: input.execPath,
      args: [
        "--import",
        pathToFileURL(path.join(input.appPath, "../../node_modules/tsx/dist/loader.mjs")).href,
        path.join(input.appPath, "..", entry, "src", "index.ts"),
      ],
      nodePath: undefined,
    };
  }
  // The bundles are ESM so top-level await in the API entry can stay. Prisma's
  // WASM and native addons are real files next to the bundles. electron-builder
  // drops a copied directory named node_modules, so those files live in
  // `modules`. The loader resolves ESM imports from there. NODE_PATH covers
  // CommonJS require().
  const services = path.join(input.resourcesPath, "services");
  return {
    command: input.execPath,
    args: [
      "--import",
      pathToFileURL(path.join(services, "services-loader.mjs")).href,
      path.join(services, `${entry}.mjs`),
    ],
    nodePath: path.join(services, "modules"),
  };
}

async function freeBytes(folder: string): Promise<number> {
  const disk = await statfs(folder);
  return disk.bavail * disk.bsize;
}

export class LocalModeController {
  private current: DesktopLocalStackState = idleState();
  private inflight: Promise<DesktopLocalStackState> | null = null;
  private postgres: EmbeddedPostgresLike | undefined;
  /** The server an earlier run left, while this run uses it; it has no process to watch. */
  private adoptedPostgres: EmbeddedPostgresLike | undefined;
  private adoptedCheck: ReturnType<typeof setInterval> | undefined;
  private postgresPort = 0;
  private apiPort = 0;
  private originUrl = "";
  private adminUrl = "";
  private databaseUrl = "";
  private secrets: Record<SecretKey, string> | null = null;
  private runAbort: AbortController | null = null;
  private stopping: Promise<void> | null = null;
  private stopRequests = 0;
  private quitting = false;
  /** A reset ends every process the services started, so nothing holds a file it moves. */
  private stopTrees = false;
  private readonly children = new Map<ServiceName, ChildProcess>();
  private readonly restartMarks = new Map<ServiceName, number[]>();
  private readonly restartTimers = new Map<ServiceName, ReturnType<typeof setTimeout>>();
  private workerOutput = "";
  private workerReady = false;
  private stopped = true;
  private databaseReported = false;

  constructor(private readonly deps: LocalModeDependencies) {}

  state(): DesktopLocalStackState {
    return this.current;
  }

  origin(): string {
    return this.originUrl;
  }

  /** Asks the API of this run. Null while it does not run. */
  async askPasswordReset(question: PasswordResetQuestion): Promise<string | null> {
    const api = this.children.get("api");
    return api ? askPasswordReset(api, question, this.deps.randomHex(16)) : null;
  }

  running(): boolean {
    return this.postgres !== undefined || (this.inflight !== null && !this.stopped);
  }

  /**
   * A start while a stop winds down waits for it, then starts fresh, unless another stop
   * was asked for in the meantime.
   */
  start(): Promise<DesktopLocalStackState> {
    if (this.quitting) return Promise.resolve(this.current);
    if (this.stopping) {
      const requests = this.stopRequests;
      return this.stopping.then(() =>
        this.stopRequests === requests ? this.start() : this.current,
      );
    }
    if (this.current.phase === "ready" && this.running()) return Promise.resolve(this.current);
    if (this.inflight) return this.inflight;
    this.stopped = false;
    this.databaseReported = false;
    // Retry gives every service a fresh restart budget; run() starts whatever is not running.
    this.restartMarks.clear();
    this.clearRestartTimers();
    const abort = new AbortController();
    this.runAbort = abort;
    const run = this.run(abort.signal).finally(() => {
      if (this.inflight === run) this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  /** Staged operations share the same in-flight and stop ownership as start(). */
  prepareDatabase(signal: AbortSignal): Promise<DesktopLocalStackState> {
    return this.stage("database", signal);
  }

  applyMigrations(signal: AbortSignal): Promise<DesktopLocalStackState> {
    return this.stage("migrations", signal);
  }

  startServices(signal: AbortSignal): Promise<DesktopLocalStackState> {
    return this.stage("services", signal);
  }

  /** The same two signals used by waitForServices, scoped to this controller's children. */
  async servicesReady(signal: AbortSignal): Promise<boolean> {
    return (
      this.current.phase === "ready" &&
      this.children.has("api") &&
      this.children.has("worker") &&
      this.workerReady &&
      (await this.probe(signal))
    );
  }

  async databaseOwned(): Promise<boolean> {
    if (!this.postgres || !this.secrets || !this.postgresPort) return false;
    return this.serves(this.postgresPort, this.secrets.POSTGRES_PASSWORD);
  }

  async databaseReady(signal: AbortSignal): Promise<boolean> {
    if (!(await this.databaseOwned()) || !this.deps.applicationDatabaseReady) return false;
    return this.deps.applicationDatabaseReady({ databaseUrl: this.databaseUrl, signal });
  }

  async migrationsReady(signal: AbortSignal): Promise<boolean> {
    if (!(await this.databaseOwned()) || !this.deps.migrationsReady) return false;
    return this.deps.migrationsReady({ databaseUrl: this.databaseUrl, signal });
  }

  /** How many routines are switched on; none while the services are not running. */
  async enabledRoutines(): Promise<number> {
    if (this.current.phase !== "ready" || !this.deps.countEnabledRoutines) return 0;
    return this.deps.countEnabledRoutines(this.databaseUrl);
  }

  private stage(
    stage: "database" | "migrations" | "services",
    signal: AbortSignal,
  ): Promise<DesktopLocalStackState> {
    if (this.quitting || this.stopping) return Promise.resolve(this.current);
    if (this.inflight) return this.inflight;
    this.stopped = false;
    if (stage === "database") this.databaseReported = false;
    const abort = new AbortController();
    this.runAbort = abort;
    const onAbort = () => {
      this.stopped = true;
      abort.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const run = (async () => {
      try {
        abort.signal.throwIfAborted();
        if (stage === "database") await this.prepareDatabaseStage(abort.signal);
        else if (stage === "migrations") await this.applyMigrationsStage(abort.signal);
        else await this.startServicesStage(abort.signal);
      } catch (error) {
        if (!this.stopped) await this.handleRunFailure(error);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      return this.current;
    })().finally(() => {
      if (this.inflight === run) this.inflight = null;
      if (this.runAbort === abort) this.runAbort = null;
    });
    this.inflight = run;
    return run;
  }

  /**
   * Postgres is not restarted. The window shows one sentence; Retry calls start(). A
   * server this run spawned is stopped right away, as before. An adopted server's handle
   * is kept instead: the watch that led here can be wrong about a merely slow one, and a
   * later stop, quit or reset still stops it through the adopted wrapper, which re-checks
   * that it serves this folder before `pg_ctl stop`. Dropping the handle here instead would
   * leave a live server nothing ever stops.
   */
  reportDatabaseDown(): Promise<void> {
    if (this.databaseReported || this.stopped) return Promise.resolve();
    this.databaseReported = true;
    this.publish("failed", DATABASE_STOPPED);
    this.deps.onFailed?.(DATABASE_STOPPED, false);
    if (this.postgres !== undefined && this.postgres === this.adoptedPostgres) {
      this.stopWatchingAdopted();
      return Promise.resolve();
    }
    return this.releaseDatabase();
  }

  /**
   * For the main process's `exit` event, when nothing can be awaited: after a SIGTERM the
   * database library stops Postgres and exits, and the API and worker must not outlive it.
   * After any other exit the library leaves Postgres running, so it is told to stop here.
   */
  signalServicesNow(): void {
    for (const child of this.children.values()) {
      if (child.exitCode != null || child.signalCode != null) continue;
      try {
        if (child.pid && this.deps.platform !== "win32") process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
    // On Windows this signal would end the database without an orderly stop.
    if (this.postgres && this.deps.platform !== "win32")
      postgresProcess(this.postgres)?.kill("SIGINT");
  }

  /**
   * Cancels the run in flight and waits for it to settle, so no migration still holds a
   * connection, then stops the worker, the API, and the database and reports the stack idle.
   */
  stop(): Promise<void> {
    this.stopRequests += 1;
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.runAbort?.abort();
    this.clearRestartTimers();
    const stopping = this.stopNow().finally(() => {
      if (this.stopping === stopping) this.stopping = null;
    });
    this.stopping = stopping;
    return stopping;
  }

  /** stop() for quitting the app: nothing starts until it settles. */
  quit(): Promise<void> {
    this.quitting = true;
    return this.stop().finally(() => {
      this.quitting = false;
    });
  }

  /**
   * Stops everything, bot commands included, then moves the database, the files and the
   * settings into `backups/local-data-<time>` in the app data folder, so the next start
   * begins fresh. All or nothing: if one cannot move, those already moved go back.
   */
  async resetData(): Promise<string> {
    // Stopping publishes idle; a failure below restores this so the window never shows
    // idle in place of the failure the person is trying to clear with this reset.
    const priorFailure = this.failed() ? this.current : null;
    this.stopTrees = true;
    try {
      await this.stop();
    } finally {
      this.stopTrees = false;
    }
    const stamp = new Date(this.deps.now()).toISOString().replace(/[:.]/g, "-");
    const backup = path.join(this.deps.userDataDir, "backups", `local-data-${stamp}`);
    try {
      await mkdir(backup, { recursive: true, mode: 0o700 });
    } catch (error) {
      this.log(`Reset local data: ${errorSummary(error)}`);
      this.restoreFailure(priorFailure);
      throw new LocalResetError(RESET_FAILED);
    }
    const moved: string[] = [];
    for (const name of LOCAL_DATA) {
      try {
        await rename(path.join(this.deps.userDataDir, name), path.join(backup, name));
        moved.push(name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        this.log(`Reset local data: ${name} did not move: ${errorSummary(error)}`);
        for (const back of moved.reverse()) {
          await rename(path.join(backup, back), path.join(this.deps.userDataDir, back)).catch(
            (undo: unknown) =>
              this.log(`Reset local data: ${back} did not move back: ${errorSummary(undo)}`),
          );
        }
        await rmdir(backup).catch(() => undefined);
        this.restoreFailure(priorFailure);
        throw new LocalResetError(resetMoveFailure(error, this.deps.platform));
      }
    }
    return backup;
  }

  /** A reset that moved nothing leaves the failure it was meant to clear back on screen. */
  private restoreFailure(failure: DesktopLocalStackState | null): void {
    if (!failure) return;
    this.current = failure;
    this.deps.onState?.(this.current);
  }

  private async stopNow(): Promise<void> {
    const run = this.inflight;
    if (run) await run.catch(() => undefined);
    if (this.inflight === run) this.inflight = null;
    await this.stopChild("worker");
    await this.stopChild("api");
    await this.releaseDatabase();
    this.publish("idle", null);
  }

  private async run(signal: AbortSignal): Promise<DesktopLocalStackState> {
    try {
      this.publish("database", null);
      await this.ensurePostgres(signal);
      if (this.stopped) return this.current;
      this.publish("migrations", null);
      await this.deps.prepareApplicationDatabase?.({
        adminUrl: this.adminUrl,
        databaseUrl: this.databaseUrl,
        signal,
      });
      await this.deps.migrate({ adminUrl: this.adminUrl, databaseUrl: this.databaseUrl, signal });
      if (this.stopped) return this.current;
      await this.startServicesStage(signal);
      return this.current;
    } catch (error) {
      await this.handleRunFailure(error);
      return this.current;
    }
  }

  private async prepareDatabaseStage(signal: AbortSignal): Promise<void> {
    this.publish("database", null);
    await this.ensurePostgres(signal);
    if (this.stopped) return;
    await this.deps.prepareApplicationDatabase?.({
      adminUrl: this.adminUrl,
      databaseUrl: this.databaseUrl,
      signal,
    });
  }

  private async applyMigrationsStage(signal: AbortSignal): Promise<void> {
    if (this.deps.prepareApplicationDatabase && !(await this.databaseOwned())) {
      throw new LocalModeFailure(DATABASE_NOT_STARTED);
    }
    this.publish("migrations", null);
    await this.deps.migrate({ adminUrl: this.adminUrl, databaseUrl: this.databaseUrl, signal });
  }

  private async startServicesStage(signal: AbortSignal): Promise<void> {
    this.publish("services", null);
    if (!this.children.has("api")) this.spawn("api");
    if (!this.children.has("worker")) this.spawn("worker");
    if (!(await this.waitForServices(signal))) return;
    this.publish("ready", null);
    this.watchAdopted();
  }

  private async handleRunFailure(error: unknown): Promise<void> {
    if (this.stopped || this.databaseReported) return;
    if (error instanceof LocalModeFailure) {
      this.log(error.detail);
      this.fail(error.message, error.offerReset);
    } else if (error instanceof MissingDatabaseBinariesError) {
      this.log(`${error.packageName} could not be loaded`);
      this.fail(error.message);
    } else if (this.current.phase === "migrations" && (await this.databaseAlive())) {
      await this.releaseDatabase();
      this.log(error instanceof Error ? error.message : String(error));
      const failure = migrationFailure(error);
      if (!this.stopped) this.fail(failure.message, failure.offerReset);
    } else {
      await this.reportDatabaseDown();
    }
  }

  /** Details a sentence leaves out, for the person who opens the logs folder. */
  private log(detail: string): void {
    if (!detail) return;
    const file = path.join(this.deps.userDataDir, "logs", "local-mode.log");
    void writeServiceLog(file, `${new Date(this.deps.now()).toISOString()} ${detail}\n`);
  }

  private databaseDir(): string {
    return path.join(this.deps.userDataDir, "postgres");
  }

  private async ensurePostgres(signal: AbortSignal): Promise<void> {
    const databaseDir = this.databaseDir();
    await this.prepareFolders();
    const secrets = await this.loadSecrets();
    this.secrets = secrets;
    // A Retry after the API or worker gave up keeps the database this run still has, and
    // the watch on its exit with it.
    const running = await this.postgresRunning();
    if (!running) {
      await this.releaseDatabase();
      this.postgresPort = await this.choosePort(path.join(this.deps.userDataDir, "postgres.port"));
    }
    // A Retry after the worker stopped keeps the running API, and with it the open window's origin.
    if (!this.children.has("api")) {
      const file = path.join(this.deps.userDataDir, "api.port");
      await this.waitForApiPort(file);
      this.apiPort = await this.choosePort(file);
    }
    this.originUrl = `http://127.0.0.1:${this.apiPort}`;
    this.useDatabasePort(this.postgresPort);
    if (running) return;
    // A server left running by an earlier run is used only if it proves it serves this
    // folder. Anything else in postmaster.pid is left to Postgres's own lock-file check.
    const recorded = await recordedPostmasterPort(databaseDir);
    if (
      recorded !== null &&
      !FORBIDDEN_PORTS.has(recorded) &&
      (await this.serves(recorded, secrets.POSTGRES_PASSWORD))
    ) {
      if (recorded !== this.postgresPort) {
        this.postgresPort = recorded;
        await this.persistPort(path.join(this.deps.userDataDir, "postgres.port"), recorded);
      }
      this.useDatabasePort(recorded);
      this.postgres = this.adopted(recorded, secrets.POSTGRES_PASSWORD);
      this.adoptedPostgres = this.postgres;
      return;
    }
    let said = "";
    let starting = true;
    const postgres = await this.deps.postgresFactory({
      databaseDir,
      port: this.postgresPort,
      user: POSTGRES_USER,
      password: secrets.POSTGRES_PASSWORD,
      persistent: true,
      authMethod: "scram-sha-256",
      // No unix-domain socket: the database accepts loopback TCP only, so a bot
      // command on This Mac has no socket path to connect to (a file deny cannot
      // cover a unix-socket connect, and the socket's default directory is the
      // shared /tmp). Everything Ardur runs connects over 127.0.0.1.
      initdbFlags: embeddedInitdbFlags(this.deps.platform),
      postgresFlags: [...EMBEDDED_POSTGRES_FLAGS],
      onLog: (message) => {
        if (starting) said += message;
        void writeServiceLog(path.join(this.deps.userDataDir, "logs", "postgres.log"), message);
      },
      onError: (error) => {
        const message = error instanceof Error ? error.message : String(error);
        void writeServiceLog(path.join(this.deps.userDataDir, "logs", "postgres.log"), message);
      },
    });
    // From here stop() owns releasing it, once this run settles.
    this.postgres = postgres;
    if (this.stopped) return;
    // A stop during a start ends the server the library is starting, so the start settles.
    const onAbort = () => void stopOwnedPostgres(postgres);
    const existing = await exists(path.join(databaseDir, "PG_VERSION"));
    try {
      if (!existing) {
        await initialisePrivately(postgres, this.deps.userDataDir);
      } else {
        await keepPrivate(databaseDir);
        await keepPrivate(path.join(this.deps.userDataDir, "secrets.env"));
      }
      if (this.stopped) return;
      signal.addEventListener("abort", onAbort, { once: true });
      await postgres.start();
    } catch {
      if (this.stopped) return;
      await this.releaseDatabase();
      const full = await this.freeBelow(existing ? DATABASE_START_BYTES : NEW_DATABASE_BYTES);
      if (full) throw new LocalModeFailure(DISK_FULL);
      const language = missingLanguage(said);
      throw new LocalModeFailure(language ? languageMissing(language) : DATABASE_NOT_STARTED);
    } finally {
      starting = false;
      signal.removeEventListener("abort", onAbort);
    }
    this.watchDatabase(postgres);
  }

  private async freeBelow(limit: number): Promise<boolean> {
    const free = this.deps.freeBytes ?? freeBytes;
    return free(this.deps.userDataDir).then(
      (bytes) => bytes < limit,
      () => false,
    );
  }

  private useDatabasePort(port: number): void {
    const secrets = this.secrets!;
    this.adminUrl = databaseUrl(POSTGRES_USER, secrets.POSTGRES_PASSWORD, port);
    this.databaseUrl = databaseUrl(APP_DATABASE_USER, secrets.APP_DATABASE_PASSWORD, port);
  }

  /** A server that exits once started is reported once; Retry starts it again. */
  private watchDatabase(postgres: EmbeddedPostgresLike): void {
    postgresProcess(postgres)?.once("exit", () => {
      if (this.postgres === postgres) void this.reportDatabaseDown();
    });
  }

  /**
   * An adopted server's exit cannot be watched, so after ready it is asked every ten seconds
   * whether it still serves this folder. Two failed checks in a row are not reported yet: a
   * heavy workload on the server can make it miss the normal timeout, so one more check,
   * with a longer timeout, decides for certain before the stack is reported down.
   */
  private watchAdopted(): void {
    const postgres = this.postgres;
    if (!postgres || postgres !== this.adoptedPostgres || this.adoptedCheck) return;
    let failures = 0;
    let checking = false;
    this.adoptedCheck = setInterval(() => {
      if (checking) return;
      checking = true;
      void this.databaseAlive().then(async (alive) => {
        if (alive) {
          checking = false;
          if (this.postgres === postgres) failures = 0;
          return;
        }
        failures += 1;
        // Two failed checks in a row are not trusted alone: a heavy workload can make a
        // healthy server miss the normal timeout, so a third gets a longer one.
        const confirmed = failures >= 2 && !(await this.databaseAlive(ADOPTED_FINAL_CHECK_MS));
        checking = false;
        if (this.postgres !== postgres) return;
        if (confirmed) void this.reportDatabaseDown();
        else if (failures >= 2) failures = 0;
      });
    }, this.deps.adoptedCheckMs ?? ADOPTED_CHECK_MS);
    this.adoptedCheck.unref?.();
  }

  /**
   * Whether the server this controller holds is still up: the process it spawned has not
   * exited, or, for one it adopted, that server still answers for this folder.
   */
  private async postgresRunning(): Promise<boolean> {
    const postgres = this.postgres;
    if (!postgres || !this.secrets) return false;
    const child = postgresProcess(postgres);
    if (child) return child.exitCode === null && child.signalCode === null;
    return this.serves(this.postgresPort, this.secrets.POSTGRES_PASSWORD);
  }

  /** A server this run did not start. It is stopped only after proving, again, that it is ours. */
  private adopted(port: number, password: string): EmbeddedPostgresLike {
    const databaseDir = this.databaseDir();
    return {
      initialise: async () => undefined,
      start: async () => undefined,
      stop: async () => {
        if (await this.serves(port, password)) await this.deps.stopAdoptedPostgres(databaseDir);
      },
    };
  }

  private serves(port: number, password: string, timeoutMs?: number): Promise<boolean> {
    const serves = this.deps.postgresServes ?? postgresServesFolder;
    return serves({ port, password, databaseDir: this.databaseDir(), timeoutMs });
  }

  private async prepareFolders(): Promise<void> {
    for (const name of ["postgres", "data", "logs"]) {
      const folder = path.join(this.deps.userDataDir, name);
      try {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await access(folder, constants.W_OK);
      } catch (error) {
        throw new LocalModeFailure(DATA_FOLDER_UNWRITABLE, errorSummary(error));
      }
    }
  }

  private async releaseDatabase(): Promise<void> {
    const postgres = this.postgres;
    this.postgres = undefined;
    this.adoptedPostgres = undefined;
    this.stopWatchingAdopted();
    if (postgres) await stopOwnedPostgres(postgres);
  }

  private stopWatchingAdopted(): void {
    clearInterval(this.adoptedCheck);
    this.adoptedCheck = undefined;
  }

  /** Whether the server that owns this data folder still answers for it. */
  private async databaseAlive(timeoutMs?: number): Promise<boolean> {
    if (!this.secrets) return false;
    return this.serves(this.postgresPort, this.secrets.POSTGRES_PASSWORD, timeoutMs);
  }

  private spawn(service: ServiceName): void {
    if (this.stopped || !this.secrets) return;
    const launch = localServiceLaunch({
      service,
      packaged: this.deps.packaged,
      execPath: this.deps.execPath,
      resourcesPath: this.deps.resourcesPath,
      appPath: this.deps.appPath,
    });
    const env = serviceEnvironment(this.deps.env, this.deps.platform, {
      databaseUrl: this.databaseUrl,
      dataDir: path.join(this.deps.userDataDir, "data"),
      origin: this.originUrl,
      apiPort: this.apiPort,
      userDataDir: this.deps.userDataDir,
    });
    if (launch.nodePath) env.NODE_PATH = launch.nodePath;
    const child = this.deps.spawn(launch.command, launch.args, {
      cwd: this.deps.packaged
        ? packagedServiceFolder(this.deps.platform, this.deps.env, this.deps.execPath)
        : undefined,
      shell: false,
      windowsHide: true,
      detached: this.deps.platform !== "win32",
      // The channel closes when this app is gone, also after a crash, and the service then stops
      // instead of working on beside the next app. The API also answers `askPasswordReset` on it.
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env,
    });
    this.children.set(service, child);
    if (service === "worker") {
      this.workerOutput = "";
      this.workerReady = false;
    }
    const log = path.join(this.deps.userDataDir, "logs", `${service}.log`);
    const output = (chunk: Buffer) => {
      void writeServiceLog(log, chunk);
      if (service === "worker" && this.children.get(service) === child) this.noteWorker(chunk);
    };
    child.stdout?.on("data", output);
    child.stderr?.on("data", output);
    // A process that could not start emits `error` and may never emit `exit`.
    child.once("error", () => this.onChildExit(service, child));
    child.once("exit", () => this.onChildExit(service, child));
  }

  /** Keeps a short tail so the ready line is found even when split across chunks. */
  private noteWorker(chunk: Buffer): void {
    if (this.workerReady) return;
    const text = this.workerOutput + chunk.toString("utf8");
    this.workerReady = text.includes(WORKER_READY);
    this.workerOutput = text.slice(-WORKER_READY.length);
  }

  private onChildExit(service: ServiceName, child: ChildProcess): void {
    if (this.children.get(service) !== child) return;
    this.children.delete(service);
    if (service === "worker") this.workerReady = false;
    if (this.stopped) return;
    const now = this.deps.now();
    const marks = (this.restartMarks.get(service) ?? []).filter(
      (mark) => now - mark < RESTART_WINDOW_MS,
    );
    if (marks.length >= 3) {
      this.failService(service);
      return;
    }
    const delay = this.deps.restartDelayMs?.(marks.length) ?? 1_000 * 2 ** marks.length;
    marks.push(now);
    this.restartMarks.set(service, marks);
    const timer = setTimeout(() => {
      this.restartTimers.delete(service);
      if (!this.stopped && !this.children.has(service)) this.spawn(service);
    }, delay);
    this.restartTimers.set(service, timer);
  }

  private clearRestartTimers(): void {
    for (const timer of this.restartTimers.values()) clearTimeout(timer);
    this.restartTimers.clear();
  }

  private failService(service: ServiceName): void {
    this.fail(service === "api" ? "The API stopped." : "The worker stopped.");
  }

  private fail(message: string, offerReset = false): void {
    this.publish("failed", message, offerReset);
    this.deps.onFailed?.(message, offerReset);
  }

  /** A service or the database gave up since this run published its last phase. */
  private failed(): boolean {
    return this.current.phase === "failed";
  }

  /**
   * Ready needs the API's health answer and the worker's ready line. A service that
   * gives up restarting during the wait ends it. One that is still not ready at the
   * deadline is stopped, so the sentence that names it is true and Retry starts it fresh.
   */
  private async waitForServices(signal: AbortSignal): Promise<boolean> {
    const deadline =
      this.deps.now() + (this.deps.packaged ? READY_BUDGET_MS : SOURCE_READY_BUDGET_MS);
    let apiAnswered = false;
    while (!this.stopped && !this.failed() && this.deps.now() <= deadline) {
      apiAnswered = await this.probe(signal);
      if (apiAnswered && this.workerReady && !this.failed()) return true;
      await delay(200);
    }
    if (this.stopped || this.failed()) return false;
    const service = apiAnswered ? "worker" : "api";
    await this.stopChild(service);
    if (!this.stopped) this.failService(service);
    return false;
  }

  private async probe(signal: AbortSignal): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const response = await this.deps.fetch(`${this.originUrl}/rpc/health`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: {} }),
        signal: controller.signal,
      });
      if (!response.ok) return false;
      return isArdurBotHealth(await response.json());
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  /**
   * The sign-in belongs to the API's address, so another port signs the person out. The API of
   * an app that was killed stops by itself a moment later: wait for it before taking another port.
   */
  private async waitForApiPort(file: string): Promise<void> {
    const saved = await readPersistedPort(file);
    if (saved === null) return;
    const wait = this.deps.apiPortWaitMs ?? API_PORT_WAIT_MS;
    for (let waited = 0; waited < wait && !this.stopped; waited += API_PORT_CHECK_MS) {
      if (await this.deps.portAvailable(saved)) return;
      await delay(API_PORT_CHECK_MS);
    }
  }

  private async choosePort(file: string): Promise<number> {
    const saved = await readPersistedPort(file);
    if (saved !== null && (await this.deps.portAvailable(saved))) return saved;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const port = await this.deps.allocatePort().catch(() => null);
      if (port === null || FORBIDDEN_PORTS.has(port)) continue;
      if (!(await this.deps.portAvailable(port))) continue;
      await this.persistPort(file, port);
      return port;
    }
    throw new LocalModeFailure(NO_FREE_PORT);
  }

  private async persistPort(file: string, port: number): Promise<void> {
    try {
      await writePersistedPort(file, port);
    } catch (error) {
      throw settingsWriteFailure(error);
    }
  }

  /**
   * Secrets are generated once. Over an existing database they are never generated again:
   * a new password or encryption key would lock the person out of their own data.
   */
  private async loadSecrets(): Promise<Record<SecretKey, string>> {
    const file = path.join(this.deps.userDataDir, "secrets.env");
    const saved = await readSecrets(file);
    if (await exists(path.join(this.databaseDir(), "PG_VERSION"))) {
      if (saved.problem === "unreadable") {
        throw new LocalModeFailure(SETTINGS_UNREADABLE, saved.detail);
      }
      const missing = CLUSTER_SECRETS.find((key) => !saved.values[key]);
      if (saved.problem === "missing" || missing) {
        throw new LocalModeFailure(
          SETTINGS_MISSING,
          saved.detail || `secrets.env has no ${missing}`,
          true,
        );
      }
    }
    const parsed = saved.values;
    let changed = false;
    for (const key of Object.keys(SECRET_KEYS) as SecretKey[]) {
      if (!parsed[key]) {
        parsed[key] = this.deps.randomHex(SECRET_KEYS[key]);
        changed = true;
      }
    }
    if (changed) {
      const body = (Object.keys(SECRET_KEYS) as SecretKey[])
        .map((key) => `${key}=${parsed[key]}`)
        .join("\n");
      try {
        await writePrivateFile(file, `${body}\n`);
      } catch (error) {
        throw settingsWriteFailure(error);
      }
    }
    return parsed as Record<SecretKey, string>;
  }

  private async stopChild(service: ServiceName): Promise<void> {
    const timer = this.restartTimers.get(service);
    if (timer) clearTimeout(timer);
    this.restartTimers.delete(service);
    const child = this.children.get(service);
    this.children.delete(service);
    if (!child) return;
    // A worker still busy after the wait has a bot's command running. Ending only the worker
    // would leave that command behind, so what is left of the tree ends with it.
    if (this.stopTrees || !(await signalChild(child, "SIGINT", STOP_TIMEOUT_MS)))
      await this.endProcessTree(child);
  }

  /**
   * Ends a service and everything it started. On Windows, taskkill ends the tree. Elsewhere
   * the service's group is paused so it starts nothing new, then each process below it is
   * killed with its own group (bot commands run in groups of their own), then the service.
   */
  private async endProcessTree(child: ChildProcess): Promise<void> {
    const pid = child.pid;
    if (child.exitCode != null || child.signalCode != null) return;
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    const systemRoot = this.deps.env.SystemRoot ?? this.deps.env.WINDIR ?? "";
    if (pid && this.deps.platform !== "win32") {
      signalGroup(pid, "SIGSTOP");
      for (const descendant of await descendants(pid)) signalGroup(descendant, "SIGKILL");
      signalGroup(pid, "SIGKILL");
    } else if (pid && path.win32.isAbsolute(systemRoot)) {
      const killer = this.deps.spawn(
        path.win32.join(systemRoot, "System32", "taskkill.exe"),
        ["/pid", String(pid), "/t", "/f"],
        { shell: false, windowsHide: true, stdio: "ignore" },
      );
      await atMost(
        STOP_TIMEOUT_MS,
        new Promise<void>((resolve) => {
          killer.once("exit", () => resolve());
          killer.once("error", () => {
            child.kill("SIGKILL");
            resolve();
          });
        }),
      );
    } else {
      child.kill("SIGKILL");
    }
    await atMost(STOP_TIMEOUT_MS, exited);
  }

  private publish(
    phase: DesktopLocalStackState["phase"],
    message: string | null,
    offerReset = false,
  ): void {
    this.current = {
      phase,
      message,
      output: [],
      layerBytes: {},
      imageTag: "",
      ...(offerReset ? { offerReset } : {}),
    };
    this.deps.onState?.(this.current);
  }
}

/** A reset that moved nothing. The message is the sentence to show. */
class LocalResetError extends Error {}

/** The sentence for a reset that did not happen. */
export function localResetFailure(error: unknown): string {
  return error instanceof LocalResetError ? error.message : RESET_FAILED;
}

/**
 * A rename fails with EBUSY, and on Windows with EPERM, when another program still has the
 * file open: closing it and trying again helps. Elsewhere EPERM, like EACCES, means the app
 * itself cannot write to the file or its folder, which closing other programs never fixes.
 */
export function resetMoveFailure(error: unknown, platform: NodeJS.Platform): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EACCES" || (code === "EPERM" && platform !== "win32")) return DATA_UNWRITABLE;
  return DATA_IN_USE;
}

/** Signals a process's group and the process itself; either may be gone already. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, signal);
    } catch {
      // Not a group leader, or already gone.
    }
  }
}

/** Every process below `pid`, from one `ps` listing; none if `ps` cannot run. */
function descendants(pid: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile(
      "/bin/ps",
      ["-A", "-o", "pid=", "-o", "ppid="],
      { timeout: 5_000 },
      (error, stdout) => {
        if (error) {
          resolve([]);
          return;
        }
        const children = new Map<number, number[]>();
        for (const line of stdout.split("\n")) {
          const [child, parent] = line.trim().split(/\s+/u).map(Number);
          if (!Number.isInteger(child) || !Number.isInteger(parent)) continue;
          children.set(parent!, [...(children.get(parent!) ?? []), child!]);
        }
        const found: number[] = [];
        const queue = [pid];
        for (const parent of queue) {
          for (const child of children.get(parent) ?? []) {
            if (found.includes(child)) continue;
            found.push(child);
            queue.push(child);
          }
        }
        resolve(found);
      },
    );
  });
}

function settingsWriteFailure(error: unknown): LocalModeFailure {
  return new LocalModeFailure(SETTINGS_UNSAVED, errorSummary(error));
}

/** `EACCES: permission denied`, without the path Node appends. */
function errorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.split(", ")[0]!.trim() || "unknown error";
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * A copy over a drive without file permissions comes back open to everybody, and Postgres then
 * refuses to start. Best effort: a database that still cannot start reports its own reason.
 */
async function keepPrivate(target: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const info = await stat(target);
    if (info.mode & 0o077) await chmod(target, info.isDirectory() ? 0o700 : 0o600);
  } catch {
    // Not ours to change; the next step says what is wrong.
  }
}

/**
 * `missing` covers no file and something other than a file in its place; `unreadable`, a
 * file that cannot be read. `detail` is Node's code and text, for the log only.
 */
async function readSecrets(file: string): Promise<{
  values: Partial<Record<SecretKey, string>>;
  problem: "missing" | "unreadable" | null;
  detail: string;
}> {
  try {
    const info = await lstat(file);
    if (!info.isFile()) {
      return { values: {}, problem: "missing", detail: "secrets.env is not a regular file" };
    }
    await access(file, constants.R_OK);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { values: {}, problem: missing ? "missing" : "unreadable", detail: errorSummary(error) };
  }
  const text = await readPrivateFile(file, 4096);
  if (text === null)
    return { values: {}, problem: "unreadable", detail: "secrets.env is unreadable" };
  return { values: parseSecrets(text), problem: null, detail: "" };
}

const INSTALL_LATEST = "Install the latest version of Ardur, then Retry.";

/**
 * The sentence for a failed migration while the server itself is still up. The migration's
 * name and the database's own error are in the local-mode log, not the sentence.
 */
function migrationFailure(error: unknown): { message: string; offerReset: boolean } {
  const failure = (typeof error === "object" && error !== null ? error : {}) as {
    reason?: unknown;
  };
  if (failure.reason === "newer") {
    return {
      message: `This data was last opened by a newer version of Ardur. ${INSTALL_LATEST}`,
      offerReset: false,
    };
  }
  if (failure.reason === "modified") {
    return {
      message: `This version of Ardur does not match its database. ${INSTALL_LATEST}`,
      offerReset: false,
    };
  }
  if (failure.reason === "encoding") {
    return {
      message:
        "The app's database cannot store all characters, so it could not be updated. Choose Reset local data to create it again.",
      offerReset: true,
    };
  }
  if (failure.reason === "unfinished") {
    return {
      message:
        "An earlier database update did not finish. Choose Reset local data, or restore the app data folder from a backup.",
      offerReset: true,
    };
  }
  return {
    message:
      "The database could not be updated. Retry, or install the latest version if it happens again.",
    offerReset: false,
  };
}

function idleState(): DesktopLocalStackState {
  return { phase: "idle", message: null, output: [], layerBytes: {}, imageTag: "" };
}

function databaseUrl(user: string, password: string, port: number): string {
  return `postgres://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/${DATABASE_NAME}`;
}

function parseSecrets(raw: string): Partial<Record<SecretKey, string>> {
  const parsed: Partial<Record<SecretKey, string>> = {};
  for (const line of raw.split("\n")) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    if (!Object.hasOwn(SECRET_KEYS, key)) continue;
    const value = line.slice(separator + 1).trim();
    if (value) parsed[key as SecretKey] = value;
  }
  return parsed;
}

function serviceEnvironment(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  settings: {
    databaseUrl: string;
    dataDir: string;
    origin: string;
    apiPort: number;
    userDataDir: string;
  },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...source,
    ELECTRON_RUN_AS_NODE: "1",
    // The database password and the other control-plane secrets never enter the
    // process environment: the kernel keeps a process's original environment block
    // (KERN_PROCARGS2), readable by the owner's other processes — a sandboxed bot
    // command among them. Assigning those keys after start is still visible, and
    // deleting them does not remove them. The services read the guarded secrets
    // file into a plain object at startup and join this passwordless URL there.
    DATABASE_URL: passwordlessDatabaseUrl(settings.databaseUrl),
    ARDURBOT_SECRETS_FILE: path.join(settings.userDataDir, "secrets.env"),
    DATA_DIR: settings.dataDir,
    SANDBOX_PROVIDER: "desktop",
    // Every worker of this database runs on this machine, so a new one can tell that the
    // worker holding a run is gone.
    ARDURBOT_LOCAL_WORKER: "true",
    ARDURBOT_HOST_ROOTS_FILE: localFoldersFile(settings.userDataDir),
    BETTER_AUTH_URL: settings.origin,
    WEB_ORIGIN: settings.origin,
    API_URL: settings.origin,
    API_HOST: "127.0.0.1",
    API_PORT: String(settings.apiPort),
    // The command guardrail in the services denies these control-plane paths to host work.
    ARDURBOT_GUARD_PATHS: hostGuardPaths(settings.userDataDir).join(path.delimiter),
    NODE_ENV: source.NODE_ENV === "test" ? "production" : (source.NODE_ENV ?? "production"),
    // The supervisor reads the worker's ready line from structured logs.
    LOG_FORMAT: "json",
  };
  // A parent environment may already hold the secrets. Drop them after the spread
  // so they are not part of the block the kernel keeps for the child.
  for (const key of Object.keys(SECRET_KEYS)) delete env[key];
  // The API and worker prefer REALTIME_DATABASE_URL over the local database, and
  // the local password is joined onto DATABASE_URL only. Drop an inherited URL
  // here. This process still has it, so a missing port list can still block that
  // loopback port.
  delete env.REALTIME_DATABASE_URL;
  delete env.ARDURBOT_HOST_BRIDGE;
  if (platform === "win32") env.ELECTRON_NO_ATTACH_CONSOLE = "1";
  return env;
}

function passwordlessDatabaseUrl(databaseUrl: string): string {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error("The local database address is not a URL.");
  }
  url.password = "";
  return url.toString();
}

/** Signals a service and waits for it. False when it is still running after `timeoutMs`. */
function signalChild(
  child: ChildProcess,
  signal: NodeJS.Signals,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  } else {
    child.kill(signal);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    void exited.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Settles when `promise` does, or after `ms`. */
function atMost(ms: number, promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
