import { memoryDatabaseFake } from "@ardurbot/testkit/memory-fakes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryLifecycle, reconcileMemoryDelivery } from "./lifecycle.js";
import { forgetRunMemory } from "./run-memory.js";

function fixture() {
  const database = memoryDatabaseFake();
  const config = {
    id: "config",
    spaceId: "space",
    userId: "user",
    provider: "supermemory",
    secret: null,
    secretId: null,
    settings: { mode: "cloud" },
    generation: 4,
    documentStore: "postgres",
    documentSettings: {},
    defaultMemoryScope: "isolated",
  };
  let inTransaction = false;
  const tx = Object.assign(database.tx, {
    $queryRaw: vi.fn(async (..._args: unknown[]) => []),
    agentSkill: {
      findFirst: vi.fn(
        async () =>
          null as {
            protected: boolean;
            origin: string;
            source: string;
            botId: string | null;
          } | null,
      ),
    },
    $executeRaw: vi.fn(async () => []),
    spaceMember: {
      findUnique: vi.fn(async () => ({ role: "owner" })),
      findMany: vi.fn(async () => [{ spaceId: "space", userId: "user" }]),
    },
    bot: { findMany: vi.fn(async () => [{ id: "bot" }]) },
    chatGroup: { findMany: vi.fn(async () => []) },
    spaceMemoryConfig: { findUnique: vi.fn(async () => config) },
  });
  const prisma = {
    ...tx,
    $transaction: async (action: (value: typeof tx) => Promise<unknown>) => {
      inTransaction = true;
      try {
        return await action(tx);
      } finally {
        inTransaction = false;
      }
    },
  };
  const enqueue = vi.fn(async () => {
    expect(inTransaction).toBe(false);
  });
  const deps = {
    prisma: prisma as never,
    secrets: { load: vi.fn() } as never,
    jobs: { enqueue, cancel: async () => undefined, close: async () => undefined },
    dataDir: "/fixture/data",
    selectListIds: database.selectListIds,
  };
  return { config, database, tx, enqueue, deps, ...createMemoryLifecycle(deps) };
}
afterEach(() => vi.unstubAllGlobals());
describe("document store factory and queue composition", () => {
  const context = {
    spaceId: "space",
    userId: "user",
    botId: "bot",
    operationId: "fixture",
    traceId: "fixture",
    signal: new AbortController().signal,
  };
  it("commits before enqueue even when the exact configured semantic destination is unavailable", async () => {
    const network = vi.fn(() => {
      throw new Error("Network forbidden");
    });
    vi.stubGlobal("fetch", network);
    const f = fixture();
    const doc = await f.service.save(
      { scope: "bot", path: "fact.md", content: "Portable fact" },
      context,
    );
    expect(doc.delivery).toEqual({ status: "pending", provider: "supermemory", generation: 4 });
    expect(f.database.documents.get(doc.id)?.content).toBe("Portable fact");
    expect(f.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "memory.deliver",
        payload: {
          spaceId: "space",
          userId: "user",
          documentId: doc.id,
          revision: 1,
          generation: 4,
        },
      }),
    );
    expect(network).not.toHaveBeenCalled();
  });
  it("fences a pinned run after configuration changes and derives bot permissions from membership", async () => {
    const f = fixture();
    await expect(
      f.service.save(
        { scope: "bot", path: "fact.md", content: "Safe" },
        { ...context, botId: "forged" },
      ),
    ).rejects.toMatchObject({ code: "MEMORY_ACCESS" });
    f.config.generation = 5;
    await expect(
      f.service.save(
        { scope: "bot", path: "fact.md", content: "Safe" },
        { ...context, memoryGeneration: 4 },
      ),
    ).rejects.toMatchObject({ code: "MEMORY_GENERATION" });
    expect(f.database.documents.size).toBe(0);
    expect(f.enqueue).not.toHaveBeenCalled();
  });
  it("allows an explicitly personal learned skill while preserving its user scope", async () => {
    const f = fixture();
    const doc = await f.service.save(
      { scope: "user", path: "skills/personal.md", content: "A personal procedure" },
      context,
    );
    f.tx.agentSkill.findFirst.mockResolvedValue({
      protected: false,
      origin: "learned",
      source: "learned",
      botId: null,
    });
    const updated = await f.service.update(doc.id, "Revised personal procedure", doc.revision, {
      ...context,
      runId: "run",
    });
    expect(updated.scopeKey).toEqual({ kind: "user", spaceId: "space", userId: "user" });
  });
  it("enforces skill protection inside the common writer lock, including path-based saves", async () => {
    const f = fixture();
    const doc = await f.service.save(
      { scope: "bot", path: "skills/agent-fixture.md", content: "Protected procedure" },
      context,
    );
    f.tx.agentSkill.findFirst.mockResolvedValue({
      protected: true,
      origin: "learned",
      source: "learned",
      botId: "bot",
    });
    const run = { ...context, runId: "run" };
    await expect(f.service.update(doc.id, "overwrite", 1, run)).rejects.toMatchObject({
      code: "MEMORY_ACCESS",
    });
    await expect(
      f.service.commit(
        { scope: "bot", path: doc.path, content: "overwrite", expectedRevision: 1 },
        run,
      ),
    ).rejects.toMatchObject({ code: "MEMORY_ACCESS" });
    await expect(
      f.service.save({ scope: "bot", path: doc.path, content: "overwrite" }, run),
    ).rejects.toMatchObject({ code: "MEMORY_ACCESS" });
    await expect(f.service.delete(doc.id, 1, run)).rejects.toMatchObject({ code: "MEMORY_ACCESS" });
    expect((await f.service.read(doc.id, context))?.revision).toBe(1);
  });
  it("lets the person delete an imported skill, but not a bot", async () => {
    const f = fixture();
    const imported = {
      tool: "codex",
      relativePath: "skills/tea/SKILL.md",
      sourcePathHash: "a".repeat(64),
      contentHash: "b".repeat(64),
      modifiedAt: "2026-09-23T12:00:00.000Z",
      importedAt: "2026-09-23T12:00:00.000Z",
      kind: "skills",
      authorizesIntent: false,
    } as const;
    const doc = await f.service.save(
      { scope: "user", path: "skills/agent-tea.md", content: "Boil the water first" },
      { ...context, imported },
    );
    await expect(
      forgetRunMemory(f.service, doc.id, { ...context, runId: "run" }),
    ).rejects.toMatchObject({ code: "MEMORY_ACCESS" });
    expect((await f.service.read(doc.id, context))?.content).toBe("Boil the water first");
    await f.service.delete(doc.id, doc.revision, context);
    expect((await f.service.read(doc.id, context))?.deletedAt).toEqual(expect.any(String));
  });
  it("recovers a committed but unqueued revision through reconciliation", async () => {
    const f = fixture();
    f.enqueue.mockRejectedValueOnce(new Error("Queue offline"));
    const doc = await f.service.save({ scope: "user", path: "fact.md", content: "Safe" }, context);
    f.enqueue.mockClear();
    await reconcileMemoryDelivery(f.deps, f.service);
    expect(f.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ documentId: doc.id, revision: 1 }),
      }),
    );
  });
});

it.each(["direct", "group"])(
  "locks the brief's parents before its thread and memory (%s)",
  async (groupId) => {
    const f = fixture();
    // Stop after the lock calls; the relational fake does not model thread generations.
    f.tx.spaceMember.findUnique.mockRejectedValueOnce(new Error("checked locks"));
    await expect(
      f.service.list(
        {},
        {
          spaceId: "space",
          userId: "user",
          botId: "bot",
          threadId: "thread",
          groupId,
          briefGeneration: 0,
          operationId: "fixture",
          traceId: "fixture",
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow("checked locks");
    const locks = f.tx.$queryRaw.mock.calls.map(([sql]) => String(sql));
    expect(locks).toEqual(
      groupId === "direct"
        ? [
            expect.stringMatching(/FROM bots.*FOR NO KEY UPDATE/),
            expect.stringContaining("FROM threads"),
          ]
        : [
            expect.stringMatching(/FROM chat_groups.*FOR NO KEY UPDATE/),
            expect.stringMatching(/FROM bots.*FOR NO KEY UPDATE/),
            expect.stringContaining("FROM threads"),
          ],
    );
    expect(f.tx.$queryRaw.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      f.tx.$executeRaw.mock.invocationCallOrder[0]!,
    );
  },
);
