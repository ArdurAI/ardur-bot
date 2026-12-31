import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { selectDocumentStore } from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import {
  guardrailConfigFromEnv,
  resolveGuardrailPathsSync,
} from "@ardurbot/host-runtime/host-guardrails";
import { PostgresDocumentStore } from "@ardurbot/memory";
import { memoryTestAccess, memoryTestCommit } from "@ardurbot/testkit/memory-conformance";
import { memoryDatabaseFake } from "@ardurbot/testkit/memory-fakes";
import { describe, expect, it, vi } from "vitest";
import { changeMemoryLocation } from "./memory-location.js";
import { serializeSpaceMemoryConfig } from "./memory-provider-config.js";

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "memory-migration-fixture-")));
  const folder = path.join(root, "vault");
  await mkdir(folder);
  const database = memoryDatabaseFake();
  let config: {
    id: string;
    spaceId: string;
    userId: string;
    provider: string;
    settings: object;
    secretId: null;
    generation: number;
    documentStore: string;
    documentSettings: object;
    defaultMemoryScope: string;
    updatedAt: Date;
  } | null = null;
  const tx = Object.assign(database.tx, {
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 0),
    spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) },
    bot: { findMany: vi.fn(async () => []) },
    chatGroup: { findMany: vi.fn(async () => []) },
    spaceMemoryConfig: {
      findUnique: async () => config,
      findFirst: async () => null,
      upsert: async ({
        create,
        update,
      }: {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        config = {
          id: "config",
          spaceId: "space-a",
          userId: "user-a",
          provider: "builtin",
          settings: {},
          secretId: null,
          documentStore: "postgres",
          documentSettings: {},
          defaultMemoryScope: "isolated",
          updatedAt: new Date(),
          ...config,
          ...(config ? update : create),
          generation: config ? config.generation + 1 : 1,
        } as NonNullable<typeof config>;
        return config;
      },
    },
  });
  const prisma = {
    ...tx,
    $transaction: async (action: (value: typeof tx) => Promise<unknown>) => action(tx),
  } as unknown as PrismaClient;
  const actor: Actor = {
    spaceId: "space-a",
    userId: "user-a",
    email: "owner@example.test",
    isDeploymentOwner: true,
  };
  const access = memoryTestAccess();
  const store = new PostgresDocumentStore(tx);
  const doc = await store.commit(memoryTestCommit(access), access);
  await store.commit(
    { ...memoryTestCommit(access), id: doc.id, expectedRevision: 1, content: "Second revision" },
    access,
  );
  return {
    root,
    folder,
    database,
    tx,
    config: () => config,
    actor,
    access,
    doc,
    deps: { prisma, dataDir: path.join(root, "data") },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}
describe("atomic memory location migration", () => {
  it("retains the source if the configuration switch fails after copying and can retry safely", async () => {
    const f = await fixture();
    try {
      const input = { location: "obsidian" as const, folder: f.folder, expectedGeneration: 0 };
      const preview = await changeMemoryLocation(f.deps, f.actor, input);
      const guarded = () =>
        resolveGuardrailPathsSync(guardrailConfigFromEnv({ DATA_DIR: f.deps.dataDir }).paths);
      expect(guarded()).not.toContain(f.folder);
      const upsert = f.tx.spaceMemoryConfig.upsert;
      f.tx.spaceMemoryConfig.upsert = async () => {
        throw new Error("Injected configuration failure");
      };
      await expect(
        changeMemoryLocation(f.deps, f.actor, { ...input, expectedHash: preview.hash }),
      ).rejects.toThrow("Injected configuration failure");
      expect(f.config()).toBeNull();
      expect(f.database.documents.get(f.doc.id)?.content).toBe("Second revision");
      expect(await readdir(f.folder)).toContain(".ardur-memory.json");
      // From the first note on, bots' commands on this computer stay out of the folder.
      expect(guarded()).toContain(f.folder);
      f.tx.spaceMemoryConfig.upsert = upsert;
      expect(
        await changeMemoryLocation(f.deps, f.actor, { ...input, expectedHash: preview.hash }),
      ).toMatchObject({ generation: 1 });
    } finally {
      await f.dispose();
    }
  });
  it("moves notes from an older export, which name no kind, back to built-in memory", async () => {
    const f = await fixture();
    try {
      const input = { location: "obsidian" as const, folder: f.folder, expectedGeneration: 0 };
      const preview = await changeMemoryLocation(f.deps, f.actor, input);
      await changeMemoryLocation(f.deps, f.actor, { ...input, expectedHash: preview.hash });
      const vault = await selectDocumentStore(f.tx, f.config(), f.deps.dataDir);
      const { kind: _kind, ...revision } = (await vault.exportBundle(f.access)).documents[0]!
        .revisions[0]!;
      const older = { ...revision, documentId: "older-note", path: "older-note.md" };
      await vault.importBundle(
        { version: 1, documents: [{ id: "older-note", revisions: [older] }] },
        { status: "delivered", provider: null, generation: 1 },
        f.access,
      );
      const back = { location: "postgres" as const, expectedGeneration: 1 };
      const returning = await changeMemoryLocation(f.deps, f.actor, back);
      const moved = await changeMemoryLocation(f.deps, f.actor, {
        ...back,
        expectedHash: returning.hash,
      });
      expect(moved.config).toMatchObject({ documentStore: "postgres", generation: 2 });
      expect(f.database.documents.get("older-note")?.content).toBe(older.content);
    } finally {
      await f.dispose();
    }
  });
  it("previews without writing, verifies history and hashes, retains the source and returns from the vault", async () => {
    const f = await fixture();
    try {
      const input = { location: "obsidian" as const, folder: f.folder, expectedGeneration: 0 };
      const preview = await changeMemoryLocation(f.deps, f.actor, input);
      expect(preview).toMatchObject({ documents: 1, revisions: 2, conflicts: [], config: null });
      expect(await readdir(f.folder)).toEqual([]);
      expect(f.config()).toBeNull();
      const switched = await changeMemoryLocation(f.deps, f.actor, {
        ...input,
        expectedHash: preview.hash,
      });
      expect(switched.config).toMatchObject({
        generation: 1,
        documentStore: "obsidian",
        provider: "builtin",
      });
      expect(f.database.documents.get(f.doc.id)?.content).toBe("Second revision");
      const selected = await selectDocumentStore(f.tx, f.config(), f.deps.dataDir);
      await selected.commit(
        {
          ...memoryTestCommit(f.access),
          id: f.doc.id,
          expectedRevision: 2,
          content: "Written in the vault",
        },
        f.access,
      );
      const back = await changeMemoryLocation(f.deps, f.actor, {
        location: "postgres",
        expectedGeneration: 1,
      });
      expect(back.revisions).toBe(3);
      expect(back.conflicts).toEqual([]);
      await changeMemoryLocation(f.deps, f.actor, {
        location: "postgres",
        expectedGeneration: 1,
        expectedHash: back.hash,
      });
      expect(f.database.documents.get(f.doc.id)?.content).toBe("Written in the vault");
      expect((await readdir(path.join(f.folder, "history", f.doc.id))).length).toBe(3);
    } finally {
      await f.dispose();
    }
  });
  it("says why a folder cannot be used", async () => {
    const f = await fixture();
    try {
      const file = path.join(f.root, "note.md");
      await writeFile(file, "Tea");
      const link = path.join(f.root, "link");
      await symlink(f.folder, link);
      const reason = (folder: string) =>
        changeMemoryLocation(f.deps, f.actor, {
          location: "obsidian",
          folder,
          expectedGeneration: 0,
        }).then(
          () => "accepted",
          (error: Error) => error.message,
        );
      expect(await reason("vault")).toBe("Enter the full path of an empty folder.");
      expect(await reason(path.join(f.root, "missing"))).toBe(
        "This folder does not exist. Create it first, or check the path.",
      );
      expect(await reason(file)).toBe("This path is a file. Choose a folder.");
      const broken = path.join(f.root, "tea\nnotes");
      await mkdir(broken);
      expect(await reason(broken)).toBe(
        "This folder name contains a character that cannot be used here. Choose another folder.",
      );
      expect(await reason(link)).toBe("Choose a folder without symbolic links.");
      await mkdir(path.join(f.folder, "inner"));
      expect(await reason(path.join(link, "inner"))).toBe(
        "Choose a folder without symbolic links.",
      );
      await rm(path.join(f.folder, "inner"), { recursive: true });
      expect(await reason(f.root)).toBe(
        "This folder is not empty. Choose an empty folder used only for memory.",
      );
      expect(await reason(f.folder)).toBe("accepted");
    } finally {
      await f.dispose();
    }
  });
  it("tells only the server's owner where the folder is", () => {
    const config = {
      provider: "builtin",
      documentStore: "obsidian",
      documentSettings: { folder: "/srv/notes", ownerUserId: "owner" },
      settings: {},
      defaultMemoryScope: "isolated",
      updatedAt: new Date(0),
    };
    const shown = (isDeploymentOwner: boolean) =>
      serializeSpaceMemoryConfig(config, { isDeploymentOwner });
    expect(shown(true).documentSettings).toMatchObject({ folder: "/srv/notes" });
    expect(shown(false)).toMatchObject({ documentStore: "obsidian", documentSettings: {} });
  });
  it("rejects stale previews, stale generations and non-owner local path registration", async () => {
    const f = await fixture();
    try {
      const input = { location: "obsidian" as const, folder: f.folder, expectedGeneration: 0 };
      await expect(
        changeMemoryLocation(f.deps, f.actor, { ...input, expectedHash: "stale" }),
      ).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
      await expect(
        changeMemoryLocation(f.deps, f.actor, { ...input, expectedGeneration: 8 }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        changeMemoryLocation(f.deps, { ...f.actor, isDeploymentOwner: false }, input),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(f.config()).toBeNull();
      expect(await readdir(f.folder)).toEqual([]);
    } finally {
      await f.dispose();
    }
  });
});
