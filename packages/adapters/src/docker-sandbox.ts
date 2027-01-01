import path from "node:path";
import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerInput,
  ComputerObservation,
  ComputerRef,
  ControlLeaseRef,
  GitChangesResult,
  PageBrowserCommand,
  PageBrowserResult,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
} from "@ardurbot/adapter-kit";
import { GIT_OBSERVATION_TEXT_SIDE_BYTES } from "@ardurbot/adapter-kit";
import {
  COMPUTER_IMAGE_DOWNLOAD_FAILED_CODE,
  ComputerEngineUnavailableError,
  ComputerEngineUnavailableSchema,
  ComputerImageDownloadError,
  ComputerWorkspaceSaveError,
  currentComputerLimits,
  isComputerImageDownloadReason,
  profileCommandError,
} from "@ardurbot/contracts";
import { CapacitySnapshotSchema, unknownCapacity } from "@ardurbot/contracts/fleet";
import { boundedSandboxCommandTimeoutMs, resolveSupervisorToken } from "@ardurbot/core";
import { secretEnvironment } from "@ardurbot/core/node/service-secrets";
import { cachedCapacity } from "@ardurbot/host-runtime/fleet/capacity";
import {
  shouldSkipPortableWorkspaceFile,
  shouldSkipPortableWorkspaceFolder,
} from "@ardurbot/host-runtime/fleet/portable-files";
import { outgoingCorrelationHeaders } from "@ardurbot/logging";
import {
  boundedComputerActions,
  clampRounded,
  computerObservation,
  normalizeWorkspacePath,
} from "./computer-support.js";
import { PORTABLE_FILE_BYTES } from "./computer-workspace.js";
import {
  type ContainerCommandRunner,
  decodeContainerExecOutput,
  observeContainerGitChanges,
} from "./container-git.js";
import { DockerTerminal } from "./docker-terminal.js";
import { readBodyCapped, withAbort } from "./web-ssrf.js";

export const MAX_SANDBOX_ERROR_RESPONSE_BYTES = 8 * 1024;
export const MAX_SANDBOX_SUCCESS_RESPONSE_BYTES = 16 * 1024 * 1024;
export const SCREEN_RELEASE_TIMEOUT_MS = 8_000;
const SANDBOX_ERROR_RESPONSE_TIMEOUT_MS = 1_000;
const SANDBOX_SUCCESS_RESPONSE_TIMEOUT_MS = 30_000;

async function safeBody(res: Response, signal?: AbortSignal): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_SANDBOX_ERROR_RESPONSE_BYTES) {
    cancelResponseBody(res);
    return "";
  }
  try {
    const readSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(SANDBOX_ERROR_RESPONSE_TIMEOUT_MS)])
      : AbortSignal.timeout(SANDBOX_ERROR_RESPONSE_TIMEOUT_MS);
    const bytes = await readBodyCapped(res, MAX_SANDBOX_ERROR_RESPONSE_BYTES, readSignal);
    return new TextDecoder().decode(bytes).slice(0, 200);
  } catch {
    return "";
  }
}

function cancelResponseBody(res: Response): void {
  try {
    void Promise.resolve(res.body?.cancel()).catch(() => undefined);
  } catch {
    // Error diagnostics are best-effort and must not delay the operation failure.
  }
}

async function readSandboxJson<T>(
  res: Response,
  signal: AbortSignal,
  maxBytes = MAX_SANDBOX_SUCCESS_RESPONSE_BYTES,
): Promise<T> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelResponseBody(res);
    throw new Error(`sandbox response exceeds ${maxBytes} bytes`);
  }
  const readSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(SANDBOX_SUCCESS_RESPONSE_TIMEOUT_MS),
  ]);
  let bytes: Uint8Array;
  try {
    bytes = await readBodyCapped(res, maxBytes, readSignal);
  } catch (error) {
    if (error instanceof Error && error.message === "Response is too large") {
      throw new Error(`sandbox response exceeds ${maxBytes} bytes`, { cause: error });
    }
    throw error;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

async function readImageProgressStream<T>(res: Response, context: AdapterContext): Promise<T> {
  if (!res.body) throw new Error("Computer provisioning returned no response.");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let result: T | undefined;
  const consume = async (line: string) => {
    const frame = JSON.parse(line) as {
      type: "progress" | "result" | "error";
      percent?: number | null;
      value?: T;
      error?: string;
      code?: string;
      reason?: unknown;
    };
    if (frame.type === "progress") {
      await context.onComputerImageProgress?.(frame.percent ?? null);
    } else if (frame.type === "error") {
      if (frame.code === COMPUTER_IMAGE_DOWNLOAD_FAILED_CODE) {
        if (!isComputerImageDownloadReason(frame.reason)) {
          throw new Error("Computer provisioning returned an invalid image download reason.");
        }
        throw new ComputerImageDownloadError(frame.reason);
      }
      throw new Error(frame.error ?? "Computer provisioning failed.");
    } else if (frame.type === "result") {
      result = frame.value;
    }
  };
  try {
    while (true) {
      context.signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line) await consume(line);
        newline = pending.indexOf("\n");
      }
      if (pending.length > 64 * 1024)
        throw new Error("Computer provisioning response is too large.");
    }
    if (pending.trim() || result === undefined)
      throw new Error("Computer provisioning ended unexpectedly.");
    return result;
  } finally {
    reader.releaseLock();
  }
}

function encodedFileResponseLimit(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return MAX_SANDBOX_SUCCESS_RESPONSE_BYTES;
  // An explicit file limit is already the caller's memory-safety contract.
  // Account for base64 expansion plus the small JSON envelope without applying
  // the generic response cap, which would reject valid files above ~12 MiB.
  return Math.ceil(maxBytes / 3) * 4 + 1024;
}

/** JSON-escaped command output, both streams, plus a small envelope. */
function gitExecResponseLimit(maxBytes: number): number {
  return Math.min(MAX_SANDBOX_SUCCESS_RESPONSE_BYTES, maxBytes * 12 + 8192);
}

/** Named so the API's isSandboxGoneError recognizes it and clears the dead computer row. */
function sandboxGoneError(computer: ComputerRef): Error {
  return Object.assign(new Error(`sandbox ${computer.id} is not running`), {
    name: "SandboxNotFoundError",
  });
}

export class DockerSandboxProvider implements SandboxProvider {
  private readonly supervisorToken: string;
  readonly terminal: DockerTerminal;

  constructor(
    private readonly supervisorUrl: string,
    supervisorToken?: string,
    private readonly engine?: { socket?: string; name: "docker" | "podman" },
  ) {
    this.supervisorToken = supervisorToken ?? resolveSupervisorToken(secretEnvironment());
    this.terminal = new DockerTerminal(supervisorUrl, (context, botId) =>
      this.headers(context, botId),
    );
  }

  readonly capacity = cachedCapacity(async () => {
    const result = await this.engineInfo({
      operationId: "capacity",
      traceId: "capacity",
      userId: "capacity",
      spaceId: "capacity",
      signal: AbortSignal.timeout(8000),
    });
    return result.capacity ? CapacitySnapshotSchema.parse(result.capacity) : unknownCapacity();
  });

  describe() {
    return {
      id: "docker",
      kind: "docker" as const,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: true,
        interactiveTerminal: true,
        snapshots: true,
        takeover: true,
        persistentHome: true,
        multiScreen: true,
      },
    };
  }

  private url(path: string) {
    return `${this.supervisorUrl.replace(/\/$/, "")}${path}`;
  }

  async appliedLimits(computer: ComputerRef, context: AdapterContext) {
    const res = await fetch(this.url(`/computers/${encodeURIComponent(computer.id)}`), {
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    if (!res.ok) {
      cancelResponseBody(res);
      return null;
    }
    const observed = await readSandboxJson<{ running?: boolean; appliedLimits?: unknown }>(
      res,
      context.signal,
      4096,
    );
    return observed.running ? currentComputerLimits(observed.appliedLimits) : null;
  }

  private headers(context: AdapterContext, botId?: string) {
    return {
      authorization: `Bearer ${this.supervisorToken}`,
      ...(this.engine?.socket ? { "x-ardurbot-engine-socket": this.engine.socket } : {}),
      ...(this.engine ? { "x-ardurbot-engine": this.engine.name } : {}),
      "x-ardurbot-space-id": context.spaceId,
      ...outgoingCorrelationHeaders(),
      ...(botId ? { "x-ardurbot-bot-id": botId } : {}),
      ...(context.botId ? { "x-ardurbot-screen-id": context.botId } : {}),
      ...(context.screenLeaseId ? { "x-ardurbot-screen-lease-id": context.screenLeaseId } : {}),
      ...(context.cancelRunWork ? { "x-ardurbot-cancel-run-work": "1" } : {}),
    };
  }

  async engineInfo(context: AdapterContext) {
    const res = await fetch(this.url("/computers/engine"), {
      headers: this.headers(context),
      signal: context.signal,
    });
    if (!res.ok) {
      const body = await safeBody(res, context.signal);
      let failure: unknown;
      try {
        failure = JSON.parse(body);
      } catch {
        /* Only structured engine failures are safe to show. */
      }
      const parsed = ComputerEngineUnavailableSchema.safeParse(failure);
      if (parsed.success) throw new ComputerEngineUnavailableError(parsed.data);
      throw new Error("Computer engine is unavailable.");
    }
    return readSandboxJson<{
      name: "docker" | "podman";
      id?: string;
      rootless: boolean;
      version?: string;
      os?: string;
      capacity?: unknown;
    }>(res, context.signal);
  }

  async supportsNetworkEgress() {
    return true;
  }

  /** Downloads a missing image now, so a failed download cannot cost the bot its computer. */
  async canProvision(
    request: Parameters<NonNullable<SandboxProvider["canProvision"]>>[0],
    context: AdapterContext,
  ) {
    const res = await fetch(this.url("/computers/image"), {
      method: "POST",
      headers: {
        ...this.headers(context),
        "content-type": "application/json",
        accept: "application/x-ndjson",
      },
      body: JSON.stringify({ imageProfile: request.imageProfile ?? "base" }),
      signal: context.signal,
    });
    if (res.status === 404) {
      // A supervisor from an earlier version cannot be asked.
      cancelResponseBody(res);
      return true;
    }
    if (!res.ok) {
      cancelResponseBody(res);
      throw new Error("Computer engine is unavailable.");
    }
    return (await readImageProgressStream<{ ready: boolean }>(res, context)).ready;
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      imageProfile?: "base" | "developer";
      connectionId?: string | null;
      networkEgress?: boolean;
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const res = await fetch(this.url("/computers"), {
      method: "POST",
      headers: {
        ...this.headers(context, request.botId),
        "content-type": "application/json",
        accept: "application/x-ndjson",
      },
      body: JSON.stringify({
        networkEgress: request.networkEgress ?? true,
        imageProfile: request.imageProfile ?? "base",
        botId: request.botId,
        homePath: request.homePath,
        spaceId: context.spaceId,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      // Match team-screen style: regex on safeBody (already ≤200 chars), not JSON.parse.
      const limitError = detail.match(/Computer limit reached for space \(max: \d+\)/i)?.[0];
      if (res.status === 429 && limitError) {
        throw new Error(limitError);
      }
      throw new Error(`sandbox provision failed: ${res.status} ${detail}`.trim());
    }
    const body = res.headers.get("content-type")?.includes("application/x-ndjson")
      ? await readImageProgressStream<{ id: string; resumed?: boolean }>(res, context)
      : await readSandboxJson<{ id: string; resumed?: boolean }>(res, context.signal);
    if (!body.id) throw new Error("Computer provisioning ended unexpectedly.");
    return {
      networkEgress: request.networkEgress ?? true,
      imageProfile: request.imageProfile ?? "base",
      connectionId: request.connectionId,
      id: body.id,
      botId: request.botId,
      kind: "docker",
      providerRef: body.id,
      fresh: body.resumed !== true,
    };
  }

  async prepare(_computer: ComputerRef, _context: AdapterContext): Promise<void> {}

  async resolveCommandCwd(
    _computer: ComputerRef,
    cwd: string | undefined,
    _context: AdapterContext,
  ): Promise<string | null> {
    return dockerCwd(cwd);
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const res = await fetch(this.url(`/computers/${computer.id}/exec`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        ...request,
        cwd: dockerCwd(request.cwd),
        timeoutMs: boundedSandboxCommandTimeoutMs(request.timeoutMs),
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      yield { type: "stderr", data: `exec failed: ${res.status}` };
      yield { type: "exit", code: 1 };
      return;
    }
    const body = await readSandboxJson<{ stdout: string; stderr: string; code: number }>(
      res,
      context.signal,
    );
    if (body.stdout) yield { type: "stdout", data: body.stdout };
    if (body.stderr)
      yield {
        type: "stderr",
        data: profileCommandError(
          computer.imageProfile ?? "base",
          request.argv,
          body.stderr,
          body.code,
        ),
      };
    yield { type: "exit", code: body.code };
  }

  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    const res = await fetch(this.url(`/computers/${computer.id}/browser`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify(request),
      redirect: "error",
      signal: context.signal,
    });
    if (!res.ok) throw new Error(`page browser failed: ${res.status}`);
    return readSandboxJson<PageBrowserResult>(res, context.signal, 512 * 1024);
  }

  async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    const res = await fetch(this.url(`/computers/${computer.id}/screen-mode`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        interactive: request.interactive === true,
        controlToken: request.controlToken,
        revokeControl: false,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      if (/cannot allocate another screen/i.test(detail)) {
        throw new Error("This Team Computer cannot allocate another screen.");
      }
      // A container that stopped under a "running" row (host reboot, docker stop) has no
      // screen to show; report it gone so the caller offers a boot instead of a blank error.
      if ((await this.isRunning(computer, context)) === false) {
        throw sandboxGoneError(computer);
      }
      return { url: null, mimeType: "text/html", close: async () => undefined };
    }
    const body = await readSandboxJson<{ screenUrl?: string }>(res, context.signal);
    return {
      url: body.screenUrl ?? this.url(`/computers/${computer.id}/screen`),
      mimeType: "text/html",
      close: async () => undefined,
    };
  }

  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ) {
    const res = await fetch(this.url(`/computers/${computer.id}/screen-mode`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({ interactive, controlToken }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      if ((await this.isRunning(computer, context)) === false) {
        // The screen died with its container: a revoke has nothing left to release, while
        // an interactive grant needs the computer booted first.
        if (!interactive) return;
        throw sandboxGoneError(computer);
      }
      throw new Error(`sandbox screen mode failed: ${res.status} ${detail}`.trim());
    }
  }

  /**
   * The supervisor's view of the container, or null when it cannot say. Only a successful
   * inspection counts: the supervisor answers 404 for any lookup failure, so that and transport
   * errors leave the caller on its previous behaviour rather than starting a recovery.
   */
  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean | null> {
    try {
      const res = await fetch(this.url(`/computers/${computer.id}`), {
        method: "GET",
        headers: this.headers(context, computer.botId),
        signal: context.signal,
      });
      if (!res.ok) {
        cancelResponseBody(res);
        return null;
      }
      const body = await readSandboxJson<{ running?: boolean }>(res, context.signal);
      return body.running === true;
    } catch (error) {
      if (context.signal.aborted) throw error;
      return null;
    }
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    const res = await fetch(this.url(`/computers/${computer.id}/input`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({ input, leaseId: lease.leaseId }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throw new Error(`sandbox input failed: ${res.status} ${detail}`.trim());
    }
  }

  async observe(computer: ComputerRef, context: AdapterContext): Promise<ComputerObservation> {
    const res = await fetch(this.url(`/computers/${computer.id}/observe`), {
      method: "POST",
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    if (!res.ok)
      throw new Error(
        `sandbox observation failed: ${res.status} ${await safeBody(res, context.signal)}`.trim(),
      );
    const body = await readSandboxJson<{
      image: string;
      mimeType: "image/png" | "image/jpeg";
      width: number;
      height: number;
      cursor?: { x: number; y: number };
      activeWindow?: { id: string; title?: string };
    }>(res, context.signal);
    return computerObservation(Uint8Array.from(Buffer.from(body.image, "base64")), {
      mimeType: body.mimeType,
      width: body.width,
      height: body.height,
      cursor: body.cursor,
      activeWindow: body.activeWindow,
    });
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    const actions = boundedComputerActions(request.actions);
    const res = await fetch(this.url(`/computers/${computer.id}/actions`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        actions,
        observe: request.observe,
        settleMs: clampRounded(request.settleMs ?? 0, 0, 5_000),
      }),
      signal: context.signal,
    });
    if (!res.ok)
      throw new Error(
        `sandbox action failed: ${res.status} ${await safeBody(res, context.signal)}`.trim(),
      );
    const body = await readSandboxJson<{
      completed: number;
      observation?: {
        image: string;
        mimeType: "image/png" | "image/jpeg";
        width: number;
        height: number;
        cursor?: { x: number; y: number };
        activeWindow?: { id: string; title?: string };
      };
    }>(res, context.signal);
    return {
      completed: body.completed,
      ...(body.observation
        ? {
            observation: computerObservation(
              Uint8Array.from(Buffer.from(body.observation.image, "base64")),
              body.observation,
            ),
          }
        : {}),
    };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const path = normalizeWorkspacePath(directory);
    const res = await fetch(
      this.url(`/computers/${computer.id}/files?path=${encodeURIComponent(path)}&mode=list`),
      { headers: this.headers(context, computer.botId), signal: context.signal },
    );
    if (!res.ok) {
      cancelResponseBody(res);
      if ((await this.isRunning(computer, context)) === false) throw sandboxGoneError(computer);
      throw new Error(`sandbox file listing failed: ${res.status}`);
    }
    return readSandboxJson<ComputerFileEntry[]>(res, context.signal);
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number; preview?: boolean },
  ) {
    const path = normalizeWorkspacePath(filePath);
    const maxBytes = options?.maxBytes;
    const res = await fetch(
      this.url(
        `/computers/${computer.id}/files?path=${encodeURIComponent(path)}&mode=read${maxBytes === undefined ? "" : `&maxBytes=${maxBytes}`}${options?.preview ? "&preview=1" : ""}`,
      ),
      { headers: this.headers(context, computer.botId), signal: context.signal },
    );
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      if ((await this.isRunning(computer, context)) === false) throw sandboxGoneError(computer);
      throw new Error(`sandbox file read failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{ content: string }>(
      res,
      context.signal,
      encodedFileResponseLimit(maxBytes),
    );
    return Uint8Array.from(Buffer.from(body.content, "base64"));
  }

  /**
   * Git runs inside this computer through the same exec path as other commands.
   * observeGitChanges owns the deadline and the diff caps; the file read refuses
   * anything the contained reader will not open.
   */
  async gitChanges(
    computer: ComputerRef,
    request: { path?: string },
    context: AdapterContext,
  ): Promise<GitChangesResult> {
    const relativeRoot = context.fileRoot ? normalizeWorkspacePath(context.fileRoot) : "";
    const root = dockerCwd(relativeRoot || undefined);
    try {
      return await observeContainerGitChanges(this.containerCommands(computer, context), {
        root,
        path: request.path,
        readWorktreeFile: async (relative, options) => {
          const signal = options?.signal
            ? AbortSignal.any([context.signal, options.signal])
            : context.signal;
          const filePath = normalizeWorkspacePath(
            relativeRoot ? `${relativeRoot}/${relative}` : relative,
          );
          return this.readFile(
            computer,
            filePath,
            { ...context, signal },
            { maxBytes: GIT_OBSERVATION_TEXT_SIDE_BYTES + 1, preview: true },
          );
        },
      });
    } catch (error) {
      if (context.signal.aborted) throw error;
      return { kind: "unavailable" };
    }
  }

  private containerCommands(
    computer: ComputerRef,
    context: AdapterContext,
  ): ContainerCommandRunner {
    return {
      run: async (request) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), request.timeoutMs);
        const signal = AbortSignal.any([context.signal, controller.signal]);
        try {
          const res = await withAbort(
            fetch(this.url(`/computers/${computer.id}/exec`), {
              method: "POST",
              headers: {
                ...this.headers(context, computer.botId),
                "content-type": "application/json",
              },
              body: JSON.stringify({
                argv: request.argv,
                cwd: request.cwd,
                env: request.env,
                timeoutMs: boundedSandboxCommandTimeoutMs(request.timeoutMs),
                outputLimit: request.maxBytes,
              }),
              signal,
            }),
            signal,
          );
          if (!res.ok) return { stdout: new Uint8Array(), code: 128 };
          const body = await readSandboxJson<{
            stdout?: string;
            stderr?: string;
            code: number;
            capped?: boolean;
          }>(res, signal, gitExecResponseLimit(request.maxBytes));
          return decodeContainerExecOutput(body);
        } catch (error) {
          if (context.signal.aborted) throw error;
          return {
            stdout: new Uint8Array(),
            code: controller.signal.aborted ? 124 : 128,
            ...(controller.signal.aborted ? { timedOut: true } : {}),
          };
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    const res = await fetch(this.url(`/computers/${computer.id}/files`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        path: normalizeWorkspacePath(file.path),
        content: Buffer.from(file.content).toString("base64"),
        executable: file.executable === true,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      cancelResponseBody(res);
      if ((await this.isRunning(computer, context)) === false) throw sandboxGoneError(computer);
      throw new Error(`sandbox file write failed: ${res.status}`);
    }
  }

  async *exportWorkspace(computer: ComputerRef, context: AdapterContext) {
    yield* this.walkWorkspace(computer, "", context);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    for await (const file of files) await this.writeFile(computer, file, context);
  }

  async snapshot(computer: ComputerRef, _context: AdapterContext) {
    return { id: `docker-snap-${computer.id}`, createdAt: new Date().toISOString() };
  }

  async releaseScreen(computer: ComputerRef, context: AdapterContext): Promise<void> {
    if (!context.botId) return;
    // Run cancellation must not skip cleanup, but cleanup still needs its own deadline.
    const deadline = requestDeadline(SCREEN_RELEASE_TIMEOUT_MS, "sandbox screen release timed out");
    try {
      const res = await withAbort(
        fetch(this.url(`/computers/${computer.id}/screen`), {
          method: "DELETE",
          headers: this.headers(context, computer.botId),
          signal: deadline.signal,
        }),
        deadline.signal,
      );
      if (!res.ok && res.status !== 404) {
        throw new Error(`sandbox screen release failed: ${res.status}`);
      }
    } finally {
      deadline.dispose();
    }
  }

  async stop(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const res = await fetch(this.url(`/computers/${computer.id}/stop`), {
      method: "POST",
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    // 404 means the supervisor no longer has the container, which is the state we want.
    if (!res.ok && res.status !== 404) {
      throw new Error(
        `sandbox stop failed: ${res.status} ${await safeBody(res, context.signal)}`.trim(),
      );
    }
  }

  async destroy(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const res = await fetch(this.url(`/computers/${computer.id}`), {
      method: "DELETE",
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(
        `sandbox destroy failed: ${res.status} ${await safeBody(res, context.signal)}`.trim(),
      );
    }
  }

  private async *walkWorkspace(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    const entries = (await this.listFiles(computer, directory, context)).filter(
      (entry) =>
        !(entry.kind === "dir"
          ? shouldSkipPortableWorkspaceFolder(entry.path)
          : shouldSkipPortableWorkspaceFile(entry.path)),
    );
    if (entries.some((entry) => entry.kind === "file" && entry.size > PORTABLE_FILE_BYTES))
      throw new ComputerWorkspaceSaveError("too-large", "too-large");
    for (let index = 0; index < entries.length; ) {
      const entry = entries[index]!;
      if (entry.kind === "dir") {
        yield* this.walkWorkspace(computer, entry.path, context);
        index += 1;
        continue;
      }
      const files = [];
      while (index < entries.length && entries[index]?.kind === "file" && files.length < 8) {
        files.push(entries[index]!);
        index += 1;
      }
      const batch = await Promise.all(
        files.map(async (file) => ({
          path: file.path,
          content: await this.readFile(computer, file.path, context, {
            maxBytes: PORTABLE_FILE_BYTES,
          }),
          executable: file.executable,
        })),
      );
      for (const file of batch) yield file;
    }
  }
}

function requestDeadline(timeoutMs: number, message: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(message)), timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
    },
  };
}

function dockerCwd(cwd: string | undefined) {
  if (!cwd || cwd === "." || cwd === "/" || cwd === "/home/ardurbot") return "/home/ardurbot";
  const relative = cwd.startsWith("/home/ardurbot/")
    ? cwd.slice("/home/ardurbot/".length)
    : normalizeWorkspacePath(cwd);
  return path.posix.join("/home/ardurbot", relative);
}
