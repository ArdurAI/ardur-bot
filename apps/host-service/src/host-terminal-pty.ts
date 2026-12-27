import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import type { HostGuardrailConfig } from "@ardurbot/host-runtime/host-guardrails";
import {
  resolveGuardrailPaths,
  SEATBELT_BINARY,
  seatbeltProfile,
} from "@ardurbot/host-runtime/host-guardrails";
import type {
  GuardedHostTerminalFactory,
  HostTerminalProcess,
} from "@ardurbot/host-runtime/host-terminal";
import { TERMINAL_CLEANUP_DEADLINE_MS } from "@ardurbot/host-runtime/terminal-cleanup";
import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from "node-pty";

export interface PtyModule {
  spawn(file: string, args: string[], options: IPtyForkOptions | IWindowsPtyForkOptions): IPty;
}

/** Load only explicitly supported native targets; this does not enable admission. */
export function loadHostPty(
  bundleFile = typeof __filename === "string" && __filename.endsWith(".cjs")
    ? __filename
    : undefined,
): PtyModule | undefined {
  if (!["darwin", "linux", "win32"].includes(process.platform)) return undefined;
  if (process.arch !== "arm64" && process.arch !== "x64") return undefined;
  const require = createRequire(bundleFile ?? import.meta.url);
  return require(
    bundleFile
      ? path.join(
          path.dirname(bundleFile),
          "native",
          `${process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux"}_${process.arch}`,
          "node-pty",
        )
      : "node-pty",
  ) as PtyModule;
}

export function loadDarwinPty(bundleFile?: string): PtyModule | undefined {
  return process.platform === "darwin" ? loadHostPty(bundleFile) : undefined;
}

export type ProcessIdentity = {
  pid: number;
  parent: number;
  group: number;
  birth: string;
  zombie: boolean;
  session?: number;
};
export interface TreeOperations {
  snapshot(timeoutMs: number): Promise<ProcessIdentity[]>;
  requireSessionLeader?: boolean;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
}

/** Metadata only: no command arguments or environments are read or logged. */
export function darwinProcessSnapshot(timeoutMs: number): Promise<ProcessIdentity[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "/bin/ps",
      ["-axo", "pid=,ppid=,pgid=,stat=,lstart="],
      {
        timeout: Math.max(1, timeoutMs),
        maxBuffer: 2 * 1024 * 1024,
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      },
      (error, stdout) => {
        if (error) return reject(new Error("Terminal process lookup failed."));
        const rows: ProcessIdentity[] = [];
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
          if (!match) return reject(new Error("Invalid terminal process lookup."));
          rows.push({
            pid: Number(match[1]),
            parent: Number(match[2]),
            group: Number(match[3]),
            zombie: match[4]!.startsWith("Z"),
            birth: match[5]!,
          });
        }
        resolve(rows);
      },
    );
  });
}

const systemTree: TreeOperations = {
  snapshot: darwinProcessSnapshot,
  signal: (pid, signal) => {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  },
};
// At most two background listings per second, shared across all open terminals.
// Schedule after completion so slow lookups cannot pile up under load.
const POLL_MS = 500;
const LOOKUP_TIMEOUT_MS = 2000;
const SESSION_LEADER_RETRY_MS = [5, 15, 30];
const SESSION_LEADER_DEADLINE_MS = 100;
const SESSION_LEADER_REFUSAL = "Terminal shell is not a session leader.";
const CLEANUP_RETRY_MS = 100;
const TERM_GRACE_MS = 1500;
// Finish before the provider's outer deadline so rejection retains the closing session.
const TREE_DEADLINE_MS = TERMINAL_CLEANUP_DEADLINE_MS - 500;

async function processSnapshot(operations: TreeOperations, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operations.snapshot(timeoutMs),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Terminal process lookup timed out.")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class PosixPoller {
  private readonly trees = new Set<PosixTree>();
  private timer?: ReturnType<typeof setTimeout>;
  private polling = false;
  constructor(private readonly operations: TreeOperations) {}
  add(tree: PosixTree) {
    this.trees.add(tree);
    this.poll();
  }
  remove(tree: PosixTree) {
    this.trees.delete(tree);
    if (!this.trees.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
  private poll() {
    if (!this.trees.size || this.timer || this.polling) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.polling = true;
      void processSnapshot(this.operations, LOOKUP_TIMEOUT_MS)
        .then((rows) => {
          for (const tree of this.trees) {
            try {
              tree.observe(rows);
            } catch {
              // A tracker failure must not prevent observation of other terminals.
            }
          }
        })
        // A background observation gap is not evidence that cleanup failed.
        // Termination always makes fresh, deadline-bound lookups.
        .catch(() => {})
        .finally(() => {
          this.polling = false;
          this.poll();
        });
    }, POLL_MS);
    this.timer.unref();
  }
}

const pollers = new WeakMap<TreeOperations, PosixPoller>();
function sharedPoller(operations: TreeOperations) {
  let poller = pollers.get(operations);
  if (!poller) {
    poller = new PosixPoller(operations);
    pollers.set(operations, poller);
  }
  return poller;
}

/** Tracks descendants while their parent links still exist, including across shell exit. */
class PosixTree {
  private readonly owned = new Map<number, string>();
  private rootSeen = false;
  private initialZombieBirth?: bigint;
  private cleanup?: Promise<void>;
  shellExited = false;
  constructor(
    private readonly root: number,
    private readonly operations: TreeOperations,
    private readonly poller: PosixPoller = sharedPoller(operations),
  ) {
    if (!Number.isSafeInteger(root) || root <= 1) throw new Error("Invalid terminal PID.");
  }
  async start() {
    // A background snapshot may have started before this shell was spawned.
    const initial = await processSnapshot(this.operations, LOOKUP_TIMEOUT_MS);
    const rows = this.operations.requireSessionLeader
      ? await this.sessionLeaderSnapshot(initial)
      : initial;
    this.observe(rows);
    // A shell that already exited must not be adopted later through PID reuse.
    this.rootSeen = true;
    this.poller.add(this);
  }
  private async sessionLeaderSnapshot(initial: ProcessIdentity[]) {
    // Linux forkpty can return to the parent before the child calls setsid.
    // Pin the first birth tick and only adopt descendants from a confirmed snapshot.
    const deadline = performance.now() + SESSION_LEADER_DEADLINE_MS;
    let rows = initial;
    let root = rows.find((row) => row.pid === this.root);
    const birth = root?.birth;
    for (let retry = 0; ; retry++) {
      const leader = root?.session === this.root && root.group === this.root;
      if (!root || root.zombie || root.birth !== birth) {
        // node-pty's kill targets the numeric PID, which may now belong to someone else.
        this.shellExited = true;
        // A leader already dead at first sight still identifies its session for exit cleanup.
        if (retry === 0 && root?.zombie && leader) {
          this.initialZombieBirth = BigInt(root.birth);
          return rows;
        }
        break;
      }
      // A snapshot that confirms the pinned shell as leader stays valid for cleanup even if
      // the exit callback fired while it was being read.
      if (leader) return rows;
      if (this.shellExited || performance.now() >= deadline) break;

      const delay = SESSION_LEADER_RETRY_MS[retry];
      if (delay === undefined || performance.now() + delay >= deadline) break;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      const remaining = Math.floor(deadline - performance.now());
      if (this.shellExited || remaining <= 0) break;
      try {
        rows = await processSnapshot(this.operations, remaining);
      } catch (cause) {
        throw new Error(SESSION_LEADER_REFUSAL, { cause });
      }
      root = rows.find((row) => row.pid === this.root);
    }
    throw new Error(SESSION_LEADER_REFUSAL);
  }
  observe(rows: ProcessIdentity[]) {
    const root = rows.find((row) => row.pid === this.root);
    if (!this.rootSeen && root) {
      this.rootSeen = true;
      this.owned.set(root.pid, root.birth);
    }
    // Only live, same-identity ancestors can establish new ownership. A reused PID
    // must never turn its new children into terminal descendants.
    const live = new Set(
      rows.filter((row) => this.owned.get(row.pid) === row.birth).map((r) => r.pid),
    );
    // Session adoption is safe against PID reuse: the kernel does not hand out a PID
    // while live processes still use it as their session ID, so while an owned member
    // keeps this session, no unrelated leader can start a session with the same ID.
    const ownSession =
      this.operations.requireSessionLeader &&
      rows.some((row) => live.has(row.pid) && row.session === this.root);
    let added = true;
    while (added) {
      added = false;
      for (const row of rows) {
        if (row.pid <= 1 || live.has(row.pid)) continue;
        if (!live.has(row.parent) && !(ownSession && row.session === this.root)) continue;
        if (this.initialZombieBirth !== undefined && BigInt(row.birth) < this.initialZombieBirth)
          continue;
        if (this.owned.has(row.pid) && this.owned.get(row.pid) !== row.birth) continue;
        if (this.owned.size >= 4096)
          throw new Error("Terminal process tree exceeds tracking limit.");
        this.owned.set(row.pid, row.birth);
        live.add(row.pid);
        added = true;
      }
    }
    // Polling cannot discover a child that detaches and reparents entirely between
    // observations. Capability admission stays off pending stronger containment.
  }
  killTree() {
    if (this.cleanup) return this.cleanup;
    this.poller.remove(this);
    this.cleanup = this.terminate().catch((error) => {
      this.cleanup = undefined;
      throw error;
    });
    return this.cleanup;
  }
  private async terminate() {
    const started = Date.now();
    let termSent = false;
    const termed = new Set<number>();
    for (;;) {
      const remaining = TREE_DEADLINE_MS - (Date.now() - started);
      if (remaining <= 0) throw new Error("Terminal process tree is still closing.");
      let rows: ProcessIdentity[];
      try {
        // Do not reuse a background lookup started before termination.
        rows = await processSnapshot(this.operations, Math.min(LOOKUP_TIMEOUT_MS, remaining));
        this.observe(rows);
      } catch {
        const retryRemaining = TREE_DEADLINE_MS - (Date.now() - started);
        if (retryRemaining > 0)
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(CLEANUP_RETRY_MS, retryRemaining)),
          );
        continue;
      }
      if (Date.now() - started >= TREE_DEADLINE_MS)
        throw new Error("Terminal process tree is still closing.");
      const live = rows.filter((row) => this.owned.get(row.pid) === row.birth && !row.zombie);
      const group = rows.filter((row) => row.group === this.root && !row.zombie);
      if (!live.length && !group.length) return;
      const signal = Date.now() - started >= TERM_GRACE_MS ? "SIGKILL" : "SIGTERM";
      if (!termSent || signal === "SIGKILL") {
        // The PTY creates a new session/group. Signal it only if every member is
        // a proven descendant. Then also signal tracked children that left it.
        const safeGroup =
          group.length > 0 && group.every((row) => this.owned.get(row.pid) === row.birth);
        if (safeGroup) this.operations.signal(-this.root, signal);
        for (const row of live) {
          if (row.group !== this.root || !safeGroup) this.operations.signal(row.pid, signal);
          termed.add(row.pid);
        }
        termSent = true;
      } else {
        // A child born during TERM grace needs its own TERM before escalation.
        for (const row of live)
          if (!termed.has(row.pid)) {
            this.operations.signal(row.pid, "SIGTERM");
            termed.add(row.pid);
          }
      }
      const retryRemaining = TREE_DEADLINE_MS - (Date.now() - started);
      if (retryRemaining > 0)
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(CLEANUP_RETRY_MS, retryRemaining)),
        );
    }
  }
}

/** Register listeners before the first asynchronous ancestry lookup. */
export async function trackedPosixTerminal(child: IPty, operations: TreeOperations) {
  const tree = new PosixTree(child.pid, operations);
  const terminal = terminalProcess(
    child,
    () => tree.killTree(),
    undefined,
    () => {
      tree.shellExited = true;
    },
  );
  try {
    await tree.start();
  } catch (error) {
    try {
      if (!tree.shellExited) child.kill("SIGKILL");
    } catch (killError) {
      if ((killError as NodeJS.ErrnoException).code !== "ESRCH") throw killError;
    }
    throw error;
  }
  return terminal;
}

/** Keep lifecycle and stream behavior identical across native backends. */
export function terminalProcess(
  child: IPty,
  cleanup: () => Promise<void>,
  write: (bytes: Uint8Array) => void = (bytes) => child.write(Buffer.from(bytes)),
  exit: () => void = () => {},
): HostTerminalProcess {
  child.pause();
  let exited = false;
  const exits = new Set<() => void>();
  child.onExit(() => {
    exited = true;
    exit();
    for (const listener of exits) listener();
  });
  let closing = false;
  return {
    write(bytes) {
      if (closing || exited) throw new Error("Terminal process is closing.");
      write(bytes);
    },
    resize(columns, lines) {
      if (closing || exited) throw new Error("Terminal process is closing.");
      child.resize(columns, lines);
    },
    onData(listener) {
      const subscription = child.onData((data) => listener(Buffer.from(data)));
      child.resume();
      return () => subscription.dispose();
    },
    onExit(listener) {
      exits.add(listener);
      if (exited) listener();
      return () => exits.delete(listener);
    },
    killTree() {
      closing = true;
      return cleanup();
    },
  };
}

/** The composition root may inject this factory only after platform admission is enabled. */
export function darwinHostTerminalFactory(
  pty: PtyModule,
  operations: TreeOperations = systemTree,
): GuardedHostTerminalFactory {
  return (guard: HostGuardrailConfig) => ({
    async spawn(shell, cwd, env, cols, rows): Promise<HostTerminalProcess> {
      const profile = seatbeltProfile({
        paths: await resolveGuardrailPaths(guard.paths),
        ports: guard.ports,
        sockets: await resolveGuardrailPaths(guard.sockets),
      });
      const child = pty.spawn(SEATBELT_BINARY, ["-p", profile, shell, "-l"], {
        cwd,
        env: { ...env },
        cols,
        rows,
        name: "xterm-256color",
        encoding: null,
      });
      return trackedPosixTerminal(child, operations);
    },
  });
}

export function macOSHostTerminalFactory(): GuardedHostTerminalFactory | undefined {
  const pty = loadDarwinPty();
  return pty ? darwinHostTerminalFactory(pty) : undefined;
}
