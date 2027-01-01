import type {
  AdapterContext,
  ComputerRef,
  GitChangesResult,
  SandboxProvider,
  TerminalProvider,
} from "@ardurbot/adapter-kit";
import { routedTerminal } from "@ardurbot/adapter-kit";
import type { HostLabel } from "@ardurbot/contracts";
import {
  ComputerConnectionSettingsSchema,
  ComputerImageDownloadError,
  NO_COMPUTER_KIND,
} from "@ardurbot/contracts";
import { ENGINE_LABELS, hostLabel, unknownCapacity } from "@ardurbot/contracts/fleet";
import { reachesHostComputer } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { ComputerDestinationError } from "./computer-destination.js";
import { DockerSandboxProvider } from "./docker-sandbox.js";
import { HostKubernetesSandboxProvider } from "./fleet/remote-kubernetes.js";
import { RemoteFleetSandbox } from "./fleet/remote-sandbox.js";
import { localFleetService } from "./fleet/service.js";
import type { KubeconfigSource } from "./kubernetes-client.js";
import { createKubernetesApi } from "./kubernetes-client.js";
import { KubernetesSandboxProvider } from "./kubernetes-sandbox.js";
import { createHostClient, usesHostBridge } from "./remote-host-sandbox.js";
import type { SandboxProviderOptions } from "./sandbox-factory.js";

export type ComputerSecretLoader = { load(ciphertext: string, id: string): string };

/** No saved computer connection exists in the authorized space. */
export class MissingComputerConnectionError extends Error {
  constructor() {
    super("The computer connection is unavailable; choose a connection in Settings.");
    this.name = "MissingComputerConnectionError";
  }
}

/** Saved connection rows keep every operation on the computer's chosen destination. */
export class ComputerConnections {
  private readonly providers = new Map<
    string,
    { revision: string; provider: Promise<SandboxProvider> }
  >();
  invalidate(id: string, spaceId: string) {
    this.providers.delete(`${spaceId}:${id}`);
  }
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: ComputerSecretLoader,
    private readonly options: SandboxProviderOptions,
  ) {}
  async resolve(id: string, context: AdapterContext) {
    const row = await this.prisma.connection.findFirst({
      where: { id, spaceId: context.spaceId, connectorId: "computer" },
    });
    if (!row) throw new MissingComputerConnectionError();
    const key = `${context.spaceId}:${id}`;
    const revision = JSON.stringify([row.updatedAt?.getTime() ?? 0, row.metadata, row.secretId]);
    let cached = this.providers.get(key);
    if (!cached || cached.revision !== revision) {
      const provider = (async () => {
        const settings = ComputerConnectionSettingsSchema.parse(row.metadata);
        if (settings.engine === "kubernetes" && settings.hostSecretId && usesHostBridge())
          return new HostKubernetesSandboxProvider(
            id,
            settings,
            this.options.hostClient ?? createHostClient(),
          );
        if (settings.engine === "ssh" || settings.endpoint || settings.dockerContext)
          return usesHostBridge()
            ? new RemoteFleetSandbox(id, settings, this.options.hostClient ?? createHostClient())
            : localFleetService().provider(id, settings, context.spaceId);
        if (settings.engine !== "kubernetes")
          return new DockerSandboxProvider(
            this.options.supervisorUrl ?? "http://127.0.0.1:7091",
            this.options.supervisorToken,
            { name: settings.engine, socket: settings.socket },
          );
        const secret = await this.prisma.secret.findFirst({
          where: { id: row.secretId ?? "", spaceId: context.spaceId, userId: row.userId },
        });
        if (!secret || !settings.context)
          throw new Error("Kubernetes credentials or context are unavailable.");
        const source = JSON.parse(
          this.secrets.load(secret.ciphertext, secret.id),
        ) as KubeconfigSource;
        return new KubernetesSandboxProvider(
          await createKubernetesApi(source, settings.namespace, settings.context),
          settings,
        );
      })();
      cached = { revision, provider };
      this.providers.set(key, cached);
      provider.catch(() => {
        if (this.providers.get(key)?.provider === provider) this.providers.delete(key);
      });
    }
    return cached.provider;
  }
}

export type ComputerIdentity = { connectionId?: string | null; kind?: string | null };

/** A computer that has not started yet carries the deployment's provider id as its kind. */
export function ownsKind(provider: SandboxProvider, kind: string) {
  const described = provider.describe();
  return described.kind === kind || described.id === kind;
}

/** The paired desktop names the host; without one in reach, the server running Ardur does. */
export async function deploymentHostLabel(prisma: PrismaClient): Promise<HostLabel> {
  if (!reachesHostComputer()) return hostLabel(process.platform);
  const paired = await prisma.hostRegistration.findUnique({
    where: { id: "default" },
    select: { platform: true },
  });
  return hostLabel(paired?.platform ?? process.platform);
}

function missingHostMessage(label: HostLabel, resetAvailable: boolean) {
  const host = label === "This Mac" ? "your Mac" : "your own computer";
  const fix = resetAvailable
    ? "Reset its computer in Settings, Computers to start it on this deployment's engine."
    : "Choose another computer for it in Settings, Computers.";
  return `This server is not set up to use ${host}, so this bot cannot work there. ${fix}`;
}

function missingEngineMessage(kind: string, resetAvailable: boolean) {
  const engine = ENGINE_LABELS[kind] ?? kind;
  return resetAvailable
    ? `This computer runs on ${engine}, which is not configured here. Reset it in Settings, Computers to start it on this deployment's engine, or configure ${engine} again.`
    : `This computer runs on ${engine}, which is not configured here. Configure ${engine} again.`;
}

/** A computer whose engine is not configured here: what is missing, and the fix. */
export class MissingComputerProviderError extends Error {
  constructor(kind: string, options: { resetAvailable?: boolean; hostLabel?: HostLabel } = {}) {
    const resetAvailable = options.resetAvailable !== false;
    super(
      kind === NO_COMPUTER_KIND
        ? "This bot was created while the server had no computers. Once a computer provider is set up, reset the bot's computer in Settings, Computers."
        : kind === "desktop"
          ? missingHostMessage(options.hostLabel ?? hostLabel(process.platform), resetAvailable)
          : missingEngineMessage(kind, resetAvailable),
    );
    this.name = "MissingComputerProviderError";
  }
}

const DESTINATION_CHECK_MS = 20_000;

/** Ask before anything is removed: a computer must never be given up for one that cannot start. */
export async function assertCanProvision(
  provider: SandboxProvider,
  request: Parameters<NonNullable<SandboxProvider["canProvision"]>>[0],
  context: AdapterContext,
) {
  if (!provider.canProvision) return;
  let ready: boolean;
  const unanswered = new AbortController();
  const timer = setTimeout(() => unanswered.abort(), DESTINATION_CHECK_MS);
  try {
    ready = await provider.canProvision(request, {
      ...context,
      signal: AbortSignal.any([context.signal, unanswered.signal]),
      onComputerImageProgress: (percent) => {
        // It answered: an image download may take much longer than the question.
        clearTimeout(timer);
        return context.onComputerImageProgress?.(percent);
      },
    });
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof ComputerDestinationError) throw error;
    if (error instanceof ComputerImageDownloadError)
      throw new ComputerDestinationError("download-failed", { cause: error });
    throw new ComputerDestinationError("unreachable", { cause: error });
  } finally {
    clearTimeout(timer);
  }
  // Some engines answer from a sample that does not notice a cancelled request.
  context.signal.throwIfAborted();
  if (!ready) throw new ComputerDestinationError("image-missing");
}

export class ConnectedSandboxProvider implements SandboxProvider {
  readonly terminal: TerminalProvider;
  constructor(
    private readonly fallback: SandboxProvider,
    private readonly connections: ComputerConnections,
    /** Engines for connectionless computers of other kinds, keyed by the kind they create. */
    private readonly local: Partial<Record<string, () => SandboxProvider>> = {},
    /** Names the host in the missing-engine sentence; defaults to this server's own platform. */
    private readonly hostName: () => Promise<HostLabel> = async () => hostLabel(process.platform),
  ) {
    this.terminal = routedTerminal(
      async (computer, context) => (await this.owner(computer, context)).terminal,
    );
  }
  async keepAlive(computer: Parameters<NonNullable<SandboxProvider["keepAlive"]>>[0]) {
    if (!computer.connectionId) {
      const provider = await this.connectionless(computer.kind);
      await provider.keepAlive?.(computer);
    }
  }
  describe() {
    return this.fallback.describe();
  }
  /** Every operation on an existing computer: its connection, else the engine of its kind. */
  async owner(computer: ComputerIdentity, context: AdapterContext): Promise<SandboxProvider> {
    return computer.connectionId != null
      ? this.connections.resolve(computer.connectionId, context)
      : this.connectionless(computer.kind);
  }
  /** Where a new computer is created: the chosen connection, else the deployment default. */
  target(subject: { connectionId?: string | null }, context: AdapterContext) {
    return this.owner({ connectionId: subject.connectionId }, context);
  }
  private async connectionless(kind: string | null | undefined): Promise<SandboxProvider> {
    // A computer with no saved kind is created on the deployment default.
    if (!kind || ownsKind(this.fallback, kind)) return this.fallback;
    try {
      const local = this.local[kind]?.();
      if (local) return local;
    } catch {
      // An engine that cannot be built here, such as Docker without its supervisor token.
    }
    // Reset resolves to the deployment's own engine. When that is itself the host or
    // unconfigured, Reset cannot fix this computer either.
    const deploymentKind = this.fallback.describe().kind;
    throw new MissingComputerProviderError(kind, {
      resetAvailable: deploymentKind !== "desktop" && deploymentKind !== null,
      hostLabel: kind === "desktop" ? await this.hostName() : undefined,
    });
  }
  async capacity(context: AdapterContext) {
    return this.fallback.capacity?.(context) ?? unknownCapacity();
  }
  async targetCapacity(connectionId: string, context: AdapterContext) {
    return (
      (await this.connections.resolve(connectionId, context)).capacity?.(context) ??
      unknownCapacity()
    );
  }
  async supportsNetworkEgress(computer: ComputerRef, context: AdapterContext) {
    return (
      (await this.owner(computer, context)).supportsNetworkEgress?.(computer, context) ?? false
    );
  }
  async canProvision(...args: Parameters<NonNullable<SandboxProvider["canProvision"]>>) {
    const [request, context] = args;
    const provider = await this.owner(
      { connectionId: request.connectionId, kind: request.providerKind },
      context,
    );
    return (await provider.canProvision?.(request, context)) ?? true;
  }
  async provision(request: Parameters<SandboxProvider["provision"]>[0], context: AdapterContext) {
    const provider = await this.owner(
      { connectionId: request.connectionId, kind: request.providerKind },
      context,
    );
    return {
      ...(await provider.provision(request, context)),
      connectionId: request.connectionId,
      imageProfile: request.imageProfile ?? "base",
    };
  }
  async prepare(...args: Parameters<SandboxProvider["prepare"]>) {
    return (await this.owner(args[0], args[1])).prepare(...args);
  }
  async environmentNote(...args: Parameters<NonNullable<SandboxProvider["environmentNote"]>>) {
    return (await this.owner(args[0], args[1])).environmentNote?.(...args);
  }
  async appliedLimits(...args: Parameters<NonNullable<SandboxProvider["appliedLimits"]>>) {
    return (await this.owner(args[0], args[1])).appliedLimits?.(...args) ?? null;
  }
  async connectScreen(...args: Parameters<SandboxProvider["connectScreen"]>) {
    return (await this.owner(args[0], args[2])).connectScreen(...args);
  }
  async sendInput(...args: Parameters<SandboxProvider["sendInput"]>) {
    return (await this.owner(args[0], args[3])).sendInput(...args);
  }
  async observe(...args: Parameters<SandboxProvider["observe"]>) {
    return (await this.owner(args[0], args[1])).observe(...args);
  }
  async act(...args: Parameters<SandboxProvider["act"]>) {
    return (await this.owner(args[0], args[2])).act(...args);
  }
  async listFiles(...args: Parameters<SandboxProvider["listFiles"]>) {
    return (await this.owner(args[0], args[2])).listFiles(...args);
  }
  async readFile(...args: Parameters<SandboxProvider["readFile"]>) {
    return (await this.owner(args[0], args[2])).readFile(...args);
  }
  async gitChanges(
    ...args: Parameters<NonNullable<SandboxProvider["gitChanges"]>>
  ): Promise<GitChangesResult> {
    const provider = await this.owner(args[0], args[2]);
    return provider.gitChanges?.(...args) ?? { kind: "unavailable" };
  }
  /** The owning provider answers: only it can serve the Git observation. */
  async canObserveGit(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    return (await this.owner(computer, context)).gitChanges !== undefined;
  }
  async writeFile(...args: Parameters<SandboxProvider["writeFile"]>) {
    return (await this.owner(args[0], args[2])).writeFile(...args);
  }
  async importWorkspace(...args: Parameters<SandboxProvider["importWorkspace"]>) {
    return (await this.owner(args[0], args[2])).importWorkspace(...args);
  }
  async snapshot(...args: Parameters<SandboxProvider["snapshot"]>) {
    return (await this.owner(args[0], args[1])).snapshot(...args);
  }
  async stop(...args: Parameters<SandboxProvider["stop"]>) {
    return (await this.owner(args[0], args[1])).stop(...args);
  }
  async destroy(...args: Parameters<SandboxProvider["destroy"]>) {
    return (await this.owner(args[0], args[1])).destroy(...args);
  }
  async *execute(...args: Parameters<SandboxProvider["execute"]>) {
    yield* (await this.owner(args[0], args[2])).execute(...args);
  }
  async *exportWorkspace(...args: Parameters<SandboxProvider["exportWorkspace"]>) {
    yield* (await this.owner(args[0], args[1])).exportWorkspace(...args);
  }
  async releaseScreen(...args: Parameters<NonNullable<SandboxProvider["releaseScreen"]>>) {
    return (await this.owner(args[0], args[1])).releaseScreen?.(...args) ?? undefined;
  }
  async setScreenControl(...args: Parameters<NonNullable<SandboxProvider["setScreenControl"]>>) {
    return (await this.owner(args[0], args[2])).setScreenControl?.(...args) ?? undefined;
  }
  async resolveCommandCwd(...args: Parameters<NonNullable<SandboxProvider["resolveCommandCwd"]>>) {
    return (await this.owner(args[0], args[2])).resolveCommandCwd?.(...args) ?? null;
  }
  async pageBrowser(...args: Parameters<NonNullable<SandboxProvider["pageBrowser"]>>) {
    const provider = await this.owner(args[0], args[2]);
    if (!provider.pageBrowser) throw new Error("Not available on this computer");
    return provider.pageBrowser(...args);
  }
}
