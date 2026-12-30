import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { Socket } from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerInput,
  ComputerRef,
  ControlLeaseRef,
  GitChangesResult,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
} from "@ardurbot/adapter-kit";
import { GIT_OBSERVATION_TEXT_SIDE_BYTES } from "@ardurbot/adapter-kit";
import { CommandRefusalError, IDE_FILE_BYTES } from "@ardurbot/contracts";
import { HOST_FILE_BYTES, hostEnvironmentNote } from "@ardurbot/contracts/host-bridge";
import { parseRegisteredFolders } from "@ardurbot/contracts/host-folders";
import {
  boundedSandboxCommandTimeoutMs,
  createBoundedCommandOutput,
} from "@ardurbot/core/command-limits";
import {
  applyPlaceholderAction,
  boundedComputerActions,
  normalizeWorkspacePath,
  placeholderObservation,
} from "./computer-support.js";
import { isAllowedDesktopPath, normalizeDesktopWorkspacePath } from "./desktop-sandbox-paths.js";
import type { Win32FileHandle } from "./desktop-sandbox-win32-path.js";
import {
  createExclusiveChildViaDirectoryFdWin32,
  mkdirChildViaDirectoryFdWin32,
  openChildDirectoryViaDirectoryFdWin32,
  openExistingChildViaDirectoryFdWin32,
  pathFromDirectoryFd,
  resolveWin32FinalPath,
  win32NtRelativeAvailable,
} from "./desktop-sandbox-win32-path.js";
import { hostCapacity } from "./fleet/capacity.js";
import {
  shouldSkipPortableWorkspaceFile,
  shouldSkipPortableWorkspaceFolder,
} from "./fleet/portable-files.js";
import { observeHostGitChanges, redactGitChanges } from "./git-reader.js";
import { getHostEnvironment, inspectHostEnvironment } from "./host-environment.js";
import type { HostGuardrailConfig } from "./host-guardrails.js";
import {
  guardrailConfigFromEnv,
  isGuardedPath,
  resolveGuardrailPaths,
  seatbeltArgv,
  seatbeltProfile,
} from "./host-guardrails.js";
import { verifyHostIntegration } from "./host-integrations.js";
import { confinedHostCwd, hostCommand, resolvedRoots } from "./host-policy.js";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** Node FileHandle or Win32 duck-typed handle opened relative to a parent directory. */
type ContainedHandle = Awaited<ReturnType<typeof open>> | Win32FileHandle;

interface DesktopBox {
  ref: ComputerRef;
  home: string;
  running: boolean;
  screen: string;
}

export class DesktopSandboxProvider implements SandboxProvider {
  readonly boxes = new Map<string, DesktopBox>();

  constructor(
    private readonly opts: {
      root?: string;
      hostRoots?: string[];
      restricted?: boolean;
      registeredFoldersFile?: string;
      /** Ardur's own control-plane paths/ports that host commands must never touch. */
      guard?: HostGuardrailConfig;
      /** Test seam; production is always process.platform. */
      platform?: NodeJS.Platform;
    } = {},
  ) {}

  capacity() {
    return hostCapacity();
  }

  describe() {
    return {
      id: "desktop",
      kind: "desktop" as const,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: false,
        pty: false,
        snapshots: true,
        takeover: false,
        persistentHome: true,
        multiScreen: false,
      },
    };
  }

  async provision(
    request: { botId: string; homePath: string },
    _context: AdapterContext,
  ): Promise<ComputerRef> {
    const home = path.resolve(
      this.opts.root ?? path.join(process.cwd(), "data"),
      "desktop-computers",
      request.botId,
    );
    const existing = [...this.boxes.values()].find(
      (box) => box.ref.botId === request.botId || box.home === home,
    );
    if (existing) {
      existing.running = true;
      return { ...existing.ref, fresh: false };
    }
    const id = `desktop-${request.botId}`;
    if (this.opts.restricted) {
      if (!/^[a-zA-Z0-9_-]+$/.test(request.botId)) throw new Error("Invalid host computer.");
      // Validate each existing parent before recursive mkdir can follow it.
      const root = await realpath(this.opts.root!);
      for (const parent of [path.dirname(home), home]) {
        const present = await lstat(parent).catch((error) => {
          if (hasErrorCode(error, "ENOENT")) return null;
          throw error;
        });
        if (
          present &&
          (present.isSymbolicLink() || !isAllowedDesktopPath(await realpath(parent), [root]))
        )
          throw new Error("Path escapes the computer workspace");
      }
    }
    // Recursive mkdir returns undefined when the directory already exists. This
    // survives adapter/process restarts and distinguishes live files from a new home.
    const created = await mkdir(home, { recursive: true });
    const ref: ComputerRef = {
      id,
      botId: request.botId,
      kind: "desktop",
      providerRef: home,
      fresh: created !== undefined,
    };
    this.boxes.set(id, {
      ref,
      home,
      running: true,
      screen: "ready",
    });
    return ref;
  }

  async prepare(_computer: ComputerRef, _context: AdapterContext): Promise<void> {}

  /**
   * The resolved deny list for host work on this machine. A Seatbelt profile exists only
   * on macOS; elsewhere the list still guards the in-process file tools and commands run
   * unwrapped (documented in host-guardrails.ts and the host computer docs). Built for every
   * use, because the owner can choose a memory folder at any time.
   */
  private async guardrail(): Promise<{ paths: string[]; profile: string | null }> {
    const guard = this.opts.guard;
    if (!guard) return { paths: [], profile: null };
    const paths = await resolveGuardrailPaths(guard.paths);
    const sockets = await resolveGuardrailPaths(guard.sockets);
    const profile =
      (this.opts.platform ?? process.platform) === "darwin" &&
      (paths.length > 0 || guard.ports.length > 0 || sockets.length > 0)
        ? seatbeltProfile({ paths, ports: guard.ports, sockets })
        : null;
    return { paths, profile };
  }

  /** The file tools run in-process, so the deny list is applied to the resolved target. */
  private assertNotGuarded(paths: string[], target: string) {
    if (isGuardedPath(paths, target, this.opts.platform ?? process.platform))
      throw new ProtectedPathError();
  }

  async environmentNote(_computer: ComputerRef, _context: AdapterContext): Promise<string> {
    return hostEnvironmentNote(await inspectHostEnvironment());
  }

  async resolveCommandCwd(
    computer: ComputerRef,
    cwd: string | undefined,
    _context: AdapterContext,
  ): Promise<string | null> {
    const box = this.boxFor(computer);
    if (!box) return null;
    let candidate = resolveExecuteCwd(cwd, box.home);
    const missing: string[] = [];
    for (;;) {
      try {
        return path.join(
          await confinedHostCwd(candidate, await this.allowedRoots(box.home)),
          ...missing,
        );
      } catch (error) {
        const parent = path.dirname(candidate);
        if (this.opts.restricted || !hasErrorCode(error, "ENOENT") || parent === candidate)
          throw error;
        // Source mode creates missing directories only when the approved command executes.
        missing.unshift(path.basename(candidate));
        candidate = parent;
      }
    }
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const box = this.boxFor(computer);
    if (!box) {
      yield { type: "stderr", data: "computer not found" };
      yield { type: "exit", code: 1 };
      return;
    }
    if (this.opts.restricted && request.cwd?.split(/[/\\]/u).includes(".."))
      throw new Error("Path escapes registered folders.");
    const roots = await this.allowedRoots(box.home);
    const sourceRoots = this.opts.restricted ? roots : [...roots, ...(await resolvedRoots(roots))];
    let cwd = this.opts.restricted
      ? await confinedHostCwd(resolveExecuteCwd(request.cwd, box.home), roots)
      : resolveExecuteCwd(request.cwd, box.home);
    if (!this.opts.restricted && !isAllowedDesktopPath(cwd, sourceRoots)) {
      yield { type: "stderr", data: "path is outside this computer's home" };
      yield { type: "exit", code: 1 };
      return;
    }
    if (!this.opts.restricted) {
      try {
        cwd = await confinedHostCwd(cwd, roots);
      } catch (error) {
        if (!hasErrorCode(error, "ENOENT")) throw error;
        const root = sourceRoots.find((root) => isAllowedDesktopPath(cwd, [root]))!;
        // Preserve source-mode directory preparation without following an escaping symlink.
        const marker = await localWorkspaceTarget(
          root,
          `${path.relative(root, cwd)}/.host-directory`,
          false,
        );
        this.assertNotGuarded((await this.guardrail()).paths, marker);
        cwd = await confinedHostCwd(cwd, roots);
      }
    }
    if (this.opts.restricted && request.argv[0] === "mkdir") {
      if (
        request.env !== undefined ||
        request.pty ||
        request.argv[1] !== "-p" ||
        request.argv.length < 3 ||
        request.argv.length > 16
      )
        throw new Error(
          "Command did not run: directory preparation requires mkdir -p without environment or terminal overrides.",
        );
      if (process.platform === "win32" && !win32NtRelativeAvailable())
        throw new Error("Host file writes require native directory handles on Windows.");
      for (const directory of request.argv.slice(2)) {
        const relative = normalizeDesktopWorkspacePath(directory);
        if (path.isAbsolute(directory) || !relative)
          throw new Error("Path escapes the computer workspace.");
        const target = await localWorkspaceTarget(cwd, `${relative}/.host-directory`, false);
        this.assertNotGuarded((await this.guardrail()).paths, target);
      }
      yield { type: "exit", code: 0 };
      return;
    }
    // Git searches upwards for a repository. Above this computer's folder it would find the owner's
    // own one, for example a home folder kept in Git, and a bot's commit would land there.
    const env = {
      ...(await getHostEnvironment()).env,
      GIT_CEILING_DIRECTORIES: path.dirname(box.home),
    };
    if (request.hostIntegration) {
      if (cwd !== request.cwd)
        throw new Error("The command's working directory changed. Review it again.");
      await verifyHostIntegration(request.hostIntegration, request.argv);
      context.signal.throwIfAborted();
    }
    let argv: string[];
    try {
      argv = await hostCommand(request, env);
      const guard = await this.guardrail();
      if (guard.profile) argv = seatbeltArgv(argv, guard.profile);
    } catch (error) {
      yield {
        type: "stderr",
        data:
          error instanceof Error ? error.message : "Command did not run: host launch was refused.",
      };
      yield { type: "exit", code: 127 };
      return;
    }
    const result = await runCommand(
      argv,
      cwd,
      boundedSandboxCommandTimeoutMs(request.timeoutMs),
      context.signal,
      env,
      box.home,
    );
    if (result.stdout) yield { type: "stdout", data: result.stdout };
    if (result.stderr) yield { type: "stderr", data: result.stderr };
    yield { type: "exit", code: result.code };
  }

  async connectScreen(
    computer: ComputerRef,
    _request: ScreenRequest,
    _context: AdapterContext,
  ): Promise<ScreenSession> {
    return {
      url: `desktop://screen/${computer.id}`,
      mimeType: "text/plain",
      close: async () => undefined,
    };
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    _lease: ControlLeaseRef,
    _context: AdapterContext,
  ): Promise<void> {
    const box = this.boxFor(computer);
    if (box) applyPlaceholderAction(box, input);
  }

  async observe(computer: ComputerRef) {
    return placeholderObservation(this.requiredBox(computer).screen);
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, _context: AdapterContext) {
    const box = this.requiredBox(computer);
    const actions = boundedComputerActions(request.actions);
    for (const action of actions) applyPlaceholderAction(box, action);
    return {
      completed: actions.length,
      ...(request.observe === false ? {} : { observation: await this.observe(computer) }),
    };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const box = this.requiredBox(computer);
    const { root, target } = await this.fileTarget(box.home, directory, true, context.fileRoot);
    const resolvedRoot = root;
    const relative = path.isAbsolute(directory) ? directory : normalizeWorkspacePath(directory);
    const guarded = (await this.guardrail()).paths;
    this.assertNotGuarded(guarded, target);
    const entries = this.opts.restricted
      ? await boundedDirectoryEntries(target)
      : await readdir(target, { withFileTypes: true });
    const listEntry = async (entry: (typeof entries)[number]): Promise<ComputerFileEntry> => {
      const listedPath = path.isAbsolute(directory)
        ? path.join(directory, entry.name)
        : relative
          ? `${relative}/${entry.name}`
          : entry.name;
      // POSIX permits literal backslashes. List their metadata without treating them as
      // separators or following a link; clients can reject unsupported names individually.
      const literalName = process.platform !== "win32" && entry.name.includes("\\");
      const child = literalName
        ? path.join(target, entry.name)
        : await localWorkspaceTarget(
            resolvedRoot,
            path.relative(resolvedRoot, path.join(target, entry.name)),
            true,
            (candidate) => this.assertNotGuarded(guarded, candidate),
            resolvedRoot,
          );
      this.assertNotGuarded(guarded, child);
      const info = literalName ? await lstat(child) : await stat(child);
      return {
        path: listedPath,
        kind: info.isDirectory() ? ("dir" as const) : ("file" as const),
        size: info.size,
        ...(info.isFile() && info.mode & 0o100 ? { executable: true } : {}),
      };
    };
    const listed = await Promise.all(
      entries.map((entry) =>
        listEntry(entry).catch((error: unknown) => {
          // A protected folder is left out. The rest of the owner's folder stays usable.
          if (error instanceof ProtectedPathError) return undefined;
          // One link that leads outside or nowhere, or a file that is gone by now, must not hide
          // the rest of the folder. A Python environment always holds such a link.
          if (hasErrorCode(error, "ENOENT") || entry.isSymbolicLink()) return undefined;
          throw error;
        }),
      ),
    );
    return listed.filter((entry) => entry !== undefined);
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context?: AdapterContext,
    options?: { maxBytes?: number; preview?: boolean },
  ) {
    const box = this.requiredBox(computer);
    const { root, target } = await this.fileTarget(box.home, filePath, true, context?.fileRoot);
    this.assertNotGuarded((await this.guardrail()).paths, target);
    if (this.opts.restricted)
      return readContainedWorkspaceFile(
        root,
        target,
        Math.min(
          options?.maxBytes ?? HOST_FILE_BYTES,
          options?.preview ? IDE_FILE_BYTES + 1 : HOST_FILE_BYTES,
        ),
        options?.preview,
      );
    const info = await stat(target);
    if (options?.maxBytes !== undefined && info.size > options.maxBytes) {
      throw new Error(`computer file exceeds ${options.maxBytes} bytes`);
    }
    // Source mode uses the same held-handle containment checks as a paired host.
    return readContainedWorkspaceFile(
      root,
      target,
      options?.maxBytes ?? info.size,
      options?.preview,
    );
  }

  async gitChanges(
    computer: ComputerRef,
    request: { path?: string },
    context: AdapterContext,
  ): Promise<GitChangesResult> {
    const box = this.requiredBox(computer);
    // Root narrowing reuses the held-handle realpath checks; the observation
    // itself only accepts a `.git` directory directly inside this root. A Team
    // bot asks for its own subfolder, mirroring the workspace file requests.
    const base = context.fileRoot ? normalizeWorkspacePath(context.fileRoot) : "";
    const { root } = await this.fileTarget(box.home, base, true, context.fileRoot);
    const guarded = (await this.guardrail()).paths;
    const result = await observeHostGitChanges(root, {
      path: request.path,
      readWorktreeFile: async (relative, options) => {
        const target = await localWorkspaceTarget(root, relative, true, (candidate) =>
          this.assertNotGuarded(guarded, candidate),
        );
        this.assertNotGuarded(guarded, target);
        return readContainedWorkspaceFile(
          root,
          target,
          GIT_OBSERVATION_TEXT_SIDE_BYTES + 1,
          true,
          options?.signal,
        );
      },
    });
    return redactGitChanges(result);
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context?: AdapterContext) {
    if (this.opts.restricted && process.platform === "win32" && !win32NtRelativeAvailable())
      throw new Error("Host file writes require native directory handles on Windows.");
    const box = this.requiredBox(computer);
    const { root, target } = await this.fileTarget(box.home, file.path, false, context?.fileRoot);
    this.assertNotGuarded((await this.guardrail()).paths, target);
    const handle = await openContainedWorkspaceFile(root, target, file.executable ? 0o700 : 0o600);
    try {
      await handle.truncate(0);
      await handle.writeFile(file.content);
      if (file.executable) await handle.chmod(0o700);
    } finally {
      await handle.close();
    }
  }

  async *exportWorkspace(computer: ComputerRef): AsyncIterable<PortableFile> {
    const box = this.requiredBox(computer);
    yield* walkDesktopWorkspace(box.home, "");
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    _context: AdapterContext,
  ) {
    for await (const file of files) await this.writeFile(computer, file);
  }

  async snapshot(computer: ComputerRef, _context: AdapterContext) {
    return { id: `desktop-snap-${computer.id}`, createdAt: new Date().toISOString() };
  }

  async stop(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const box = this.boxFor(computer);
    if (box) {
      box.running = false;
      endLeftBehind(box.home);
    }
  }

  async destroy(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const box = this.boxFor(computer);
    if (box) {
      this.boxes.delete(box.ref.id);
      endLeftBehind(box.home);
    }
    this.boxes.delete(computer.id);
    if (box && this.opts.root && !this.opts.restricted) {
      await writeFile(path.join(box.home, ".stopped"), new Date().toISOString(), "utf8").catch(
        () => undefined,
      );
    }
    if (box && !this.opts.root) {
      await rm(box.home, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private boxFor(computer: ComputerRef): DesktopBox | undefined {
    const existing = this.boxes.get(computer.id);
    if (existing) return existing;
    for (const box of this.boxes.values()) {
      if (box.ref.botId === computer.botId || box.home === computer.providerRef) return box;
    }
    if (!computer.providerRef) return undefined;
    const box: DesktopBox = {
      ref: computer,
      home: path.resolve(computer.providerRef),
      running: true,
      screen: "ready",
    };
    this.boxes.set(computer.id, box);
    return box;
  }

  private requiredBox(computer: ComputerRef): DesktopBox {
    const box = this.boxFor(computer);
    if (!box) throw new Error("computer not found");
    return box;
  }

  /** Select a trusted root before using the existing race-resistant contained file helpers. */
  private async fileTarget(home: string, requested: string, mustExist: boolean, fileRoot?: string) {
    if (requested.includes("\0") || requested.split(/[/\\]/u).includes(".."))
      throw new CommandRefusalError("file-location");
    let root = home;
    let relative = requested;
    if (fileRoot !== undefined) {
      const normalized = normalizeDesktopWorkspacePath(fileRoot);
      const canonicalHome = await realpath(home);
      root = path.resolve(canonicalHome, normalized);
      // A Team root itself cannot be redirected into a sibling bot's folder.
      if ((await realpath(root)) !== root) throw new CommandRefusalError("file-location");
      relative = path.relative(normalized || ".", requested);
      if (path.isAbsolute(requested) || !isAllowedDesktopPath(path.resolve(root, relative), [root]))
        throw new CommandRefusalError("file-location");
    } else if (path.isAbsolute(requested)) {
      const roots = await this.allowedRoots(home);
      const available = [...roots, ...(await resolvedRoots(roots))];
      const match = available.find((candidate) => isAllowedDesktopPath(requested, [candidate]));
      if (!match) throw new CommandRefusalError("file-location");
      root = match;
      relative = path.relative(root, requested);
    }
    root = await workspaceRealpath(root);
    const guarded = (await this.guardrail()).paths;
    // Check before creating missing parents, as well as after realpath resolution.
    this.assertNotGuarded(guarded, path.resolve(root, relative));
    try {
      const target = await localWorkspaceTarget(
        root,
        relative,
        mustExist,
        (candidate) => this.assertNotGuarded(guarded, candidate),
        root,
      );
      this.assertNotGuarded(guarded, target);
      return { root, target };
    } catch (error) {
      if (error instanceof Error && error.message === "Path escapes the computer workspace")
        throw new CommandRefusalError("file-location");
      throw error;
    }
  }

  private async allowedRoots(home: string) {
    const registered = this.opts.registeredFoldersFile
      ? await readRegisteredFolders(this.opts.registeredFoldersFile)
      : (this.opts.hostRoots ?? []);
    return [home, ...registered];
  }
}

/**
 * Commands on this computer. Local mode supplies the folders a person added
 * (`ARDURBOT_HOST_ROOTS_FILE`) and gets the restricted provider. A source checkout sets no
 * list and keeps the unrestricted one, with `sourceRoots` beside each computer's own folder.
 * Either way, the guardrail deny list is computed from this process's own configuration so
 * Ardur's secrets, app data and service ports stay out of reach of host commands.
 */
export function localDesktopSandbox(
  root?: string,
  sourceRoots?: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const guard = guardrailConfigFromEnv(env);
  const registeredFoldersFile = env.ARDURBOT_HOST_ROOTS_FILE;
  return registeredFoldersFile
    ? new DesktopSandboxProvider({ root, restricted: true, registeredFoldersFile, guard })
    : new DesktopSandboxProvider({ root, hostRoots: sourceRoots, guard });
}

/** The folders the desktop app granted. Read on every call, so a change applies to the next command. */
export async function readRegisteredFolders(file: string | undefined): Promise<string[]> {
  if (!file) return [];
  const text = await readFile(file, "utf8").catch(() => null);
  return parseRegisteredFolders(text, path.isAbsolute);
}

async function boundedDirectoryEntries(target: string) {
  const entries = [];
  for await (const entry of await opendir(target)) {
    if (entries.length >= 2048) throw new Error("Host directory too large.");
    if (entry.isFile() || entry.isDirectory()) entries.push(entry);
  }
  return entries;
}

async function readContainedWorkspaceFile(
  home: string,
  target: string,
  maxBytes: number,
  preview = false,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const resolvedHome = home;
  const parent = await open(
    path.dirname(target),
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0),
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(target, constants.O_RDONLY | O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    await assertContainedFileHandle(
      handle,
      resolvedHome,
      parent,
      path.dirname(target),
      path.basename(target),
    );
    // Read at most the limit plus one even when the file grows after stat.
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > maxBytes && !preview) throw new Error("Host file too large.");
    return new Uint8Array(buffer.subarray(0, Math.min(offset, maxBytes)));
  } finally {
    await handle?.close();
    await parent.close();
  }
}

class ProtectedPathError extends Error {
  constructor() {
    super("This path is protected by the host guardrail.");
  }
}

async function localWorkspaceTarget(
  home: string,
  relative: string,
  mustExist: boolean,
  assertTarget?: (target: string) => void,
  canonicalHome?: string,
) {
  const normalized = normalizeDesktopWorkspacePath(relative);
  const candidate = path.resolve(home, normalized);
  if (!isAllowedDesktopPath(candidate, [home]))
    throw new Error("Path escapes the computer workspace");
  const resolvedHome = canonicalHome ?? (await workspaceRealpath(home));
  if (!mustExist) {
    // Walk/create parents from a held directory fd so a junction swap cannot
    // redirect mkdir outside the workspace between validation and creation.
    const segments = normalized.split(/[/\\]/u).filter(Boolean);
    let current = resolvedHome;
    let parentHandle: ContainedHandle = await open(
      current,
      constants.O_RDONLY | (constants.O_DIRECTORY ?? 0),
    );
    const useWin32Relative = win32NtRelativeAvailable();
    try {
      for (const segment of segments.slice(0, -1)) {
        // Re-bind the held parent immediately before create so a junction swap cannot
        // redirect pathname mkdir outside the workspace.
        current = await assertContainedDirectoryHandle(parentHandle, current, resolvedHome);
        assertTarget?.(path.join(current, segment));
        let created: { path: string; dev: number; ino: number } | undefined;
        try {
          if (useWin32Relative) {
            const createdPath = mkdirChildViaDirectoryFdWin32(parentHandle.fd, segment);
            if (createdPath) {
              const createdStat = await stat(createdPath).catch(() => undefined);
              if (createdStat?.isDirectory()) {
                created = { path: createdPath, dev: createdStat.dev, ino: createdStat.ino };
              }
            }
          } else {
            const viaDirFd = childPathViaDirFd(parentHandle.fd, segment);
            const next = viaDirFd ?? path.join(current, segment);
            await mkdir(next);
            const createdStat = await stat(next);
            created = { path: next, dev: createdStat.dev, ino: createdStat.ino };
          }
        } catch (error) {
          if (!hasErrorCode(error, "EEXIST")) throw error;
        }
        try {
          let nextHandle: ContainedHandle;
          let before: { dev: number; ino: number; isDirectory(): boolean };
          let resolved: string;
          if (useWin32Relative) {
            nextHandle = openChildDirectoryViaDirectoryFdWin32(parentHandle.fd, segment);
            before = await nextHandle.stat();
            if (!before.isDirectory()) {
              await nextHandle.close().catch(() => undefined);
              throw new Error("Path escapes the computer workspace");
            }
            resolved = await assertContainedDirectoryHandle(
              nextHandle,
              path.join(current, segment),
              resolvedHome,
              before,
            );
          } else {
            const viaDirFd = childPathViaDirFd(parentHandle.fd, segment);
            const next = viaDirFd ?? path.join(current, segment);
            resolved = await realpath(next);
            before = await stat(resolved);
            if (!isAllowedDesktopPath(resolved, [resolvedHome]) || !before.isDirectory()) {
              throw new Error("Path escapes the computer workspace");
            }
            nextHandle = await open(resolved, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
            try {
              // Re-resolve after open so a junction swap cannot leave us holding an
              // outside directory while still trusting the earlier inside pathname.
              resolved = await assertContainedDirectoryHandle(
                nextHandle,
                resolved,
                resolvedHome,
                before,
              );
            } catch (error) {
              await nextHandle.close().catch(() => undefined);
              throw error;
            }
          }
          current = resolved;
          await parentHandle.close().catch(() => undefined);
          parentHandle = nextHandle;
        } catch (error) {
          // Only remove the directory inode we created; a swapped pathname must not
          // rmdir a different empty directory.
          if (created) {
            const present = await stat(created.path).catch(() => undefined);
            if (present && present.dev === created.dev && present.ino === created.ino) {
              await rmdir(created.path).catch(() => undefined);
            }
          }
          throw error;
        }
      }
      return path.join(current, segments.at(-1) ?? "");
    } finally {
      await parentHandle.close().catch(() => undefined);
    }
  }
  const resolved = await workspaceRealpath(candidate);
  if (!isAllowedDesktopPath(resolved, [resolvedHome]))
    throw new Error("Path escapes the computer workspace");
  return resolved;
}

async function openContainedWorkspaceFile(home: string, target: string, mode: number) {
  const resolvedHome = home;
  const parentPath = path.dirname(target);
  const name = path.basename(target);
  if (!name || name === "." || name === "..") {
    throw new Error("Path escapes the computer workspace");
  }

  const parentReal = await workspaceRealpath(parentPath);
  if (!isAllowedDesktopPath(parentReal, [resolvedHome])) {
    throw new Error("Path escapes the computer workspace");
  }
  const parentBefore = await stat(parentReal);
  const parentHandle = await open(parentReal, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  const useWin32Relative = win32NtRelativeAvailable();

  let handle: ContainedHandle | undefined;
  let created = false;
  let openedPath = path.join(parentReal, name);
  try {
    // Bind the parent handle to a still-contained realpath. Otherwise a swap
    // after the first realpath can make inode checks agree on an outside dir
    // while pathname containment still sees the stale inside path.
    const containedParent = await assertContainedDirectoryHandle(
      parentHandle,
      parentReal,
      resolvedHome,
      parentBefore,
    );

    if (useWin32Relative) {
      // Open/create relative to the held parent HANDLE so a junction swap of the
      // parent pathname cannot redirect the write (true openat-style on Windows).
      try {
        handle = openExistingChildViaDirectoryFdWin32(parentHandle.fd, name);
      } catch (error) {
        if (!hasErrorCode(error, "ENOENT")) throw error;
        handle = createExclusiveChildViaDirectoryFdWin32(parentHandle.fd, name);
        created = true;
        await handle.chmod(mode).catch(() => undefined);
      }
      openedPath = pathFromDirectoryFd(handle.fd);
    } else {
      // Prefer directory-fd relative opens so a parent path swap cannot redirect creates.
      const viaDirFd = childPathViaDirFd(parentHandle.fd, name);
      openedPath = viaDirFd ?? path.join(containedParent, name);

      try {
        // Opening without O_TRUNC makes following a Windows reparse point non-destructive.
        handle = await open(openedPath, constants.O_WRONLY | O_NOFOLLOW);
      } catch (error) {
        if (!hasErrorCode(error, "ENOENT")) throw error;
        handle = await open(
          openedPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
          mode,
        );
        created = true;
      }
    }

    const opened = await handle.stat({ bigint: true });
    // lstat the same child path we opened so a followed final symlink cannot match.
    const named = await lstat(openedPath, { bigint: true });
    if (
      !opened.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      opened.dev !== named.dev ||
      opened.ino !== named.ino ||
      opened.nlink !== 1n ||
      named.nlink !== 1n
    ) {
      throw new Error("Path escapes the computer workspace");
    }
    await assertContainedFileHandle(handle, resolvedHome, parentHandle, containedParent, name);
    return handle;
  } catch (error) {
    if (created && handle) {
      const createdStat = await handle.stat({ bigint: true }).catch(() => undefined);
      let cleanupPath = openedPath;
      if (useWin32Relative) {
        try {
          cleanupPath = pathFromDirectoryFd(handle.fd);
        } catch {
          // Keep openedPath when GetFinalPathName is unavailable.
        }
      }
      await handle.close().catch(() => undefined);
      handle = undefined;
      // Only unlink if the path still names the inode we created.
      if (createdStat) {
        const present = await lstat(cleanupPath, { bigint: true }).catch(() => undefined);
        if (present && present.dev === createdStat.dev && present.ino === createdStat.ino) {
          await unlink(cleanupPath).catch(() => undefined);
        }
      }
    } else {
      await handle?.close().catch(() => undefined);
    }
    throw error;
  } finally {
    await parentHandle.close().catch(() => undefined);
  }
}

async function assertContainedDirectoryHandle(
  handle: ContainedHandle,
  pathToRecheck: string,
  resolvedHome: string,
  expected?: { dev: number; ino: number },
) {
  const after = await handle.stat();
  if (
    !after.isDirectory() ||
    (expected && (after.dev !== expected.dev || after.ino !== expected.ino))
  ) {
    throw new Error("Path escapes the computer workspace");
  }
  // Prefer fd-bound realpath so containment cannot diverge from the open handle.
  const resolved = await realpathFromFd(handle.fd);
  if (resolved) {
    const named = await lstat(resolved).catch(() => undefined);
    if (named?.isSymbolicLink() || !isAllowedDesktopPath(resolved, [resolvedHome])) {
      throw new Error("Path escapes the computer workspace");
    }
    const fully = await workspaceRealpath(resolved);
    if (!isAllowedDesktopPath(fully, [resolvedHome])) {
      throw new Error("Path escapes the computer workspace");
    }
    return fully;
  }
  // Pathname platforms: re-open the realpath immediately and require the same inode.
  const byPath = await realpath(pathToRecheck);
  if (!isAllowedDesktopPath(byPath, [resolvedHome])) {
    throw new Error("Path escapes the computer workspace");
  }
  const verify = await open(byPath, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    const verified = await verify.stat();
    if (!verified.isDirectory() || verified.dev !== after.dev || verified.ino !== after.ino) {
      throw new Error("Path escapes the computer workspace");
    }
  } finally {
    await verify.close().catch(() => undefined);
  }
  return byPath;
}

async function assertContainedFileHandle(
  handle: ContainedHandle,
  resolvedHome: string,
  parentHandle: ContainedHandle,
  parentPath: string,
  childName: string,
) {
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile() || opened.nlink !== 1n) {
    throw new Error("Path escapes the computer workspace");
  }
  const resolved = await realpathFromFd(handle.fd);
  if (resolved) {
    const named = await lstat(resolved, { bigint: true });
    if (
      named.isSymbolicLink() ||
      !named.isFile() ||
      named.dev !== opened.dev ||
      named.ino !== opened.ino ||
      named.nlink !== 1n ||
      !isAllowedDesktopPath(resolved, [resolvedHome])
    ) {
      throw new Error("Path escapes the computer workspace");
    }
    const fully = await workspaceRealpath(resolved);
    if (!isAllowedDesktopPath(fully, [resolvedHome])) {
      throw new Error("Path escapes the computer workspace");
    }
    return;
  }
  // Pathname platforms: the parent path must still name the held parent inode,
  // and re-opening the child through that path must yield the same file. A
  // junction swap for open + restore before the parent check would otherwise
  // leave an outside handle while the parent path looks inside again.
  const parentOpened = await parentHandle.stat();
  const parentNow = await stat(parentPath);
  if (
    !parentNow.isDirectory() ||
    parentNow.dev !== parentOpened.dev ||
    parentNow.ino !== parentOpened.ino
  ) {
    throw new Error("Path escapes the computer workspace");
  }
  const parentReal = await realpath(parentPath);
  if (!isAllowedDesktopPath(parentReal, [resolvedHome])) {
    throw new Error("Path escapes the computer workspace");
  }
  const verifyPath = path.join(parentReal, childName);
  const verify = await open(verifyPath, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const verified = await verify.stat({ bigint: true });
    const named = await lstat(verifyPath, { bigint: true });
    // Re-stat the write handle last so a hardlink planted during verify cannot
    // make an outside inode appear to live under the restored parent.
    const again = await handle.stat({ bigint: true });
    if (
      !verified.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      verified.dev !== opened.dev ||
      verified.ino !== opened.ino ||
      named.dev !== opened.dev ||
      named.ino !== opened.ino ||
      verified.nlink !== 1n ||
      named.nlink !== 1n ||
      again.dev !== opened.dev ||
      again.ino !== opened.ino ||
      again.nlink !== 1n
    ) {
      throw new Error("Path escapes the computer workspace");
    }
  } finally {
    await verify.close().catch(() => undefined);
  }
}

function childPathViaDirFd(fd: number, name: string) {
  if (process.platform === "linux") return `/proc/self/fd/${fd}/${name}`;
  return undefined;
}

async function realpathFromFd(fd: number) {
  if (process.platform === "linux") return realpath(`/proc/self/fd/${fd}`);
  if (win32NtRelativeAvailable()) return pathFromDirectoryFd(fd);
  return undefined;
}

async function workspaceRealpath(target: string) {
  return win32NtRelativeAvailable() ? resolveWin32FinalPath(target) : realpath(target);
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

async function* walkDesktopWorkspace(home: string, directory: string): AsyncIterable<PortableFile> {
  const target = await localWorkspaceTarget(home, directory, true);
  for (const entry of await readdir(target, { withFileTypes: true })) {
    const relative = normalizeWorkspacePath(directory ? `${directory}/${entry.name}` : entry.name);
    const child = await localWorkspaceTarget(home, relative, true).catch(() => null);
    if (!child) continue;
    const info = await stat(child);
    if (info.isDirectory()) {
      if (!shouldSkipPortableWorkspaceFolder(relative)) yield* walkDesktopWorkspace(home, relative);
    } else if (info.isFile() && !shouldSkipPortableWorkspaceFile(relative)) {
      yield {
        path: relative,
        content: new Uint8Array(await readFile(child)),
        executable: Boolean(info.mode & 0o100),
      };
    }
  }
}

function resolveExecuteCwd(requestCwd: string | undefined, home: string) {
  if (!requestCwd || requestCwd === "/home/ardurbot" || requestCwd === "/home/user") return home;
  return path.resolve(home, requestCwd);
}

/** How long the output of a finished command may stay open before its result is returned. */
const BACKGROUND_OUTPUT_GRACE_MS = 1_000;

/** Programs that finished commands left running, by process group, with their computer's folder. */
const leftBehind = new Map<number, string>();
let leftBehindCheck: ReturnType<typeof setInterval> | undefined;

/** End the programs left on one computer or, when this process goes, on every computer. */
function endLeftBehind(home?: string) {
  for (const [pid, owner] of leftBehind) {
    if (home !== undefined && owner !== home) continue;
    leftBehind.delete(pid);
    try {
      // Only the group: the number alone may belong to another program by now.
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is gone.
    }
  }
}

function endAllLeftBehind() {
  endLeftBehind();
}

/**
 * Remember what a finished command left running. Its output says nothing about that: a server may
 * write to a file, or close its output later. So the process group itself is asked.
 */
function ownLeftBehind(pid: number | undefined, home: string) {
  if (!pid || !groupRuns(pid)) return;
  leftBehind.set(pid, home);
  if (leftBehindCheck) return;
  process.once("exit", endAllLeftBehind);
  // A group that is gone must be forgotten soon: the system may give its number to another program.
  leftBehindCheck = setInterval(() => {
    for (const group of leftBehind.keys()) if (!groupRuns(group)) leftBehind.delete(group);
    if (leftBehind.size) return;
    clearInterval(leftBehindCheck);
    leftBehindCheck = undefined;
    process.off("exit", endAllLeftBehind);
  }, 5_000);
  leftBehindCheck.unref();
}

function groupRuns(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return hasErrorCode(error, "EPERM");
  }
}

/**
 * Read and drop what a program left in the background still writes: with nobody reading, it would
 * stop at its next line. The pause between two pieces keeps one that writes without end from
 * taking a processor for itself here.
 */
function drain(output: Readable | null) {
  if (!output) return;
  output.removeAllListeners("data");
  output.on("data", () => {
    output.pause();
    setTimeout(() => output.resume(), 100).unref();
  });
  output.resume();
  (output as Socket).unref?.();
}

function runCommand(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const notRun = (error: unknown) => ({
      stdout: "",
      stderr: `Command did not run: the host could not start the executable (${error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z_]+$/.test(error.code) ? error.code : "launch failed"}).`,
      code: 127,
    });
    if (signal.aborted) {
      resolve({ stdout: "", stderr: "Command did not run: command aborted.", code: 130 });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env,
        shell: false,
        // Nobody can type into a command. An open pipe would keep a command that reads its input
        // (cat, or rg without a path) waiting until the time limit. Bash also takes such a pipe for
        // a remote login and runs the person's .bashrc before every command.
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve(notRun(error));
      return;
    }
    const stdout = createBoundedCommandOutput();
    const outDecoder = new StringDecoder("utf8");
    const stderr = createBoundedCommandOutput();
    const errDecoder = new StringDecoder("utf8");
    let settled = false;
    let background: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { stdout: string; stderr: string; code: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(background);
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      resolve(result);
    };
    const terminate = (message: string, code: number) => {
      killProcessTree(child.pid, env);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const retained = stderr.value();
      stderr.push(`${retained && !retained.endsWith("\n") ? "\n" : ""}${appendLine("", message)}`);
      finish({ stdout: stdout.value(), stderr: stderr.value(), code });
    };
    const abort = () => terminate("command aborted", 130);
    const timeout = setTimeout(
      () => terminate(`command timed out after ${timeoutMs} ms`, 124),
      timeoutMs,
    );
    timeout.unref?.();
    signal.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!stdout.truncated) stdout.push(outDecoder.write(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (!stderr.truncated) stderr.push(errDecoder.write(chunk));
    });
    child.on("error", (error) => {
      finish(notRun(error));
    });
    const ended = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(background);
      if (settled) return;
      stdout.push(outDecoder.end());
      stderr.push(errDecoder.end());
      if (code === null)
        stderr.push(`Command stopped before completion (${signal ?? "unknown exit"}).`);
      finish({ stdout: stdout.value(), stderr: stderr.value(), code: code ?? 1 });
    };
    child.on("close", ended);
    // A program that the command left in the background, such as a web server, keeps the output
    // open. The command itself is over, so its result does not wait for that program.
    child.on("exit", (code, signal) => {
      // Windows has no process group to own such a program by, so there the command waits for it.
      if (process.platform === "win32") return;
      clearTimeout(timeout);
      ownLeftBehind(child.pid, home);
      background = setTimeout(() => {
        ended(code, signal);
        drain(child.stdout);
        drain(child.stderr);
      }, BACKGROUND_OUTPUT_GRACE_MS);
    });
    if (signal.aborted) abort();
  });
}

function killProcessTree(pid: number | undefined, env: NodeJS.ProcessEnv) {
  if (!pid) return;
  if (process.platform === "win32") {
    // stdio stays ignored: a detached one-shot process-tree killer owns no output.
    const killer = spawn(
      path.join(env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/pid", String(pid), "/t", "/f"],
      { stdio: "ignore", shell: false, windowsHide: true, env },
    );
    killer.on("error", () => undefined);
    killer.unref();
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process exited between the timeout and termination attempt.
    }
  }
}

function appendLine(existing: string, message: string) {
  return `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${message}\n`;
}
