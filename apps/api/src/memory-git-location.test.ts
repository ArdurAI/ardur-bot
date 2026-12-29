import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as AdapterModule from "@ardurbot/adapters";
import { EncryptedSecretStore } from "@ardurbot/adapters";
import type { Actor, ImportedProvenance, MemoryBundle } from "@ardurbot/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixtureStores = vi.hoisted(() => ({
  state: { status: "ready" },
  source: { version: 1, documents: [] } as MemoryBundle,
  target: { version: 1, documents: [] } as MemoryBundle,
  fetch: vi.fn(),
  startOver: vi.fn(),
  writes: vi.fn(),
}));
vi.mock("@ardurbot/adapters", async (original) => {
  const actual = await original<typeof AdapterModule>();
  return {
    ...actual,
    configuredGitStore: async () => ({
      startOver: fixtureStores.startOver,
      startSession: fixtureStores.fetch,
      syncState: async () => fixtureStores.state,
    }),
    selectDocumentStore: async (_tx: unknown, config: { documentStore?: string } | null) => ({
      exportBundle: async () =>
        structuredClone(
          config?.documentStore === "git" ? fixtureStores.target : fixtureStores.source,
        ),
      importBundle: async (bundle: MemoryBundle) => {
        fixtureStores.writes();
        fixtureStores.target =
          config?.documentStore === "git"
            ? {
                version: 1,
                documents: bundle.documents.map((doc) => ({
                  id: doc.id,
                  revisions: doc.revisions.map((rev) =>
                    actual.parseRevisionMarkdown(actual.revisionMarkdown(rev)),
                  ),
                })),
              }
            : structuredClone(bundle);
      },
    }),
  };
});

import { changeGitMemoryLocation } from "./memory-git-location.js";

async function fixture() {
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), "git-location-fixture-")));
  const secrets = new EncryptedSecretStore("fixture-encryption-material");
  const records = new Map<string, Record<string, unknown>>();
  const current: { value: Record<string, unknown> | null } = { value: null };
  const tx = {
    $queryRaw: async () => [],
    $executeRaw: async () => 0,
    spaceMember: { findUnique: async () => ({ role: "owner" }) },
    user: { findUnique: async () => ({ name: "Fixture member" }) },
    bot: { findMany: async () => [] },
    chatGroup: { findMany: async () => [] },
    spaceMemoryConfig: {
      findUnique: async () => current.value,
      upsert: vi.fn(
        async ({
          create,
          update,
        }: {
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        }) => {
          current.value = {
            ...(current.value ? { ...current.value, ...update } : create),
            updatedAt: new Date(),
            defaultMemoryScope: "isolated",
          };
          return current.value;
        },
      ),
    },
    secret: {
      create: async ({ data }: { data: Record<string, unknown> & { id: string } }) => {
        records.set(data.id, data);
        return data;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        [...records.values()].find((row) =>
          Object.entries(where).every(([key, value]) => row[key] === value),
        ) ?? null,
    },
  };
  return {
    deps: {
      dataDir,
      secrets,
      prisma: {
        ...tx,
        $transaction: async (action: (tx: unknown) => Promise<unknown>) => action(tx),
      } as never,
    },
    tx,
    records,
    actor: { userId: "user", spaceId: "space", isDeploymentOwner: false } as Actor,
    input: {
      url: "https://github.com/fixture/memory.git",
      branch: "main",
      mode: "publish" as const,
      expectedGeneration: 0,
      credential: { kind: "token" as const, value: "fixture-value" },
    },
    dispose: () => rm(dataDir, { recursive: true, force: true }),
  };
}
afterEach(() => {
  vi.clearAllMocks();
  fixtureStores.state = { status: "ready" };
  fixtureStores.source = { version: 1, documents: [] };
  fixtureStores.target = { version: 1, documents: [] };
});
describe("Git Settings preview and connection", () => {
  it("encrypts credentials, fetches before setup, and applies only the exact preview", async () => {
    const f = await fixture();
    try {
      const preview = await changeGitMemoryLocation(f.deps, f.actor, f.input);
      expect(fixtureStores.fetch).toHaveBeenCalledOnce();
      expect(f.tx.spaceMemoryConfig.upsert).not.toHaveBeenCalled();
      expect(fixtureStores.writes).not.toHaveBeenCalled();
      expect(JSON.stringify([...f.records.values()]).includes(f.input.credential.value)).toBe(
        false,
      );
      expect(JSON.stringify(preview).includes(f.input.credential.value)).toBe(false);
      const { credential: _credential, ...input } = f.input;
      await expect(
        changeGitMemoryLocation(f.deps, f.actor, {
          ...input,
          mode: "propose",
          connectionId: preview.connectionId,
          expectedHash: preview.hash,
        }),
      ).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
      const result = await changeGitMemoryLocation(f.deps, f.actor, {
        ...input,
        connectionId: preview.connectionId,
        expectedHash: preview.hash,
      });
      expect(result.config).toMatchObject({
        documentStore: "git",
        generation: 1,
        documentSettings: { host: "github.com", mode: "publish" },
      });
      expect(result.config?.documentSettings).not.toHaveProperty("credential");
      expect(fixtureStores.writes).toHaveBeenCalledOnce();
    } finally {
      await f.dispose();
    }
  });
  it("blocks a failed fetch and credentials reused for a different repository", async () => {
    const f = await fixture();
    try {
      fixtureStores.state = { status: "last-copy" };
      await expect(changeGitMemoryLocation(f.deps, f.actor, f.input)).rejects.toThrow(
        "Could not fetch",
      );
      expect(f.tx.spaceMemoryConfig.upsert).not.toHaveBeenCalled();
      fixtureStores.state = { status: "ready" };
      const preview = await changeGitMemoryLocation(f.deps, f.actor, f.input);
      const { credential: _credential, ...input } = f.input;
      await expect(
        changeGitMemoryLocation(f.deps, f.actor, {
          ...input,
          url: "https://github.com/fixture/other.git",
          connectionId: preview.connectionId,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await f.dispose();
    }
  });
  it("explains a rewritten repository and connects it again only once memory lives elsewhere", async () => {
    const f = await fixture();
    try {
      // The rewrite may only show up in this very fetch.
      fixtureStores.fetch.mockImplementationOnce(() => {
        fixtureStores.state = { status: "quarantined" };
      });
      fixtureStores.startOver.mockImplementationOnce(() => {
        fixtureStores.state = { status: "ready" };
      });
      const preview = await changeGitMemoryLocation(f.deps, f.actor, f.input);
      expect(fixtureStores.startOver).toHaveBeenCalledOnce();
      const { credential: _credential, ...input } = f.input;
      await changeGitMemoryLocation(f.deps, f.actor, {
        ...input,
        connectionId: preview.connectionId,
        expectedHash: preview.hash,
      });
      fixtureStores.startOver.mockClear();
      fixtureStores.state = { status: "quarantined" };
      await expect(
        changeGitMemoryLocation(f.deps, f.actor, { ...input, expectedGeneration: 1 }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringContaining("Move memory to Built-in"),
      });
      expect(fixtureStores.startOver).not.toHaveBeenCalled();
    } finally {
      await f.dispose();
    }
  });
  it("says what is wrong with an address, a branch or a missing credential", async () => {
    const f = await fixture();
    try {
      const refused = (input: Partial<typeof f.input>) =>
        expect(changeGitMemoryLocation(f.deps, f.actor, { ...f.input, ...input })).rejects;
      await refused({ url: "tea" }).toMatchObject({
        code: "BAD_REQUEST",
        message: "Enter an HTTPS or SSH repository URL.",
      });
      await refused({ url: "https://example.test/fixture/memory.git" }).toMatchObject({
        code: "BAD_REQUEST",
        message: expect.stringContaining("https://github.com/owner/name"),
      });
      await refused({ branch: "../main" }).toMatchObject({
        code: "BAD_REQUEST",
        message: "Enter a valid branch name.",
      });
      await refused({ credential: { kind: "ssh" as never, value: "fixture-value" } }).toMatchObject(
        {
          code: "BAD_REQUEST",
          message: "Choose a token for HTTPS or a deploy key for SSH.",
        },
      );
      await refused({ credential: undefined }).toMatchObject({
        code: "BAD_REQUEST",
        message: "Paste a repository token or deploy key to connect.",
      });
    } finally {
      await f.dispose();
    }
  });
  it("preserves imported document provenance across git memory location migration", async () => {
    const f = await fixture();
    try {
      const provenance: ImportedProvenance = {
        tool: "codex",
        relativePath: "instructions/test.md",
        sourcePathHash: "0".repeat(64),
        contentHash: "1".repeat(64),
        modifiedAt: "2026-09-23T12:00:00.000Z",
        importedAt: "2026-09-23T12:00:00.000Z",
        kind: "instructions",
        authorizesIntent: false,
      };
      fixtureStores.source = {
        version: 1,
        documents: [
          {
            id: "doc-imported",
            revisions: [
              {
                documentId: "doc-imported",
                revision: 1,
                scopeKey: { kind: "space-shared", spaceId: "space" },
                path: "instructions.md",
                content: "Imported instructions",
                author: { kind: "user", userId: "user" },
                imported: provenance,
                model: null,
                runId: null,
                threadId: null,
                references: [],
                createdAt: "2026-09-23T12:00:00.000Z",
                deletedAt: null,
              },
            ],
          },
        ],
      };
      const preview = await changeGitMemoryLocation(f.deps, f.actor, f.input);
      expect(preview).toMatchObject({ documents: 1, newDocuments: 1 });
      const { credential: _credential, ...input } = f.input;
      const result = await changeGitMemoryLocation(f.deps, f.actor, {
        ...input,
        connectionId: preview.connectionId,
        expectedHash: preview.hash,
      });
      expect(result.config?.documentStore).toBe("git");
      expect(fixtureStores.target.documents[0]?.revisions[0]?.imported).toEqual(provenance);
      expect(
        await changeGitMemoryLocation(f.deps, f.actor, {
          ...input,
          connectionId: preview.connectionId,
          expectedGeneration: 1,
        }),
      ).toMatchObject({ documents: 1, newDocuments: 0 });
    } finally {
      await f.dispose();
    }
  });
  it("counts a document when the repository lost only its latest edit", async () => {
    const f = await fixture();
    try {
      const revision = {
        documentId: "doc-edited",
        revision: 1,
        scopeKey: { kind: "space-shared" as const, spaceId: "space" },
        path: "notes.md",
        content: "First text",
        author: { kind: "user" as const, userId: "user" },
        model: null,
        runId: null,
        threadId: null,
        references: [],
        createdAt: "2026-09-23T12:00:00.000Z",
        deletedAt: null,
      };
      const bundle = (...revisions: (typeof revision)[]): MemoryBundle => ({
        version: 1,
        documents: [{ id: "doc-edited", revisions }],
      });
      fixtureStores.source = bundle(revision, { ...revision, revision: 2, content: "Edited text" });
      fixtureStores.target = bundle(revision);
      expect(await changeGitMemoryLocation(f.deps, f.actor, f.input)).toMatchObject({
        documents: 1,
        revisions: 2,
        newDocuments: 1,
        conflicts: [],
      });
    } finally {
      await f.dispose();
    }
  });
});
