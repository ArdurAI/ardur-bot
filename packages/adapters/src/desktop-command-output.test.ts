import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { COMMAND_OUTPUT_LIMIT, COMMAND_TRUNCATED } from "@ardurbot/core";
import { expect, it, vi } from "vitest";
import { DesktopSandboxProvider } from "./desktop-sandbox.js";

const environment = vi.hoisted(() => ({ home: undefined as string | undefined }));
vi.mock("@ardurbot/host-runtime/host-environment", async (original) => ({
  ...(await original<object>()),
  getHostEnvironment: async () => ({
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      ...(environment.home ? { HOME: environment.home } : {}),
    },
  }),
}));

it("bounds native command output at collection and records its actual working directory", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "command-output-")));
  try {
    const sandbox = new DesktopSandboxProvider({ root });
    const context = {
      operationId: "operation-1",
      traceId: "trace-1",
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    };
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "unused" }, context);
    const cwd = await sandbox.resolveCommandCwd(computer, "project", context);
    const events = [];
    for await (const event of sandbox.execute(
      computer,
      {
        argv: [
          "node",
          "-e",
          "process.stderr.write(process.cwd()); process.stdout.write('x'.repeat(1024 * 1024))",
        ],
        cwd: "project",
      },
      context,
    ))
      events.push(event);
    const stdout = events.find((event) => event.type === "stdout");
    expect(stdout?.type === "stdout" && stdout.data.length).toBeLessThan(COMMAND_OUTPUT_LIMIT + 40);
    expect(stdout?.type === "stdout" && stdout.data).toContain(COMMAND_TRUNCATED);
    expect(events).toContainEqual({ type: "stderr", data: cwd });
    expect(events).toContainEqual({ type: "exit", code: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("gives a command no input to wait for and does not run the person's .bashrc", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "command-input-")));
  environment.home = root;
  try {
    await writeFile(path.join(root, ".bashrc"), "echo from-bashrc >&2\n");
    const sandbox = new DesktopSandboxProvider({ root: path.join(root, "data") });
    const context = {
      operationId: "operation-1",
      traceId: "trace-1",
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    };
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "unused" }, context);
    const events = [];
    for await (const event of sandbox.execute(
      computer,
      { argv: ["bash", "-c", "cat && echo done"], timeoutMs: 3_000 },
      context,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "stdout", data: "done\n" },
      { type: "exit", code: 0 },
    ]);
  } finally {
    environment.home = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

it("returns the result of a command that leaves a program running in the background", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "command-background-")));
  const file = path.join(root, "alive");
  try {
    const sandbox = new DesktopSandboxProvider({ root: path.join(root, "data") });
    const context = {
      operationId: "operation-1",
      traceId: "trace-1",
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    };
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "unused" }, context);
    const events = [];
    const started = Date.now();
    for await (const event of sandbox.execute(
      computer,
      {
        argv: [
          "bash",
          "-c",
          `(sleep 3; echo still-talking && echo yes > '${file}'; exit) & echo started`,
        ],
        timeoutMs: 10_000,
      },
      context,
    ))
      events.push(event);
    expect(Date.now() - started).toBeLessThan(2_800);
    expect(events).toEqual([
      { type: "stdout", data: "started\n" },
      { type: "exit", code: 0 },
    ]);
    // The program goes on, also after it has written another line.
    await vi.waitFor(async () => expect(await readFile(file, "utf8")).toBe("yes\n"), {
      timeout: 5_000,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("ends a program left in the background with its computer, and is not kept busy by it", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "command-left-")));
  try {
    const sandbox = new DesktopSandboxProvider({ root: path.join(root, "data") });
    const context = {
      operationId: "operation-1",
      traceId: "trace-1",
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    };
    const start = async (botId: string, command: string) => {
      const computer = await sandbox.provision({ botId, homePath: "unused" }, context);
      let pid = "";
      for await (const event of sandbox.execute(
        computer,
        { argv: ["bash", "-c", `${command} & echo $!`], timeoutMs: 10_000 },
        context,
      ))
        if (event.type === "stdout") pid += event.data;
      return { computer, pid: Number(pid) };
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const first = await start("bot-1", "yes >&2");
    // The usual way to start a server: nothing of it is left to read here.
    const second = await start("bot-2", "sleep 60 > /dev/null 2>&1");
    expect([alive(first.pid), alive(second.pid)]).toEqual([true, true]);

    const before = process.cpuUsage();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const used = process.cpuUsage(before);
    expect((used.user + used.system) / 1_000).toBeLessThan(500);

    await sandbox.destroy(first.computer, context);
    await vi.waitFor(() => expect(alive(first.pid)).toBe(false));
    expect(alive(second.pid)).toBe(true);
    await sandbox.stop(second.computer, context);
    await vi.waitFor(() => expect(alive(second.pid)).toBe(false));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
