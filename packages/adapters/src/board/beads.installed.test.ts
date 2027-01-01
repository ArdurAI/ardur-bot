import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BoardRun, BoardWorkspace } from "@ardurbot/contracts/board";
import { BEADS_VERSION } from "@ardurbot/contracts/board";
import { BoardRunner } from "@ardurbot/host-runtime/board/runner";
import { expect, it } from "vitest";
import { BeadsBoardProvider } from "./beads.js";
import { goalBoardMarker } from "./goal-delivery-key.js";

/** The other tests use a stand-in. These need the real program on the PATH; CI installs it. */
const installed = process.env.ARDURBOT_TEST_BEADS === "1";
/** A newer Beads that is not on the PATH. */
const newer = process.env.ARDURBOT_TEST_NEWER_BEADS;

async function boardHere() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "board-installed-")));
  const runner = new BoardRunner({
    root,
    hostRoots: [],
    environment: async () => ({ PATH: process.env.PATH, HOME: root }),
  });
  const run = (request: BoardRun) => runner.run(request, "space");
  const workspace: BoardWorkspace = {
    id: "workspace",
    kind: "space",
    name: "Board",
    path: path.join(root, "board", "space"),
    prefix: "tea",
    enabled: true,
    isDefault: true,
    allowAllBots: true,
    allowedBotIds: [],
    initialized: true,
  };
  const board = new BeadsBoardProvider({ workspace, actor: "Owner", run });
  return { root, run, workspace, board };
}

it.runIf(installed)("does what the Board needs", { timeout: 180_000 }, async () => {
  const { root, run, workspace, board } = await boardHere();
  const ids = (items: { id: string }[]) => items.map((item) => item.id).sort();
  try {
    const target = { workspaceId: workspace.id, workspace: { kind: "space" as const } };
    const started = { action: "init" as const, argv: [], actor: "Owner", prefix: "tea" };
    expect(await run({ ...started, ...target })).toMatchObject({
      ok: true,
      version: BEADS_VERSION,
    });
    expect(await board.listWorkspaces()).toMatchObject([{ prefix: "tea", initialized: true }]);

    const evening = await board.create({ title: "Tea evening", type: "epic", priority: 2 });
    const boil = await board.create({
      title: "Boil water",
      description: "Ninety degrees.",
      acceptanceCriteria: "It steams.",
      type: "task",
      priority: 1,
      labels: ["kitchen"],
      estimateMinutes: 5,
      dueAt: "2037-02-01T09:00:00Z",
      externalRef: "tea-1",
      parent: evening.id,
    });
    expect(boil).toMatchObject({
      title: "Boil water",
      description: "Ninety degrees.",
      acceptanceCriteria: "It steams.",
      status: "open",
      priority: 1,
      labels: ["kitchen"],
      estimateMinutes: 5,
      externalRef: "tea-1",
      parent: evening.id,
    });
    expect(new Date(boil.dueAt!).toISOString()).toBe("2037-02-01T09:00:00.000Z");
    const pour = await board.create({
      title: "Pour tea",
      type: "story",
      priority: 2,
      dependencies: [{ id: boil.id, type: "blocks" }],
      closeWhenDone: true,
    });
    expect(pour).toMatchObject({
      type: "story",
      closeWhenDone: true,
      dependencies: [{ id: boil.id, type: "blocks", direction: "outgoing" }],
    });
    expect(ids(await board.list())).toEqual(ids([evening, boil, pour]));
    expect(ids(await board.ready({ type: "task" }))).toEqual([boil.id]);
    expect(ids(await board.blocked())).toEqual([pour.id]);
    expect(ids(await board.search("Pour"))).toEqual([pour.id]);
    expect((await board.graph()).edges).toContainEqual({
      from: pour.id,
      to: boil.id,
      type: "blocks",
    });

    expect(await board.claim({ label: "kitchen" }, "Chief")).toMatchObject({
      id: boil.id,
      status: "in_progress",
      assignee: "Chief",
    });
    expect(await board.comment(boil.id, "--hot, and ready")).toMatchObject({
      text: "--hot, and ready",
    });
    const filing = { runId: "run1", botId: "bot1", botName: "Chief" };
    expect((await board.noteFiling(boil.id, filing)).filedBy).toMatchObject(filing);
    const changed = await board.update(boil.id, {
      title: "Boil fresh water",
      labels: ["kitchen", "hot"],
      dueAt: null,
    });
    expect(changed).toMatchObject({ title: "Boil fresh water", dueAt: null });
    expect([...changed.labels].sort()).toEqual(["hot", "kitchen"]);
    expect(changed.comments).toHaveLength(1);

    expect(await board.close([boil.id], "It steams")).toMatchObject([{ status: "closed" }]);
    expect(await board.show(boil.id)).toMatchObject({
      status: "closed",
      closeReason: "It steams",
    });
    expect(ids(await board.ready({ type: "story" }))).toEqual([pour.id]);
    const delivery = {
      itemId: pour.id,
      hash: "0123456789abcdef",
      generation: 1,
      comment: `${goalBoardMarker("0123456789abcdef")} Tea is served.`,
      close: true,
      closeReason: "Goal completed",
    };
    expect(await board.deliverKeyed(delivery)).toMatchObject({ closedByThisDelivery: true });
    expect(await board.deliverKeyed(delivery)).toMatchObject({
      closedByThisDelivery: false,
      alreadyClosed: true,
    });
    expect((await board.show(pour.id)).comments).toHaveLength(1);
    expect((await board.update(pour.id, { status: "open" })).status).toBe("open");
    const exported = await board.export();
    expect(exported.content).toContain("Boil fresh water");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.runIf(newer)("leaves a board of a newer Beads alone", { timeout: 60_000 }, async () => {
  const { root, workspace, board } = await boardHere();
  const beads = (...argv: string[]) =>
    execFileSync(newer!, ["--json", "--sandbox", "--dolt-auto-commit", "off", ...argv], {
      cwd: workspace.path,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, BEADS_DOLT_LOCAL_ONLY: "true" },
    });
  try {
    await mkdir(workspace.path, { recursive: true });
    beads("init", "--non-interactive", "--skip-agents", "--skip-hooks", "--stealth");
    beads("create", "--title", "Boil water");
    const before = JSON.parse(beads("list", "--all"));
    expect(before).toMatchObject([{ title: "Boil water" }]);
    await expect(board.list()).rejects.toThrow("used with a newer version of Beads");
    const pour = { title: "Pour tea", type: "task" as const, priority: 2 };
    await expect(board.create(pour)).rejects.toThrow("used with a newer version of Beads");
    expect(JSON.parse(beads("list", "--all"))).toEqual(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
