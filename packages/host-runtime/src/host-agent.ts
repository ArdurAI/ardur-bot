import { createHash, randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  AgentRunRequest,
  AgentRuntime,
  ComputerRef,
} from "@ardurbot/adapter-kit";
import { CommandRefusalError, IDE_FILE_BYTES } from "@ardurbot/contracts";
import type {
  HostFrame,
  HostHealth,
  HostMcpRegistration,
  HostRequest,
} from "@ardurbot/contracts/host-bridge";
import {
  HOST_FILE_BYTES,
  HOST_IN_FLIGHT,
  HOST_TOTAL_BYTES,
  HOST_WINDOW,
  HostRequestSchema,
  HostRuntimeEventSchema,
  negotiateHostHealth,
} from "@ardurbot/contracts/host-bridge";
import type { RuntimeAvailability } from "@ardurbot/contracts/runtime-pins";
import { normalizedThinkingLevel, RuntimePinError } from "@ardurbot/contracts/runtime-pins";
import { BoardRunner } from "./board/runner.js";
import type { HostWire } from "./bridge-wire.js";
import { hostLostProblem, importProblem } from "./bridge-wire.js";
import { DesktopSandboxProvider } from "./desktop-sandbox.js";
import { hostCapacity } from "./fleet/capacity.js";
import { discoverFleet } from "./fleet/discovery.js";
import { engineFailureReason } from "./fleet/probe.js";
import { systemFleetProcess } from "./fleet/process.js";
import { FleetService } from "./fleet/service.js";
import {
  getHostEnvironment,
  inspectHostEnvironment,
  setHostCommandGuard,
} from "./host-environment.js";
import {
  containerEngineGuard,
  type HostGuardrailConfig,
  loopbackPortOf,
} from "./host-guardrails.js";
import { inspectHostIntegrations } from "./host-integrations.js";
import { HostMcpServers } from "./host-mcp.js";
import { confinedHostCwd } from "./host-policy.js";
import type { GuardedHostTerminalFactory } from "./host-terminal.js";
import { HostTerminalProvider } from "./host-terminal.js";
import type { LocalImportScanner } from "./import/scanner.js";
import { createLocalImportScanner, LocalImportRescanError } from "./import/scanner.js";
import { AntigravityRuntime, probeAntigravity } from "./runtimes/antigravity-runtime.js";
import { ClaudeCodeRuntime, probeClaude } from "./runtimes/claude-code-runtime.js";
import { CodexAppServerRuntime, probeCodex } from "./runtimes/codex-app-server-runtime.js";
import {
  HERMES_MANAGED_PROFILE_IDENTITY,
  validateCompiledHermesProfile,
} from "./runtimes/hermes-config.js";
import {
  buildHermesRuntime,
  HERMES_SOURCE_PIN,
  hermesInstallCandidate,
  probeHermesInstall,
  resolveHermesLauncherAsset,
} from "./runtimes/hermes-install.js";
import { startHermesProviderRelay } from "./runtimes/hermes-provider-relay.js";
import type { HermesRuntime } from "./runtimes/hermes-runtime.js";
import type { NativeSpawn } from "./runtimes/native-process.js";
import { guardNativeSpawn, sessionSpawnFor, spawnNative } from "./runtimes/native-process.js";

type Active = {
  abort: AbortController;
  seq: number;
  ack: number;
  bytes: number;
  wake?: () => void;
  callbacks: Map<string, { resolve(value: unknown): void; reject(error: Error): void }>;
};
export class HostAgent {
  private active = new Map<string, Active>();
  private seen = new Set<string>();
  private sandbox: DesktopSandboxProvider;
  private roots: string[] = [];
  private fleet: FleetService;
  private importer?: LocalImportScanner;
  private readonly mcp: HostMcpServers;
  private readonly guard: HostGuardrailConfig;
  private readonly terminal?: HostTerminalProvider;
  private readonly runtimes: Partial<
    Record<"claude-code" | "codex-app-server" | "antigravity" | "hermes", AgentRuntime>
  >;
  refreshMcp?: () => Promise<void>;
  private acceptedHealth?: string;
  setAcceptedHealth(advertisement?: string) {
    this.acceptedHealth = advertisement;
  }
  constructor(
    private readonly config: {
      token?: string;
      root: string;
      hostRoots: string[];
      mcpServers?: HostMcpRegistration[];
      /** Control-plane paths and loopback ports host work must never touch. */
      guardPaths?: string[];
      guardPorts?: number[];
      apiUrl?: string;
    },
    private readonly wire: HostWire,
    runtimes?: Partial<
      Record<"claude-code" | "codex-app-server" | "antigravity" | "hermes", AgentRuntime>
    >,
    terminalFactory?: GuardedHostTerminalFactory,
  ) {
    this.fleet = new FleetService(config.root, config.token ?? randomUUID());
    const engine = containerEngineGuard();
    this.guard = {
      paths: config.guardPaths ?? [],
      ports: [
        ...new Set(
          [...(config.guardPorts ?? []), ...engine.ports, loopbackPortOf(config.apiUrl)].filter(
            (port): port is number => port !== undefined,
          ),
        ),
      ],
      sockets: engine.sockets,
    };
    // Probes that do not take this agent's spawn (login shell, tool inventory)
    // use the same deny list. Set before initialize(), which captures the shell.
    setHostCommandGuard(this.guard);
    this.mcp = new HostMcpServers(config.mcpServers, this.guard);
    const start: NativeSpawn = guardNativeSpawn(spawnNative, this.guard);
    this.runtimes = runtimes ?? {
      "claude-code": new ClaudeCodeRuntime(start),
      "codex-app-server": new CodexAppServerRuntime(
        sessionSpawnFor("codex-app-server", this.guard),
        this.guard,
      ),
      antigravity: new AntigravityRuntime(start),
    };
    this.sandbox = new DesktopSandboxProvider({
      root: config.root,
      hostRoots: config.hostRoots,
      restricted: true,
      guard: this.guard,
    });
    if (terminalFactory)
      this.terminal = new HostTerminalProvider({
        factory: terminalFactory,
        guard: this.guard,
        environment: async () => (await getHostEnvironment()).env,
        generation: (computer) => `host:${computer.botId}`,
      });
  }
  async initialize() {
    await getHostEnvironment();
    await mkdir(this.config.root, { recursive: true, mode: 0o700 });
    this.roots = await Promise.all(this.config.hostRoots.map((root) => realpath(root)));
  }
  async configureMcp(registrations: HostMcpRegistration[]) {
    await this.mcp.replace(
      registrations.map((entry) => ({
        ...entry,
        cwd: entry.cwd === "." ? this.config.root : entry.cwd,
      })),
    );
  }
  async health(refreshSignIn = false): Promise<HostHealth> {
    const cwd = await confinedHostCwd(this.config.root, [this.config.root]);
    const start: NativeSpawn = guardNativeSpawn(
      (binary, args) => spawnNative(binary, args, cwd),
      this.guard,
    );
    const [claude, codex, antigravity, environment, integrations] = await Promise.all([
      probeClaude(start),
      probeCodex(start),
      probeAntigravity(start, undefined, refreshSignIn),
      inspectHostEnvironment(getHostEnvironment(), false),
      inspectHostIntegrations(),
    ]);
    let hermes: RuntimeAvailability = {
      runtimeKind: "hermes",
      available: false,
      models: [],
      reason:
        process.platform === "win32"
          ? "Hermes is unavailable on Windows."
          : "Hermes is not installed on this computer.",
      reasonId: process.platform === "win32" ? "platform-unsupported" : "install-missing",
    };
    const hermesInstall = hermesInstallCandidate(
      this.config.root,
      process.env.ARDUR_HERMES_INSTALL,
    );
    if (process.platform !== "win32" && hermesInstall) {
      try {
        probeHermesInstall(hermesInstall);
        hermes = { runtimeKind: "hermes", available: true, version: HERMES_SOURCE_PIN, models: [] };
      } catch {
        hermes = {
          ...hermes,
          reasonId: "install-invalid",
        };
      }
    }
    let profileAvailable = false;
    try {
      resolveHermesLauncherAsset(process.argv[1] ?? "", import.meta.url);
      profileAvailable = true;
    } catch {
      // A partial installation must not advertise the managed profile.
    }
    return {
      capabilities: {
        ...(this.terminal ? { hostTerminal: { generation: this.terminal.hostGeneration } } : {}),
        providerRelay: 1,
        ...(profileAvailable
          ? {
              hermesConfigurationProfile: HERMES_MANAGED_PROFILE_IDENTITY.profile,
              hermesLauncherGeneration: 1 as const,
            }
          : {}),
      },
      platform: process.platform as HostHealth["platform"],
      name: hostname().slice(0, 80),
      roots: this.roots,
      load: this.active.size,
      claude,
      codex,
      antigravity,
      hermes,
      environment,
      capacity: await hostCapacity(),
      integrations,
    };
  }
  async receive(frame: HostFrame) {
    if (frame.type === "request") {
      const request = HostRequestSchema.parse(frame);
      if (this.active.size >= HOST_IN_FLIGHT || this.seen.has(frame.id)) {
        await this.wire.send({
          v: 1,
          type: "end",
          id: frame.id,
          problem: hostLostProblem(frame, "Host service is busy."),
        });
        return;
      }
      if (this.seen.size >= 100_000) {
        this.close();
        this.wire.close();
        return;
      }
      this.seen.add(frame.id);
      const state: Active = {
        abort: new AbortController(),
        seq: -1,
        ack: -1,
        bytes: 0,
        callbacks: new Map(),
      };
      this.active.set(frame.id, state);
      void this.execute(request, state);
      return;
    }
    if (!("id" in frame)) throw new Error("Unexpected host request.");
    const state = this.active.get(frame.id);
    if (!state) return;
    if (frame.type === "cancel") {
      state.abort.abort();
      state.wake?.();
      return;
    }
    if (frame.type === "ack") {
      if (frame.seq <= state.ack || frame.seq > state.seq)
        throw new Error("Invalid host acknowledgement.");
      state.ack = frame.seq;
      state.wake?.();
      return;
    }
    if (frame.type === "reply") {
      const callback = state.callbacks.get(frame.callId);
      if (!callback) throw new Error("Unknown host callback.");
      state.callbacks.delete(frame.callId);
      if (frame.failed) callback.reject(new Error("Worker rejected the runtime callback."));
      else callback.resolve(frame.value);
      return;
    }
    throw new Error("Unexpected host request.");
  }
  async close() {
    void this.fleet.close();
    void this.mcp.close();
    for (const state of this.active.values()) {
      state.abort.abort();
      state.wake?.();
      for (const callback of state.callbacks.values())
        callback.reject(new Error("Host connection closed."));
      state.callbacks.clear();
    }
    await this.terminal?.closeAll();
  }
  private async execute(request: HostRequest, state: Active) {
    const timeout = setTimeout(() => {
      state.abort.abort();
      state.wake?.();
    }, 15 * 60_000);
    timeout.unref?.();
    const context: AdapterContext = {
      ...request.scope,
      operationId: request.id,
      traceId: request.id,
      signal: state.abort.signal,
    };
    const send = async (
      channel: "stdout" | "stderr" | "exit" | "event" | "file" | "result",
      data: unknown,
    ) => {
      while (state.seq - state.ack >= HOST_WINDOW && !state.abort.signal.aborted)
        await new Promise<void>((resolve) => {
          state.wake = resolve;
        });
      state.abort.signal.throwIfAborted();
      state.bytes += Buffer.byteLength(JSON.stringify(data));
      if (state.bytes > HOST_TOTAL_BYTES) throw new Error("Host output limit reached.");
      await this.wire.send({
        v: 1,
        type: "stream",
        id: request.id,
        seq: ++state.seq,
        channel,
        data,
      });
    };
    try {
      const op = request.operation;
      if (op.op === "computer.remote.kubeconfig") {
        const result = await systemFleetProcess.run(
          "kubectl",
          [
            ...(op.path ? ["--kubeconfig", op.path] : []),
            "--context",
            op.context,
            "config",
            "view",
            "--flatten",
            "--raw",
            "--minify",
            "--output=json",
          ],
          context.signal,
          undefined,
          128 * 1024,
        );
        if (result.code !== 0) throw new Error("Kubernetes context is unavailable.");
        await send("result", result.stdout.toString());
      } else if (op.op === "computer.remote.discover") {
        await send("result", await discoverFleet());
      } else if (op.op === "computer.remote.secret") {
        await send("result", await this.fleet.importSecret(op, context));
      } else if (op.op === "computer.remote.secret.delete") {
        await send("result", await this.fleet.deleteSecret(op.secretId));
      } else if (op.op === "computer.remote.call") {
        await this.fleet.call(op, context, send);
      } else if (op.op === "host.health") {
        await send(
          "result",
          negotiateHostHealth(await this.health(op.refreshSignIn), this.acceptedHealth),
        );
      } else if (op.op === "board.run") {
        const result = await new BoardRunner({
          root: this.config.root,
          hostRoots: this.roots,
          guard: this.guard,
        }).run(op.request, request.scope.spaceId, state.abort.signal);
        if (result.ok && result.stdout) {
          for (let offset = 0; offset < result.stdout.length; offset += 24 * 1024)
            await send("stdout", result.stdout.slice(offset, offset + 24 * 1024));
          await send("result", { ...result, stdout: undefined });
        } else await send("result", result);
      } else if (op.op === "import.scan" || op.op === "import.read") {
        this.importer ??= await createLocalImportScanner(this.roots);
        let result: unknown;
        if (op.op === "import.scan") result = await this.importer.scan(op.roots);
        else
          try {
            result = this.importer.read(op.scanId, op.itemId);
          } catch (error) {
            // A stale scan or an unimportable item is answered, never treated as a lost host.
            throw new RuntimePinError(
              importProblem(
                error instanceof LocalImportRescanError
                  ? "local-import-rescan"
                  : "local-import-item",
                error instanceof Error ? error.message : "This item is not available for import.",
              ),
            );
          }
        // Manifests can span frames; each frame and the complete request retain bridge bounds.
        const json = JSON.stringify(result);
        for (let offset = 0; offset < json.length; offset += 24 * 1024)
          await send("result", json.slice(offset, offset + 24 * 1024));
      } else if ("serverId" in op) {
        if (!this.mcp.has(op.serverId, op.revision)) await this.refreshMcp?.();
        await send("result", await this.mcp.execute(op, request.scope, state.abort.signal));
      } else {
        // Never accept providerRef or a computer home from the wire. The service owns this mapping.
        const computerKey = createHash("sha256")
          .update(request.scope.spaceId)
          .update("\0")
          .update(op.homeKey)
          .digest("hex");
        const computer = await this.sandbox.provision(
          { botId: computerKey, homePath: "" },
          context,
        );
        await confinedHostCwd(computer.providerRef, [this.config.root]);
        if (op.op === "computer.terminal") {
          if (!this.terminal) throw new Error("Terminal is not available on this computer.");
          await this.terminal.call({ ...computer, botId: op.homeKey }, op.action, context, send);
        } else if (op.op === "computer.files.export") {
          const pending = [""];
          let count = 0;
          while (pending.length) {
            for (const file of await this.sandbox.listFiles(computer, pending.pop()!, context)) {
              if (++count > 10000) throw new Error("Host checkpoint exceeds limit.");
              if (file.kind === "dir") pending.push(file.path);
              else {
                const content = await this.sandbox.readFile(computer, file.path, context, {
                  maxBytes: HOST_FILE_BYTES,
                });
                await send("file", {
                  path: file.path,
                  content: Buffer.from(content).toString("base64"),
                  executable: file.executable,
                });
              }
            }
          }
        } else if (op.op === "computer.environment") {
          await send("result", await inspectHostEnvironment());
        } else if (op.op === "computer.exec") {
          if (op.cwd?.split(/[/\\]/u).includes(".."))
            throw new Error("Path escapes registered folders.");
          for await (const event of this.sandbox.execute(computer, op, context))
            await send(event.type, event.type === "exit" ? event.code : event.data);
        } else if (op.op === "computer.files.read") {
          const target = this.fileTarget(computer, op.path);
          const bytes = await this.sandbox.readFile(target.computer, target.path, context, {
            maxBytes: Math.min(
              op.maxBytes ?? HOST_FILE_BYTES,
              op.editor ? IDE_FILE_BYTES + 1 : HOST_FILE_BYTES,
            ),
            preview: op.editor === true,
          });
          for (let offset = 0; offset < bytes.length; offset += 32 * 1024)
            await send(
              "file",
              Buffer.from(bytes.subarray(offset, offset + 32 * 1024)).toString("base64"),
            );
        } else if (op.op === "computer.files.write") {
          const content = Buffer.from(op.content, "base64");
          if (content.byteLength > (op.editor ? IDE_FILE_BYTES : HOST_FILE_BYTES))
            throw new Error("Host file too large.");
          const target = this.fileTarget(computer, op.path);
          await this.sandbox.writeFile(target.computer, {
            path: target.path,
            content,
            executable: op.executable,
          });
        } else if (op.op === "computer.files.list") {
          const target = this.fileTarget(computer, op.path);
          const files = await this.sandbox.listFiles(target.computer, target.path, context);
          if (files.length > 2048) throw new Error("Host directory too large.");
          await send(
            "result",
            path.isAbsolute(op.path)
              ? files.map((file) => ({
                  ...file,
                  path: path.join(target.computer.providerRef, file.path),
                }))
              : files,
          );
        } else if (op.op === "computer.lifecycle") {
          if (op.action === "destroy" || op.action === "sleep")
            await this.terminal?.revoke(computer, "*", context);
          if (op.action === "destroy") await this.sandbox.destroy(computer, context);
          else if (op.action === "sleep") await this.sandbox.stop(computer, context);
          else if (op.action === "cwd")
            await send("result", await this.sandbox.resolveCommandCwd(computer, op.cwd, context));
          else if (op.action === "snapshot")
            await send("result", await this.sandbox.snapshot(computer, context));
          else {
            await this.sandbox.prepare(computer, context);
            await send("result", { ...computer, botId: op.homeKey });
          }
        } else await this.turn(request, state, computer, context, send);
      }
      state.abort.signal.throwIfAborted();
      await this.wire.send({ v: 1, type: "end", id: request.id });
    } catch (error) {
      const remote =
        request.operation.op === "computer.remote.call" ? request.operation.action : null;
      const engineReason = remote ? engineFailureReason(error) : null;
      if (engineReason && remote?.type === "test") {
        await send("result", { error: "engine-probe-failed", reason: engineReason });
        await this.wire.send({ v: 1, type: "end", id: request.id });
        return;
      }
      try {
        await this.wire.send({
          v: 1,
          type: "end",
          id: request.id,
          problem:
            error instanceof RuntimePinError
              ? error.problem
              : error instanceof CommandRefusalError
                ? { ...hostLostProblem(request, error.message), refusalId: error.refusalId }
                : {
                    ...hostLostProblem(
                      request,
                      "Host operation could not finish — check registered folders and the runtime.",
                    ),
                    ...(engineReason ? { engineReason } : {}),
                  },
        });
      } catch {
        // A malformed or oversized operation error must not disconnect other host operations.
        await this.wire
          .send({
            v: 1,
            type: "end",
            id: request.id,
            problem: hostLostProblem(request, "Host operation could not finish."),
          })
          .catch(() => undefined);
      }
    } finally {
      clearTimeout(timeout);
      state.abort.abort();
      state.wake?.();
      for (const cb of state.callbacks.values()) cb.reject(new Error("Host operation ended."));
      this.active.delete(request.id);
    }
  }
  private fileTarget(computer: ComputerRef, requested: string) {
    if (requested.includes("\0") || requested.split(/[/\\]/u).includes(".."))
      throw new CommandRefusalError("file-location");
    if (!path.isAbsolute(requested)) return { computer, path: requested === "." ? "" : requested };
    const root = [computer.providerRef, ...this.roots].find((root) => {
      const relative = path.relative(root, requested);
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    });
    if (!root) throw new CommandRefusalError("file-location");
    const key = `folder-${createHash("sha256").update(root).digest("hex")}`;
    // Only locally registered roots can create these provider references. The provider
    // resolves symlinks again at file-open time and uses its existing contained writer.
    return {
      computer: { ...computer, id: key, botId: key, providerRef: root },
      path: path.relative(root, requested),
    };
  }
  private async turn(
    request: HostRequest,
    state: Active,
    computer: ComputerRef,
    context: AdapterContext,
    send: (channel: "event", data: unknown) => Promise<void>,
  ) {
    if (request.operation.op !== "runtime.turn") return;
    const turn = request.operation.request;
    if (turn.runId !== request.scope.runId || turn.botId !== request.scope.botId)
      throw new Error("Runtime scope mismatch.");
    const kind = turn.model.runtimePin.runtimeKind;
    if (
      turn.model.provider !== turn.model.runtimePin.provider ||
      turn.model.id !== turn.model.runtimePin.modelId ||
      (kind === "hermes"
        ? normalizedThinkingLevel(turn.model.thinkingLevel) !==
          normalizedThinkingLevel(turn.model.runtimePin.effort)
        : turn.model.thinkingLevel !== turn.model.runtimePin.effort)
    )
      throw new Error("Runtime pin mismatch.");
    if (kind === "pi") throw new Error("Runtime is not a host runtime.");
    if ((kind === "hermes") !== Boolean(turn.providerBroker))
      throw new Error("Provider grant does not match the runtime.");
    if (turn.executionEnvelope && kind !== "hermes")
      throw new Error("Runtime configuration does not match the runtime.");
    const profile = turn.executionEnvelope
      ? validateCompiledHermesProfile(turn.executionEnvelope, {
          id: turn.model.id,
          contextWindow: turn.model.contextWindow ?? 0,
          maxTokens: turn.model.maxTokens ?? 0,
          reasoning: turn.model.reasoning === true,
          acceptsImages: turn.model.acceptsImages === true,
          thinkingLevel: turn.model.thinkingLevel ?? "off",
        })
      : undefined;
    if (
      profile &&
      (turn.model.runtimePin.runtimeConfig !== undefined ||
        profile.envelope.runtimeConfigHash !== turn.model.runtimePin.runtimeConfigHash)
    )
      throw new Error("Runtime pin configuration does not match the manifest.");
    let profileAcknowledged = !profile;
    const callback = async (
      method:
        | "authorizeTool"
        | "executeTool"
        | "onToolCompleted"
        | "onRuntimeInfo"
        | "acknowledgeInput"
        | "claimSteering"
        | "saveCheckpoint"
        | "provider.open"
        | "provider.read"
        | "provider.cancel",
      args: unknown[],
    ) => {
      state.abort.signal.throwIfAborted();
      if (
        !profileAcknowledged &&
        [
          "provider.open",
          "provider.read",
          "executeTool",
          "authorizeTool",
          "onToolCompleted",
        ].includes(method)
      )
        throw new Error("Hermes configuration is not acknowledged.");
      if (state.callbacks.size >= HOST_WINDOW) throw new Error("Too many runtime callbacks.");
      const callId = randomUUID();
      return new Promise<unknown>((resolve, reject) => {
        const abort = () => {
          state.callbacks.delete(callId);
          reject(new Error("Host operation cancelled."));
        };
        state.abort.signal.addEventListener("abort", abort, { once: true });
        state.callbacks.set(callId, {
          resolve: (value) => {
            state.abort.signal.removeEventListener("abort", abort);
            resolve(value);
          },
          reject: (error) => {
            state.abort.signal.removeEventListener("abort", abort);
            reject(error);
          },
        });
        void this.wire
          .send({ v: 1, type: "callback", id: request.id, callId, method, args })
          .catch(abort);
      });
    };
    const nativeCwd = await confinedHostCwd(turn.nativeCwd ?? computer.providerRef, [
      computer.providerRef,
      ...this.roots,
    ]);
    let hermes: HermesRuntime | undefined;
    const relay = turn.providerBroker
      ? await startHermesProviderRelay(
          turn.providerBroker,
          (method, args) => callback(method, args),
          (failure) => {
            void hermes?.fail(turn.runId, failure).catch(() => {});
          },
        )
      : undefined;
    const local: AgentRunRequest = {
      ...turn,
      nativeCwd,
      model: {
        ...turn.model,
        runtimePin: turn.model.runtimePin as AgentRunRequest["model"]["runtimePin"],
        ...(relay ? { baseUrl: relay.url, apiKey: turn.providerBroker!.token } : {}),
      },
      tools: turn.tools as AgentRunRequest["tools"],
      currentTurnImages: turn.currentTurnImages?.map((image) => ({
        ...image,
        data: Buffer.from(image.data, "base64"),
      })),
      authorizeTool: async (name) =>
        (await callback("authorizeTool", [name])) as Awaited<
          ReturnType<NonNullable<AgentRunRequest["authorizeTool"]>>
        >,
      executeTool: (name, args, executionId) => callback("executeTool", [name, args, executionId]),
      onToolCompleted: async (result) => {
        await callback("onToolCompleted", [
          { ...result, error: result.error ? "Tool failed." : undefined },
        ]);
      },
      onRuntimeInfo: async (info) => {
        await callback("onRuntimeInfo", [info]);
      },
      acknowledgeInput: async (input) => {
        await callback("acknowledgeInput", [input]);
      },
      saveCheckpoint: async (state, usage) =>
        (await callback("saveCheckpoint", [state, usage])) === true,
      claimSteering: async (seen) =>
        (await callback("claimSteering", [seen])) as Awaited<
          ReturnType<NonNullable<AgentRunRequest["claimSteering"]>>
        >,
    };
    try {
      let runtime = this.runtimes[kind];
      if (kind === "hermes") {
        if (!relay) throw new Error("Pinned Hermes install is unavailable.");
        const runtimeInstance = await buildHermesRuntime({
          hostRoot: this.config.root,
          explicitInstall: process.env.ARDUR_HERMES_INSTALL,
          bundleFile: process.argv[1] ?? "",
          moduleUrl: import.meta.url,
          guard: this.guard,
          executionEnvelope: profile?.envelope,
          onProfileAcknowledged: () => {
            profileAcknowledged = true;
          },
          onTurnFinished: () => relay.close(),
        });
        if (!runtimeInstance) throw new Error("Pinned Hermes install is unavailable.");
        hermes = runtimeInstance;
        runtime = hermes;
      }
      if (!runtime) throw new Error("Host runtime is unavailable.");
      for await (const event of runtime.run(local, context))
        await send("event", HostRuntimeEventSchema.parse(event));
    } finally {
      relay?.close();
    }
  }
}
