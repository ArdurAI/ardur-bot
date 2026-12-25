import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { IPty } from "node-pty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  linuxHostTerminalFactory,
  linuxProcessSnapshot,
  parseLinuxProcessStat,
} from "./host-terminal-pty-linux.js";

function stat(pid = 100, comm = "shell (with) spaces", state = "S", birth = "1234567890123") {
  return `${pid} (${comm}) ${[state, "1", `${pid}`, `${pid}`, ...Array(15).fill("0"), birth, "0"].join(" ")}\n`;
}
it("parses numeric ancestry, session and exact birth ticks despite spaces and parentheses", () => {
  expect(parseLinuxProcessStat(stat())).toEqual({
    pid: 100,
    parent: 1,
    group: 100,
    session: 100,
    birth: "1234567890123",
    zombie: false,
  });
  expect(parseLinuxProcessStat(stat(101, "a)b (c", "Z")).zombie).toBe(true);
});
it.each(["", "100 (shell) S 1 100", stat(0), stat(100, "shell", "S", "bad")])(
  "refuses malformed stat metadata: %s",
  (value) => {
    expect(() => parseLinuxProcessStat(value)).toThrow("Invalid terminal process lookup");
  },
);
it("reads only stat metadata, ignores vanished entries and refuses malformed or mismatched entries", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "host-proc-fixture-"));
  try {
    for (const name of ["100", "101", "self"]) await mkdir(path.join(root, name));
    await writeFile(path.join(root, "100/stat"), stat());
    await writeFile(path.join(root, "self/stat"), "never read");
    expect(await linuxProcessSnapshot(2000, root)).toEqual([parseLinuxProcessStat(stat())]);
    await writeFile(path.join(root, "101/stat"), "malformed");
    await expect(linuxProcessSnapshot(2000, root)).rejects.toThrow("lookup failed");
    await writeFile(path.join(root, "101/stat"), stat(102));
    await expect(linuxProcessSnapshot(2000, root)).rejects.toThrow("lookup failed");
    await expect(linuxProcessSnapshot(0, root)).rejects.toThrow("timed out");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("Linux terminal session leadership", () => {
  const leader = parseLinuxProcessStat(stat());
  const inherited = { ...leader, session: 99, group: 99 };
  const zombie = { ...leader, zombie: true };
  const worker = { ...leader, pid: 101, parent: 1, group: 101, birth: "1234567890125" };
  const refusal = new Error("Terminal shell is not a session leader.");

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function fixture() {
    const child = { pid: 100, pause: vi.fn(), onExit: vi.fn(), kill: vi.fn() };
    const snapshot = vi.fn(async () => [leader]);
    const signal = vi.fn();
    const factory = linuxHostTerminalFactory(
      { spawn: () => child as unknown as IPty },
      { requireSessionLeader: true, snapshot, signal },
    );
    const open = () =>
      factory({ paths: [], ports: [], sockets: [] }).spawn("/bin/sh", "/fixture", {}, 80, 24);
    return { child, snapshot, signal, open };
  }

  it("waits for the same shell to lead both its session and its group", async () => {
    const { child, snapshot, signal, open } = fixture();
    const early = { ...inherited, pid: 101, parent: 100, birth: "11" };
    const member = { ...leader, pid: 102, group: 102, birth: "12" };
    snapshot
      .mockResolvedValueOnce([inherited, early])
      .mockResolvedValueOnce([{ ...leader, group: 99 }])
      .mockResolvedValueOnce([leader, member]);
    const [terminal] = await Promise.all([open(), vi.advanceTimersByTimeAsync(100)]);
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(child.kill).not.toHaveBeenCalled();

    // After shell exit, only the member from the confirmed snapshot is owned.
    snapshot.mockResolvedValueOnce([{ ...early, parent: 1 }, member]).mockResolvedValue([]);
    await Promise.all([terminal.killTree(), vi.advanceTimersByTimeAsync(100)]);
    expect(signal).toHaveBeenCalledExactlyOnceWith(102, "SIGTERM");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a zombie leader's reparented worker for exit cleanup", async () => {
    const { child, snapshot, signal, open } = fixture();
    snapshot
      .mockResolvedValueOnce([zombie, worker])
      .mockResolvedValueOnce([worker])
      .mockResolvedValue([]);
    const terminal = await open();
    child.onExit.mock.calls[0]![0]();
    const cleanup = new Promise<void>((resolve) => {
      terminal.onExit(() => resolve(terminal.killTree()));
    });
    await Promise.all([cleanup, vi.advanceTimersByTimeAsync(100)]);
    expect(signal).toHaveBeenCalledExactlyOnceWith(worker.pid, "SIGTERM");
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not adopt older session members or signal a reused worker PID", async () => {
    const { child, snapshot, signal, open } = fixture();
    const older = { ...worker, pid: 102, group: 102, birth: "1234567890122" };
    snapshot
      .mockResolvedValueOnce([zombie, worker, older])
      .mockResolvedValueOnce([zombie, { ...worker, birth: "1234567890126" }, older])
      .mockResolvedValue([]);
    const terminal = await open();
    await Promise.all([terminal.killTree(), vi.advanceTimersByTimeAsync(100)]);
    expect(signal).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds retries for a non-leader and kills only its PTY", async () => {
    const { child, snapshot, signal, open } = fixture();
    snapshot.mockResolvedValue([{ ...leader, session: 99 }]);
    const rejected = expect(open()).rejects.toEqual(refusal);
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(snapshot).toHaveBeenCalledTimes(4);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(signal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("limits a stalled recheck to the remaining time", async () => {
    const { snapshot, signal, open } = fixture();
    snapshot.mockResolvedValueOnce([inherited]).mockReturnValueOnce(new Promise(() => {}));
    const rejected = expect(open()).rejects.toMatchObject({
      message: refusal.message,
      cause: new Error("Terminal process lookup timed out."),
    });
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(signal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a confirmed leader when the shell exits while the first snapshot is read", async () => {
    const { child, snapshot, signal, open } = fixture();
    let finish!: (rows: (typeof leader)[]) => void;
    snapshot.mockReturnValueOnce(
      new Promise<(typeof leader)[]>((resolve) => {
        finish = resolve;
      }),
    );
    const opened = open();
    await vi.advanceTimersByTimeAsync(0);
    child.onExit.mock.calls[0]![0]();
    finish([leader, worker]);
    await expect(opened).resolves.toBeDefined();
    expect(child.kill).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalledWith(leader.pid, expect.anything());
  });

  it("stops on PTY exit even if the next snapshot would show a leader", async () => {
    const { child, snapshot, signal, open } = fixture();
    snapshot.mockResolvedValueOnce([inherited]);
    const rejected = expect(open()).rejects.toEqual(refusal);
    await vi.advanceTimersByTimeAsync(1);
    child.onExit.mock.calls[0]![0]();
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(snapshot).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { reason: "an absent initial shell", snapshots: [[worker]] },
    { reason: "a zombie outside its own group", snapshots: [[{ ...zombie, group: 99 }, worker]] },
    { reason: "a zombie with another session", snapshots: [[{ ...zombie, session: 99 }, worker]] },
    {
      reason: "PID reuse",
      snapshots: [[inherited], [{ ...leader, birth: "1234567890124" }, worker]],
    },
    { reason: "a different PID", snapshots: [[inherited], [{ ...leader, pid: 101 }]] },
    { reason: "shell disappearance", snapshots: [[inherited], []] },
    { reason: "a zombie shell", snapshots: [[inherited], [{ ...leader, zombie: true }]] },
  ])("stops immediately without signaling on $reason", async ({ snapshots }) => {
    const { child, snapshot, signal, open } = fixture();
    for (const rows of snapshots) snapshot.mockResolvedValueOnce(rows);
    const rejected = expect(open()).rejects.toEqual(refusal);
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(snapshot).toHaveBeenCalledTimes(snapshots.length);
    expect(child.kill).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("tracks reparented members of the original session without adopting another session", async () => {
  vi.useFakeTimers();
  const root = parseLinuxProcessStat(stat());
  const member = { ...root, pid: 101, parent: 1, group: 101, birth: "child" };
  const foreign = { ...root, pid: 900, parent: 1, group: 900, session: 900, birth: "foreign" };
  let rows = [root];
  const operations = {
    requireSessionLeader: true,
    snapshot: vi.fn(async () => rows),
    signal: vi.fn(),
  };
  const child = { pid: 100, pause: vi.fn(), onExit: vi.fn(), kill: vi.fn() };
  const terminal = await linuxHostTerminalFactory(
    { spawn: () => child as unknown as IPty },
    operations,
  )({ paths: [], ports: [], sockets: [] }).spawn("/bin/sh", "/fixture", {}, 80, 24);
  try {
    rows = [root, member, foreign];
    const cleanup = terminal.killTree();
    await vi.advanceTimersByTimeAsync(0);
    expect(operations.signal.mock.calls).toEqual([
      [-100, "SIGTERM"],
      [101, "SIGTERM"],
    ]);
    rows = [foreign];
    await vi.advanceTimersByTimeAsync(100);
    await cleanup;
    expect(operations.signal.mock.calls.some(([pid]) => pid === 900 || pid === -900)).toBe(false);
  } finally {
    rows = [];
    await terminal.killTree();
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});
