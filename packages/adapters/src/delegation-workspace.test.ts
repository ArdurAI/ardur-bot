import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, ComputerRef, SandboxProvider } from "@ardurbot/adapter-kit";
import type { PrismaClient } from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import { ComputerBusyError } from "./computer-lifecycle.js";
import { DELEGATION_WORKSPACE_SCRIPT, prepareDelegationWorkspace } from "./delegation-workspace.js";
import { HUMAN_TERMINAL_CONTROL } from "./terminal-ownership.js";

it("creates a durable task-owned workspace through positional sandbox arguments and reuses it", async () => {
  const row = { rootTaskId: "root", workspacePath: null as string | null };
  const update = vi.fn(async ({ data }) => {
    row.workspacePath = data.workspacePath;
  });
  const execute = vi.fn(async function* (_computer: ComputerRef, _input: { argv: string[] }) {
    yield { type: "stdout", data: "worktree" };
    yield { type: "exit", code: 0 };
  });
  const db = {
    delegation: { findUniqueOrThrow: vi.fn(async () => row), update },
  } as unknown as PrismaClient;
  const sandbox = { execute } as unknown as SandboxProvider;
  const context = {} as AdapterContext,
    computer = {} as ComputerRef;
  const source = "repo with spaces";
  expect(await prepareDelegationWorkspace(db, sandbox, computer, context, "handoff", source)).toBe(
    "tasks/root/handoff",
  );
  expect(update).toHaveBeenCalledWith({
    where: { id: "handoff" },
    data: { workspacePath: "tasks/root/handoff", workspaceKind: "worktree" },
  });
  expect(execute.mock.calls[0]?.[1]).toMatchObject({
    argv: ["bash", "-c", expect.any(String), "task-workspace", source, "tasks/root/handoff"],
  });
  await prepareDelegationWorkspace(db, sandbox, computer, context, "handoff", source);
  expect(execute).toHaveBeenCalledOnce();
});

it("lets a task wait while a person has a terminal open, and fails for another reason", async () => {
  const db = {
    delegation: { findUniqueOrThrow: vi.fn(async () => ({ rootTaskId: "root" })) },
  } as unknown as PrismaClient;
  const prepare = (reason: string) => {
    const execute = async function* () {
      yield { type: "stderr", data: reason };
      yield { type: "exit", code: 1 };
    };
    const sandbox = { execute } as unknown as SandboxProvider;
    const context = {} as AdapterContext;
    return prepareDelegationWorkspace(db, sandbox, {} as ComputerRef, context, "handoff", ".");
  };
  await expect(prepare(HUMAN_TERMINAL_CONTROL)).rejects.toThrow(ComputerBusyError);
  await expect(prepare("No space left on device")).rejects.toThrow("could not be prepared");
});

describe("the repository a helper starts from", () => {
  // The developer's own Git settings, such as signed commits, stay out of it.
  const env = {
    PATH: process.env.PATH,
    HOME: "/nonexistent",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
  function repository(folder: string, file: string) {
    mkdirSync(folder, { recursive: true });
    git(folder, "init", "-q");
    writeFileSync(path.join(folder, file), "green");
    git(folder, "add", file);
    git(folder, "commit", "-qm", "tea");
  }
  /** A computer folder inside a home folder that its owner keeps in Git. */
  function fixture(run: (home: string, computer: string) => void) {
    const home = mkdtempSync(path.join(tmpdir(), "delegation: "));
    try {
      repository(home, "private.txt");
      const computer = path.join(home, "app/computer");
      mkdirSync(path.join(computer, "bots/one"), { recursive: true });
      run(home, computer);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  const prepare = (computer: string, source: string, target: string) =>
    execFileSync("bash", ["-c", DELEGATION_WORKSPACE_SCRIPT, "task-workspace", source, target], {
      cwd: computer,
      env,
      encoding: "utf8",
    });

  it.each([".", "bots/one"])("is never one above the source %s", (source) => {
    fixture((home, computer) => {
      expect(prepare(computer, source, "tasks/a/b")).toBe("artifacts");
      expect(existsSync(path.join(computer, "tasks/a/b/private.txt"))).toBe(false);
      expect(existsSync(path.join(home, ".git/worktrees"))).toBe(false);
      // An unfinished repository of the bot does not lead to the one above either.
      mkdirSync(path.join(computer, source, ".git"));
      expect(prepare(computer, source, "tasks/a/c")).toBe("artifacts");
    });
  });
  it("is the bot's own one, also for a helper of a helper", () => {
    fixture((_home, computer) => {
      repository(path.join(computer, "bots/one"), "tea.txt");
      expect(prepare(computer, "bots/one", "tasks/a/b")).toBe("worktree");
      expect(prepare(computer, "tasks/a/b", "tasks/a/c")).toBe("worktree");
      expect(readFileSync(path.join(computer, "tasks/a/c/tea.txt"), "utf8")).toBe("green");
      expect(prepare(computer, "bots/one", "tasks/a/b")).toBe("worktree");
    });
  });
});
