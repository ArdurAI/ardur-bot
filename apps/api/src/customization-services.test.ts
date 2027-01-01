// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Literal plugin protocol variables.
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EncryptedSecretStore, oauthMaterialSecrets, skillFilesFolder } from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import { ManagedServerInputSchema } from "@ardurbot/contracts";
import {
  McpLogBuffer,
  redactMcpText,
  redactMcpValue,
} from "@ardurbot/host-runtime/mcp-diagnostics";
import { assertMemorySafe } from "@ardurbot/memory";
import { memoryServiceFixture } from "@ardurbot/testkit/memory-fakes";
import { RPCHandler } from "@orpc/server/fetch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCustomizationPlugins, resolvePluginVariables } from "./customization-plugins.js";
import { createCustomizationRoutes } from "./customization-routes.js";
import { createCustomizationSkills, customizationCatalog } from "./customization-skills.js";
import { authorizeHostMcp } from "./host-mcp-authorization.js";
import type { McpSecretMaterial } from "./mcp-material.js";
import { managedMcpCredentials, withOwnerCredentialFlags } from "./mcp-material.js";
import { configDiff, createMcpSettings, parseServerConfig } from "./mcp-settings.js";
import { readableCheck } from "./readable-check.js";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

const actor: Actor = {
  spaceId: "space",
  userId: "owner",
  email: "owner@example.test",
  isDeploymentOwner: true,
};
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
type Row = Record<string, unknown>;
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const filter = value as Row;
      if ("in" in filter) return (filter.in as unknown[]).includes(row[key]);
      if ("startsWith" in filter) return String(row[key]).startsWith(String(filter.startsWith));
      if ("equals" in filter)
        return String(row[key]).toLowerCase() === String(filter.equals).toLowerCase();
      if ("not" in filter) return row[key] !== filter.not;
    }
    return row[key] === value;
  });
}
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "ardur-customization-test-"));
  roots.push(dataDir);
  const tables: Record<string, Row[]> = {};
  const prisma: Record<string, unknown> = { $executeRaw: vi.fn(async () => 1) };
  for (const name of [
    "agentSkill",
    "taughtSkill",
    "mcpServer",
    "secret",
    "pluginInstall",
    "customizationMarketplace",
  ]) {
    const rows: Row[] = [];
    tables[name] = rows;
    const update = (row: Row, data: Row) => {
      for (const [key, value] of Object.entries(data))
        row[key] =
          value && typeof value === "object" && "increment" in value
            ? Number(row[key]) + Number(value.increment)
            : value;
      return row;
    };
    prisma[name] = {
      findMany: vi.fn(async ({ where = {} } = {}) =>
        rows.filter((row) => matches(row, where)).map((row) => ({ ...row })),
      ),
      findFirst: vi.fn(async ({ where = {} } = {}) => {
        const row = rows.find((row) => matches(row, where));
        return row ? { ...row } : null;
      }),
      create: vi.fn(async ({ data }) => {
        const row = {
          id: randomUUID(),
          createdAt: new Date(),
          updatedAt: new Date(),
          enabled: true,
          state: "installing",
          componentKind: "skill",
          botId: null,
          pluginId: null,
          bundleId: null,
          source: "user",
          origin: "user",
          args: [],
          env: {},
          headers: {},
          endpoint: null,
          secretId: null,
          revision: 1,
          managedBy: null,
          managedId: null,
          placement: "worker",
          diagnostics: {},
          catalogId: null,
          connectionState: "not-connected",
          ...data,
        };
        rows.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }) => {
        const row = rows.find((row) => matches(row, where));
        if (!row) throw new Error("Missing row");
        return { ...update(row, data) };
      }),
      updateMany: vi.fn(async ({ where, data }) => {
        const selected = rows.filter((row) => matches(row, where));
        selected.forEach((row) => {
          update(row, data);
        });
        return { count: selected.length };
      }),
      delete: vi.fn(async ({ where }) => {
        const i = rows.findIndex((row) => matches(row, where));
        if (i < 0) throw new Error("Missing row");
        return rows.splice(i, 1)[0];
      }),
      deleteMany: vi.fn(async ({ where }) => {
        const selected = rows.filter((row) => matches(row, where));
        selected.forEach((row) => {
          rows.splice(rows.indexOf(row), 1);
        });
        return { count: selected.length };
      }),
      count: vi.fn(async ({ where }) => rows.filter((row) => matches(row, where)).length),
    };
  }
  let transactionActive = false;
  prisma.$transaction = vi.fn(async (callback: (tx: unknown) => unknown) => {
    transactionActive = true;
    try {
      return await callback(prisma);
    } finally {
      transactionActive = false;
    }
  });
  const deps = {
    prisma,
    secrets: new EncryptedSecretStore("fixture-encryption-material"),
    memoryDocuments: memoryServiceFixture({ ...actor, botId: "bot" }).service,
    dataDir,
    env: { webOrigin: "https://app.example.test" },
  } as unknown as RouterDeps;
  return {
    deps,
    tables,
    get transactionActive() {
      return transactionActive;
    },
    mcp: createMcpSettings(deps),
    skills: createCustomizationSkills(deps),
    plugins: createCustomizationPlugins(deps),
  };
}
async function hostFixture() {
  const f = await fixture();
  f.tables.mcpServer!.push({
    ...actor,
    id: "running",
    slug: "running",
    name: "Running",
    description: "",
    transport: "stdio",
    placement: "host",
    revision: 1,
    enabled: true,
    command: "node",
    args: [],
    secretId: null,
    managedBy: null,
    catalogId: null,
  });
  const stop = vi.fn(async () => ({}));
  f.deps.hostBridge = {
    programHost: vi.fn(async () => ({ configured: true, connected: true })),
    result: stop,
  } as unknown as RouterDeps["hostBridge"];
  f.deps.prisma.deploymentSettings = {
    findUnique: vi.fn(async () => ({ ownerUserId: actor.userId })),
  } as unknown as RouterDeps["prisma"]["deploymentSettings"];
  return { f, stop };
}
describe("customization service boundaries", () => {
  it("isolates plugin preview capacity by user and space and expires pending previews", async () => {
    const f = await fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    const input = { name: "review-kit", catalogId: "review-kit" };
    const pending = await Promise.all(
      Array.from({ length: 16 }, () => f.plugins.preview(actor, input)),
    );
    await expect(f.plugins.preview(actor, input)).rejects.toThrow("pending plugin install");
    for (const owner of [
      { ...actor, userId: "other" },
      { ...actor, spaceId: "other" },
    ]) {
      await expect(f.plugins.preview(owner, input)).resolves.toHaveProperty("id");
      expect(() => f.plugins.files(owner, pending[0]!.id)).toThrow();
    }
    clock.mockReturnValue(15 * 60_000);
    expect(() => f.plugins.files(actor, pending[0]!.id)).toThrow();
    await expect(f.plugins.preview(actor, input)).resolves.toHaveProperty("id");
  });
  it("isolates MCP preview capacity by user and space and expires pending previews", async () => {
    const f = await fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    const config = await f.mcp.config(actor);
    const pending = await Promise.all(
      Array.from({ length: 128 }, () => f.mcp.preview(actor, config)),
    );
    await expect(f.mcp.preview(actor, config)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    for (const owner of [
      { ...actor, userId: "other" },
      { ...actor, spaceId: "other" },
    ]) {
      await expect(f.mcp.preview(owner, config)).resolves.toHaveProperty("id");
      await expect(f.mcp.apply(owner, pending[0]!.id)).rejects.toThrow();
    }
    clock.mockReturnValue(10 * 60_000);
    await expect(f.mcp.apply(actor, pending[0]!.id)).rejects.toThrow();
    await expect(f.mcp.preview(actor, config)).resolves.toHaveProperty("id");
  });
  it("rejects stale MCP applies before stopping any running host server", async () => {
    const f = await fixture();
    f.tables.mcpServer!.push({
      ...actor,
      id: "running",
      slug: "running",
      name: "Running",
      description: "",
      transport: "stdio",
      placement: "host",
      revision: 1,
      enabled: true,
      command: "node",
      args: [],
      secretId: null,
      managedBy: null,
      catalogId: null,
    });
    const stop = vi.fn(async () => ({}));
    f.deps.hostBridge = {
      programHost: vi.fn(async () => ({ connected: true })),
      result: stop,
    } as unknown as RouterDeps["hostBridge"];
    const preview = await f.mcp.preview(actor, await f.mcp.config(actor));
    f.tables.mcpServer![0]!.revision = 2;
    await expect(f.mcp.apply(actor, preview.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(stop).not.toHaveBeenCalled();
    expect(f.tables.mcpServer![0]).toMatchObject({ enabled: true, revision: 2 });
    const fresh = await f.mcp.preview(actor, await f.mcp.config(actor));
    stop.mockImplementationOnce(async () => {
      expect(f.deps.prisma.$executeRaw).toHaveBeenCalled();
      expect(f.transactionActive).toBe(false);
      expect(f.tables.mcpServer![0]).toMatchObject({ revision: 3, enabled: false });
      return {};
    });
    await f.mcp.apply(actor, fresh.id);
    expect(stop).toHaveBeenCalledExactlyOnceWith(
      { op: "mcp.stop", serverId: "running", revision: 3 },
      expect.objectContaining({ userId: actor.userId, spaceId: actor.spaceId }),
    );
  });
  it.each(["host", "worker", "remove"] as const)(
    "commits before a slow host shutdown and keeps its stop authorized when applying %s",
    async (placement) => {
      const { f, stop } = await hostFixture();
      const config = await f.mcp.config(actor);
      const preview = await f.mcp.preview(actor, {
        ...config,
        ...(placement === "remove" ? { json: '{"mcpServers":{}}' } : {}),
      });
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      stop.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return {};
      });
      const applying = f.mcp.apply(actor, preview.id, placement === "host" ? "host" : "worker");
      await started.promise;
      try {
        expect(f.transactionActive).toBe(false);
        expect(f.tables.mcpServer![0]).toMatchObject({
          enabled: false,
          revision: 2,
          placement: "host",
        });
        expect(
          await authorizeHostMcp(
            f.deps.prisma,
            {
              v: 1,
              type: "request",
              id: "stop",
              scope: {
                userId: actor.userId,
                spaceId: actor.spaceId,
                botId: "settings",
                runId: "stop",
              },
              operation: { op: "mcp.stop", serverId: "running", revision: 2 },
            },
            true,
          ),
        ).toBe(true);
        expect(stop).toHaveBeenCalledWith(
          { op: "mcp.stop", serverId: "running", revision: 2 },
          expect.anything(),
        );
      } finally {
        release.resolve();
        await applying;
      }
      if (placement === "remove") expect(f.tables.mcpServer).toHaveLength(0);
      else expect(f.tables.mcpServer![0]).toMatchObject({ enabled: true, revision: 3, placement });
    },
  );
  it("compensates a failed host shutdown without restoring the old revision", async () => {
    const { f, stop } = await hostFixture();
    const preview = await f.mcp.preview(actor, await f.mcp.config(actor));
    stop.mockRejectedValueOnce(new Error("Host stop failed"));
    await expect(f.mcp.apply(actor, preview.id, "host")).rejects.toThrow("Host stop failed");
    expect(f.tables.mcpServer![0]).toMatchObject({
      enabled: true,
      revision: 3,
      command: "node",
      placement: "host",
    });
    expect(f.tables.secret).toHaveLength(0);
  });
  it("does not overwrite a concurrent configuration change during shutdown compensation", async () => {
    const { f, stop } = await hostFixture();
    const preview = await f.mcp.preview(actor, await f.mcp.config(actor));
    stop.mockImplementationOnce(async () => {
      Object.assign(f.tables.mcpServer![0]!, { enabled: false, revision: 7 });
      throw new Error("Host stop failed");
    });
    await expect(f.mcp.apply(actor, preview.id, "host")).rejects.toThrow("Host stop failed");
    expect(f.tables.mcpServer![0]).toMatchObject({ enabled: false, revision: 7 });
  });
  it("revalidates the configuration after shutdown before applying the preview", async () => {
    const { f, stop } = await hostFixture();
    const preview = await f.mcp.preview(actor, await f.mcp.config(actor));
    stop.mockImplementationOnce(async () => {
      Object.assign(f.tables.mcpServer![0]!, { enabled: false, revision: 7 });
      return {};
    });
    await expect(f.mcp.apply(actor, preview.id, "host")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(f.tables.mcpServer![0]).toMatchObject({ enabled: false, revision: 7 });
  });
  it("reimports a removed bundle while preserving a disabled skill that was not removed", async () => {
    const f = await fixture();
    const bundle = (body: string) => [
      {
        path: "SKILL.md",
        bytes: Buffer.from(`---\nname: Fixture\ndescription: Recipe\n---\n${body}`),
      },
    ];
    const [first] = await f.skills.import(actor, bundle("Original."));
    await f.skills.setEnabled(actor, { id: first!.id, kind: "file", enabled: false });
    await expect(f.skills.import(actor, bundle("Disabled is still owned."))).rejects.toThrow(
      "already exists",
    );
    await f.skills.remove(actor, { id: first!.id, kind: "file" });
    expect(await f.skills.list(actor)).toEqual([]);
    const [again] = await f.skills.import(actor, bundle("Corrected."));
    expect(again).toMatchObject({ name: "Fixture", enabled: true });
    expect((await f.skills.get(actor, { id: again!.id, kind: "file" })).content).toContain(
      "Corrected.",
    );
    expect(f.tables.agentSkill).toHaveLength(1);
    const owners = await readdir(path.join(f.deps.dataDir, "skill-bundles"));
    expect(await readdir(path.join(f.deps.dataDir, "skill-bundles", owners[0]!))).toHaveLength(1);
  });
  it("keeps the files of every imported skill apart and removes them with it", async () => {
    const f = await fixture();
    const document = (name: string) => `---\nname: ${name}\ndescription: Recipe\n---\nDo it.`;
    const files = [
      { path: "tea/SKILL.md", bytes: Buffer.from(document("Tea")) },
      { path: "tea/more.md", bytes: Buffer.from("Seventy degrees.") },
      { path: "tea/.env", bytes: Buffer.from("WORD=oolong") },
      { path: "cups/SKILL.md", bytes: Buffer.from(document("Cups")) },
    ];
    const rows = await f.skills.import(actor, files);
    const kept = async () => {
      const names = await readdir(path.join(f.deps.dataDir, "skill-bundles"), { recursive: true });
      return names.map((name) => path.basename(name)).filter((name) => /\.(md|env)$/.test(name));
    };
    expect((await kept()).sort()).toEqual(["SKILL.md", "SKILL.md", "more.md"]);
    await f.skills.remove(actor, { id: rows.find((row) => row.name === "Tea")!.id, kind: "file" });
    expect(await kept()).toEqual(["SKILL.md"]);
  });
  it("installs skill-only packaged plugins without pairing a host", async () => {
    const f = await fixture();
    const owner = { ...actor, isDeploymentOwner: false };
    const preview = await f.plugins.preview(owner, { name: "review-kit", catalogId: "review-kit" });
    await expect(
      f.plugins.install(owner, preview.id, path.join(f.deps.dataDir, "native"), "host"),
    ).resolves.toMatchObject({ state: "installed" });
    expect(f.tables.agentSkill).toHaveLength(2);
    expect(f.tables.mcpServer).toHaveLength(0);
  });
  it.each([false, true])(
    "requires host pairing only when a packaged plugin has local commands: %s",
    async (local) => {
      const f = await fixture();
      const files = [
        {
          path: "marketplace.json",
          bytes: Buffer.from(
            JSON.stringify({
              name: "fixture-market",
              owner: { name: "Fixture publisher" },
              plugins: [{ name: "fixture", source: "./plugin" }],
            }),
          ),
        },
        {
          path: "plugin/.claude-plugin/plugin.json",
          bytes: Buffer.from(
            JSON.stringify({
              name: "fixture",
              mcpServers: {
                remote: { type: "http", url: "https://example.test/mcp" },
                ...(local ? { local: { command: "node", args: ["server.js"] } } : {}),
              },
            }),
          ),
        },
      ];
      const marketplace = await f.plugins.addMarketplace(actor, { files });
      const preview = await f.plugins.preview(actor, {
        name: "fixture",
        marketplaceId: marketplace.id,
      });
      const install = f.plugins.install(
        actor,
        preview.id,
        path.join(f.deps.dataDir, "native"),
        "host",
      );
      if (local) {
        await expect(install).rejects.toThrow("Connect this computer");
        expect(f.tables.pluginInstall).toEqual([]);
      } else {
        await expect(install).resolves.toMatchObject({ state: "installed" });
        expect(f.tables.mcpServer).toEqual([
          expect.objectContaining({
            placement: "worker",
            transport: "streamable_http",
            enabled: true,
          }),
        ]);
      }
    },
  );
  it("stores managed launch values encrypted and preserves a scoped registration across retries", async () => {
    const f = await fixture();
    const input = ManagedServerInputSchema.parse({
      managedId: "fixture",
      managedBy: "extension",
      name: "Fixture",
      description: "",
      placement: "worker",
      command: "node",
      args: ["server.js", "private-value"],
      env: { TOKEN: "private-value" },
      secretValues: ["private-value"],
      cwd: "/fixture/bundle",
    });
    const first = await f.mcp.register(actor, input);
    expect(await f.mcp.register(actor, input)).toEqual(first);
    expect(f.tables.mcpServer).toHaveLength(1);
    expect(JSON.stringify(f.tables)).not.toContain("private-value");
    expect((await f.mcp.list(actor))[0]?.args).toEqual(["server.js", "[redacted]"]);
    await f.mcp.removeManaged(
      { ...actor, userId: "different" },
      { managedId: "fixture", managedBy: "extension" },
    );
    expect(f.tables.mcpServer).toHaveLength(1);
    await f.mcp.removeManaged(actor, { managedId: "fixture", managedBy: "extension" });
    expect(f.tables.mcpServer).toHaveLength(0);
    expect(f.tables.secret).toHaveLength(0);
  });
  it("hides only the private settings of an extension", async () => {
    const f = await fixture();
    const input = ManagedServerInputSchema.parse({
      managedId: "fixture",
      managedBy: "extension",
      name: "Fixture",
      description: "",
      placement: "worker",
      command: "node",
      args: ["server.js"],
      env: {
        MINUTES: "4",
        WORD: "private-value",
        GREETING: "",
        SERVICE_TOKEN: "undeclared-token",
        DB_PASS: "undeclared-pass",
        STORE: "postgres://tea:undeclared-address@db/tea",
        DEBUG: "private-value",
        CACHE: "",
        MIRROR: "postgres://localhost/tea",
      },
      secretValues: ["private-value", ""],
      cwd: "/fixture",
    });
    const secrets = () => {
      const row = f.tables.mcpServer![0]!;
      const stored = f.tables.secret!.find((entry) => entry.id === row.secretId)!;
      return oauthMaterialSecrets(
        JSON.parse(f.deps.secrets.load(String(stored.ciphertext), String(stored.id))),
      );
    };
    const first = await f.mcp.register(actor, input);
    expect(redactMcpText("Oolong needs 4 minutes", secrets())).toBe("Oolong needs 4 minutes");
    for (const hidden of [
      "private-value",
      "undeclared-token",
      "undeclared-pass",
      "undeclared-address",
    ])
      expect(redactMcpText(JSON.stringify(input.env), secrets())).not.toContain(hidden);
    expect(await f.mcp.register(actor, input)).toEqual(first);

    // The private greeting was empty at first. Once it has a value, it is hidden.
    await f.mcp.register(actor, {
      ...input,
      env: {
        ...input.env,
        MINUTES: "5",
        GREETING: "Bearer later-value",
        CACHE: "redis://tea:later%2Fcache@cache/0",
        MIRROR: "postgres://tea:later-mirror@db/tea",
      },
      secretValues: ["private-value", "later-value"],
    });
    expect(redactMcpText("5 minutes, later-value", secrets())).toBe("5 minutes, [redacted]");
    // A plain address that gets a password later is hidden, and the password alone is too.
    expect(redactMcpText("redis://tea:later%2Fcache@cache/0", secrets())).toBe("[redacted]");
    expect(redactMcpText("later-mirror failed", secrets())).toBe("[redacted] failed");
  });
  it("leaves a variable alone once the owner has chosen, also after they change it back", () => {
    const next = (env: Record<string, string>, secretValues: string[] = []) => ({
      managedBy: "extension" as const,
      env,
      secretValues,
    });
    const flags = (GREETING: boolean) => ({ env: { GREETING, OTHER: false }, headers: {} });
    let material: McpSecretMaterial = { env: { GREETING: "tea", OTHER: "cup" } };
    material = { ...material, ...managedMcpCredentials({}, next(material.env!)) };
    expect(material.declaredPlain).toEqual(["GREETING", "OTHER"]);
    material = withOwnerCredentialFlags(material, flags(true));
    material = withOwnerCredentialFlags(material, flags(false));
    expect(material.declaredPlain).toEqual(["OTHER"]);
    const later = managedMcpCredentials(material, next({ GREETING: "x-1", OTHER: "x-1" }, ["x-1"]));
    expect(later.credentialFlags?.env).toEqual({ GREETING: false, OTHER: true });
    expect(later.declaredPlain).toBeUndefined();
  });
  it("keeps a managed server's owner classification when its registration refreshes", async () => {
    const f = await fixture();
    const input = ManagedServerInputSchema.parse({
      managedId: "fixture",
      managedBy: "plugin",
      name: "Fixture",
      description: "",
      placement: "worker",
      command: "node",
      args: ["server.js"],
      env: { ROOT_DIR: "/workspace" },
      secretValues: ["/workspace"],
      cwd: "/fixture",
    });
    await f.mcp.register(actor, input);
    const row = f.tables.mcpServer![0]!;
    const original = f.tables.secret![0]!;
    const material = JSON.parse(
      f.deps.secrets.load(String(original.ciphertext), String(original.id)),
    );
    const corrected = await f.deps.secrets.put(
      JSON.stringify({
        ...material,
        redactions: [],
        credentialFlags: { env: { ROOT_DIR: false }, headers: {} },
      }),
      {
        spaceId: actor.spaceId,
        userId: actor.userId,
        operationId: "fixture",
        traceId: "fixture",
        signal: AbortSignal.timeout(10_000),
      },
    );
    Object.assign(original, corrected);
    row.secretId = corrected.id;
    await f.mcp.register(actor, { ...input, description: "Updated" });
    const encrypted = f.tables.secret!.find((entry) => entry.id === row.secretId)!;
    const saved = JSON.parse(
      f.deps.secrets.load(String(encrypted.ciphertext), String(encrypted.id)),
    );
    expect(saved.credentialFlags.env.ROOT_DIR).toBe(false);
    expect(saved.redactions).not.toContain("/workspace");
    const protectedValues = oauthMaterialSecrets(saved);
    expect(redactMcpText("/workspace/report.txt", protectedValues)).toBe("/workspace/report.txt");
    expect(() => assertMemorySafe("/workspace/report.txt", protectedValues)).not.toThrow();
  });
  it.each(["registration first", "classification first"])(
    "serializes managed registration and owner classification: %s",
    async (order) => {
      const f = await fixture();
      const initial = ManagedServerInputSchema.parse({
        managedId: "fixture",
        managedBy: "extension",
        name: "Fixture",
        description: "",
        placement: "worker",
        command: "node",
        args: ["server.js"],
        env: { TOKEN: "synthetic-initial" },
        secretValues: ["synthetic-initial"],
        cwd: "/fixture",
      });
      await f.mcp.register(actor, initial);
      const row = f.tables.mcpServer![0]!;
      const db = f.deps.prisma;
      Object.assign(db, { spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) } });
      Object.assign(db.mcpServer, {
        findFirstOrThrow: vi.fn(async ({ where }: { where: Row }) => {
          const found = f.tables.mcpServer!.find((entry) => matches(entry, where));
          if (!found) throw new Error("Missing row");
          return { ...found };
        }),
      });

      // Each fake transaction owns advisory locks until its callback finishes.
      const held = new Set<string>();
      const waiters = new Map<string, Array<() => void>>();
      const blocked = signal();
      Object.assign(db, {
        $transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
          const releases: Array<() => void> = [];
          const tx = Object.assign(Object.create(db), {
            $executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => {
              const kind = parts[0]?.match(/hashtext\('([^']+)'\)/)?.[1];
              const key = `${kind}:${String(values[0])}`;
              if (held.has(key)) {
                blocked.resolve();
                await new Promise<void>((resume) => {
                  waiters.set(key, [...(waiters.get(key) ?? []), resume]);
                });
              }
              held.add(key);
              releases.push(() => {
                const next = waiters.get(key)?.shift();
                if (next) next();
                else held.delete(key);
              });
              return 1;
            },
          });
          try {
            return await callback(tx);
          } finally {
            for (const release of releases.reverse()) release();
          }
        },
      });
      const handler = new RPCHandler(
        createRouter({
          ...f.deps,
          mcpOAuth: { statusFor: vi.fn(async () => "none") } as RouterDeps["mcpOAuth"],
        }),
      );
      const classify = async () => {
        const { response } = await handler.handle(
          new Request("https://app.example.test/rpc/mcp/servers/update", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              json: { id: row.id, credentialFlags: { env: { TOKEN: false }, headers: {} } },
            }),
          }),
          { prefix: "/rpc", context: { actor } },
        );
        expect(response?.status).toBe(200);
      };
      const refresh = () =>
        f.mcp.register(actor, {
          ...initial,
          args: ["server.js", "--mode=refreshed"],
          env: { TOKEN: "synthetic-rotated" },
          secretValues: ["synthetic-rotated"],
        });
      const firstAtPut = signal();
      const secondAtPut = signal();
      const releaseFirst = signal();
      const put = f.deps.secrets.put.bind(f.deps.secrets);
      let puts = 0;
      vi.spyOn(f.deps.secrets, "put").mockImplementation(async (...args) => {
        puts++;
        if (puts === 1) {
          firstAtPut.resolve();
          await releaseFirst.promise;
        } else secondAtPut.resolve();
        return put(...args);
      });
      const first = order === "registration first" ? refresh() : classify();
      await firstAtPut.promise;
      const second = order === "registration first" ? classify() : refresh();
      const progress = await Promise.race([
        blocked.promise.then(() => "blocked"),
        secondAtPut.promise.then(() => "wrote"),
      ]);
      if (progress === "wrote") await second;
      releaseFirst.resolve();
      await first;
      await second;
      const stored = f.tables.secret!.find((entry) => entry.id === row.secretId)!;
      const material = JSON.parse(
        f.deps.secrets.load(String(stored.ciphertext), String(stored.id)),
      );
      expect(material.env).toEqual({ TOKEN: "synthetic-rotated" });
      expect(material.args).toEqual(["server.js", "--mode=refreshed"]);
      expect(material.credentialFlags.env.TOKEN).toBe(false);
    },
  );
  it("validates and previews config without leaking secrets, and fences stale applies", async () => {
    const f = await fixture();
    const initial = await f.mcp.config(actor);
    const json = JSON.stringify({
      mcpServers: {
        fixture: {
          name: "Fixture",
          command: "node",
          args: ["server.js", "private-value"],
          env: { TOKEN: "private-value" },
        },
      },
    });
    const preview = await f.mcp.preview(actor, { json, revision: initial.revision });
    expect(JSON.stringify(preview)).not.toContain("private-value");
    await f.mcp.apply(actor, preview.id);
    let exported = await f.mcp.config(actor);
    expect(exported.json).toContain("[saved]");
    expect(exported.json).not.toContain("private-value");
    const withoutEnvironment = JSON.parse(exported.json);
    withoutEnvironment.mcpServers.fixture.env = {};
    const removal = await f.mcp.preview(actor, {
      json: JSON.stringify(withoutEnvironment),
      revision: exported.revision,
    });
    expect(JSON.stringify(removal)).not.toContain("private-value");
    await f.mcp.apply(actor, removal.id);
    expect(JSON.stringify(f.tables)).not.toContain("private-value");
    exported = await f.mcp.config(actor);
    expect(exported.json).not.toContain("private-value");
    const next = await f.mcp.preview(actor, {
      json: exported.json.replace('"Fixture"', '"Updated"'),
      revision: exported.revision,
    });
    f.tables.mcpServer![0]!.revision = 5;
    await expect(f.mcp.apply(actor, next.id)).rejects.toThrow("changed");
    expect(() => parseServerConfig('{"mcpServers":{"../bad":{"command":"node"}}}')).toThrow();
    const before = parseServerConfig(json);
    expect(configDiff(before, before)).toEqual([]);
  });
  it("keeps a key that is valid as it is", () => {
    const keys = ["tea-", "tea--pot", "tea_", "0-tea-"];
    const config = parseServerConfig(
      JSON.stringify({
        mcpServers: Object.fromEntries(keys.map((key) => [key, { command: "npx" }])),
      }),
    );
    expect(Object.keys(config.mcpServers)).toEqual(keys);
  });
  it("keeps a server off that another app had switched off", () => {
    const read = (entry: object) =>
      parseServerConfig(JSON.stringify({ mcpServers: { tea: { command: "npx", ...entry } } }))
        .mcpServers.tea!.enabled;
    expect(read({ disabled: true })).toBe(false);
    expect(read({ disabled: false })).toBe(true);
    expect(read({ disabled: true, enabled: true })).toBe(true);
  });
  it("accepts an entry as tool servers publish it", () => {
    const entry = { command: "npx", args: ["-y", "tea-server"] };
    const config = parseServerConfig(
      JSON.stringify({
        mcpServers: {
          tea: entry,
          "Tea Pot": { type: "stdio", ...entry },
          cup: { name: "Cup", ...entry },
        },
      }),
    );
    expect(Object.entries(config.mcpServers).map(([slug, row]) => [slug, row.name])).toEqual([
      ["tea", "tea"],
      ["tea-pot", "Tea Pot"],
      ["cup", "Cup"],
    ]);
    expect(config.mcpServers.tea).toEqual({
      name: "tea",
      description: "",
      enabled: true,
      command: "npx",
      args: ["-y", "tea-server"],
      env: {},
    });
  });
  it.each([
    [{ tea: { args: [] } }, 'Check "command" of "tea".'],
    [{ tea: { command: "npx", args: ["a", 7] } }, 'Check "args.1" of "tea".'],
    [{ tea: { command: "npx", env: { TOKEN: 5 } } }, 'Check "env.TOKEN" of "tea".'],
    [
      { tea: { command: "npx", env: { "my-key": "private-value" } } },
      'Check "env.my-key" of "tea".',
    ],
    [{ tea: { command: "npx", env: { "TOKEN=private-value": "" } } }, 'Check "env" of "tea".'],
    [{ tea: { command: "npx", env: ["private-value"] } }, 'Check "env" of "tea".'],
    [{ tea: "npx" }, 'Check the entry "tea".'],
    [
      { Constructor: { command: "npx" } },
      '"Constructor" is not a valid name. Use letters, digits, "-" and "_".',
    ],
    [
      { "../tea": { command: "npx" } },
      '"../tea" is not a valid name. Use letters, digits, "-" and "_".',
    ],
    [{ Tea: { command: "npx" }, tea: { command: "npx" } }, '"tea" is listed twice.'],
    [
      { tea: { type: "http", url: "https://tools.example.test/mcp" } },
      '"tea" has a web address. Use "Add MCP server" for it.',
    ],
  ])("says which entry to check: %j", (mcpServers, message) => {
    expect(() => parseServerConfig(JSON.stringify({ mcpServers }))).toThrow(
      expect.objectContaining({ code: "BAD_REQUEST", message }),
    );
  });
  it.each([
    {
      name: "removed positional secret",
      credential: { secret: "synthetic-credential" },
      value: "synthetic-credential",
      argument: "synthetic-credential",
      remove: (server: Row) => {
        delete server.secret;
      },
    },
    {
      name: "removed URL-encoded environment credential",
      credential: { env: { TOKEN: "synthetic/credential?" } },
      value: "synthetic/credential?",
      argument: "--token=synthetic%2Fcredential%3F",
      remove: (server: Row) => {
        server.env = {};
      },
    },
    {
      name: "removed secret also entered as an ordinary environment value",
      credential: { secret: "synthetic-credential" },
      value: "synthetic-credential",
      argument: "synthetic-credential",
      remove: (server: Row) => {
        delete server.secret;
        server.env = { LOG_LEVEL: "synthetic-credential" };
      },
    },
  ])(
    "keeps a $name protected after its named entry is removed",
    async ({ name, credential, value, argument, remove }) => {
      const f = await fixture();
      const assertProtected = async () => {
        expect(JSON.stringify(f.tables.mcpServer)).not.toContain(argument);
        expect((await f.mcp.list(actor))[0]?.args).toEqual([
          "server.js",
          argument.startsWith("--token=") ? "--token=[redacted]" : "[redacted]",
        ]);
        expect((await f.mcp.config(actor)).json).not.toContain(argument);
        const row = f.tables.mcpServer![0]!;
        const encrypted = f.tables.secret!.find((entry) => entry.id === row.secretId)!;
        const material = JSON.parse(
          f.deps.secrets.load(String(encrypted.ciphertext), String(encrypted.id)),
        );
        const runtimeSecrets = oauthMaterialSecrets(material);
        expect(runtimeSecrets).toContain(value);
        const logs = new McpLogBuffer(runtimeSecrets);
        logs.append(`diagnostic ${value}\n`);
        expect(JSON.stringify(logs.snapshot())).not.toContain(value);
        expect(redactMcpValue({ result: value }, runtimeSecrets)).toEqual({
          result: "[redacted]",
        });
        return material;
      };
      const initial = await f.mcp.config(actor);
      const created = await f.mcp.preview(actor, {
        revision: initial.revision,
        json: JSON.stringify({
          mcpServers: {
            fixture: {
              name: "Fixture",
              command: "node",
              args: ["server.js", argument],
              ...credential,
            },
          },
        }),
      });
      await f.mcp.apply(actor, created.id);
      const current = await f.mcp.config(actor);
      const changed = JSON.parse(current.json);
      remove(changed.mcpServers.fixture);
      const removal = await f.mcp.preview(actor, {
        revision: current.revision,
        json: JSON.stringify(changed),
      });
      await f.mcp.apply(actor, removal.id);
      const material = await assertProtected();
      expect(material.argumentRedactions).toContain(value);
      if (name === "removed secret also entered as an ordinary environment value") {
        const exported = await f.mcp.config(actor);
        const renamed = await f.mcp.preview(actor, {
          revision: exported.revision,
          json: exported.json.replace('"Fixture"', '"Updated"'),
        });
        await f.mcp.apply(actor, renamed.id);
        const afterRename = await assertProtected();
        expect(afterRename.credentialFlags.env.LOG_LEVEL).toBe(false);
        expect(afterRename.argumentRedactions).toContain(value);

        const current = await f.mcp.config(actor);
        const withoutEnvironment = JSON.parse(current.json);
        withoutEnvironment.mcpServers.fixture.env = {};
        const removedEnvironment = await f.mcp.preview(actor, {
          revision: current.revision,
          json: JSON.stringify(withoutEnvironment),
        });
        await f.mcp.apply(actor, removedEnvironment.id);
        const afterEnvironmentRemoval = await assertProtected();
        expect(afterEnvironmentRemoval.env).toEqual({});
        expect(afterEnvironmentRemoval.argumentRedactions).toContain(value);

        const finalConfig = await f.mcp.config(actor);
        const withoutArgument = JSON.parse(finalConfig.json);
        withoutArgument.mcpServers.fixture.args = ["server.js"];
        const removedArgument = await f.mcp.preview(actor, {
          revision: finalConfig.revision,
          json: JSON.stringify(withoutArgument),
        });
        await f.mcp.apply(actor, removedArgument.id);
        const finalRow = f.tables.mcpServer![0]!;
        const finalSecret = f.tables.secret!.find((entry) => entry.id === finalRow.secretId)!;
        const finalMaterial = JSON.parse(
          f.deps.secrets.load(String(finalSecret.ciphertext), String(finalSecret.id)),
        );
        expect(finalMaterial.argumentRedactions).not.toContain(value);
        expect(oauthMaterialSecrets(finalMaterial)).not.toContain(value);
      }
    },
  );
  it.each([
    { name: "absent", argumentRedactions: undefined, otherArgument: undefined },
    { name: "empty", argumentRedactions: [], otherArgument: undefined },
    {
      name: "already covered",
      argumentRedactions: ["synthetic-credential"],
      otherArgument: undefined,
    },
    {
      name: "covering another launch credential",
      argumentRedactions: ["other-credential"],
      otherArgument: "other-credential",
    },
  ])(
    "promotes legacy launch redactions with $name argument redactions",
    async ({ argumentRedactions, otherArgument }) => {
      const f = await fixture();
      const value = "synthetic-credential";
      const args = ["server.js", value, ...(otherArgument ? [otherArgument] : [])];
      const redactedArgs = ["server.js", "[redacted]", ...(otherArgument ? ["[redacted]"] : [])];
      const initial = await f.mcp.config(actor);
      const created = await f.mcp.preview(actor, {
        revision: initial.revision,
        json: JSON.stringify({
          mcpServers: {
            fixture: {
              name: "Fixture",
              command: "node",
              args,
              secret: value,
            },
          },
        }),
      });
      await f.mcp.apply(actor, created.id);
      const row = f.tables.mcpServer![0]!;
      const encrypted = f.tables.secret![0]!;
      const legacy = await f.deps.secrets.put(
        JSON.stringify({
          command: "node",
          args,
          env: {},
          redactions: [value],
          ...(argumentRedactions ? { argumentRedactions } : {}),
        }),
        {
          spaceId: actor.spaceId,
          userId: actor.userId,
          operationId: "fixture",
          traceId: "fixture",
          signal: AbortSignal.timeout(10_000),
        },
      );
      Object.assign(encrypted, legacy);
      row.secretId = legacy.id;

      const current = await f.mcp.config(actor);
      const withEnvironment = JSON.parse(current.json);
      withEnvironment.mcpServers.fixture.env = { LOG_LEVEL: value };
      const added = await f.mcp.preview(actor, {
        revision: current.revision,
        json: JSON.stringify(withEnvironment),
      });
      expect(JSON.stringify(added)).not.toContain(value);
      await f.mcp.apply(actor, added.id);
      expect((await f.mcp.list(actor))[0]?.args).toEqual(redactedArgs);
      const saved = f.tables.secret!.find((entry) => entry.id === row.secretId)!;
      const material = JSON.parse(f.deps.secrets.load(String(saved.ciphertext), String(saved.id)));
      expect(material.argumentRedactions).toEqual(otherArgument ? [otherArgument, value] : [value]);
      expect(oauthMaterialSecrets(material)).toContain(value);
      const logs = new McpLogBuffer(oauthMaterialSecrets(material));
      logs.append(`diagnostic ${value}\n`);
      expect(JSON.stringify(logs.snapshot())).not.toContain(value);
      expect(redactMcpValue({ result: value }, oauthMaterialSecrets(material))).toEqual({
        result: "[redacted]",
      });

      const exported = await f.mcp.config(actor);
      const withoutEnvironment = JSON.parse(exported.json);
      withoutEnvironment.mcpServers.fixture.env = {};
      const removed = await f.mcp.preview(actor, {
        revision: exported.revision,
        json: JSON.stringify(withoutEnvironment),
      });
      await f.mcp.apply(actor, removed.id);
      expect(JSON.stringify(f.tables.mcpServer)).not.toContain(value);
      expect((await f.mcp.list(actor))[0]?.args).toEqual(redactedArgs);
      expect((await f.mcp.config(actor)).json).not.toContain(value);
    },
  );
  it("lets an owner mark a still-named launch value non-secret after a config save", async () => {
    const f = await fixture();
    const credential = "synthetic-credential";
    const namedCredential = "named-credential";
    const initial = await f.mcp.config(actor);
    const created = await f.mcp.preview(actor, {
      revision: initial.revision,
      json: JSON.stringify({
        mcpServers: {
          fixture: {
            name: "Fixture",
            command: "node",
            args: ["server.js", "--root", "/workspace", credential, namedCredential],
            env: { ROOT_DIR: "/workspace" },
            secret: namedCredential,
          },
        },
      }),
    });
    await f.mcp.apply(actor, created.id);
    const row = f.tables.mcpServer![0]!;
    const encrypted = f.tables.secret!.find((entry) => entry.id === row.secretId)!;
    const legacy = await f.deps.secrets.put(
      JSON.stringify({
        command: "node",
        args: ["server.js", "--root", "/workspace", credential, namedCredential],
        env: { ROOT_DIR: "/workspace" },
        secret: namedCredential,
        redactions: ["/workspace", credential, namedCredential],
      }),
      {
        spaceId: actor.spaceId,
        userId: actor.userId,
        operationId: "fixture",
        traceId: "fixture",
        signal: AbortSignal.timeout(10_000),
      },
    );
    Object.assign(encrypted, legacy);
    row.secretId = legacy.id;
    const current = await f.mcp.config(actor);
    const renamed = await f.mcp.preview(actor, {
      revision: current.revision,
      json: current.json.replace('"Fixture"', '"Updated"'),
    });
    await f.mcp.apply(actor, renamed.id);
    const db = f.deps.prisma;
    Object.assign(db, { spaceMember: { findUnique: vi.fn(async () => ({ role: "owner" })) } });
    Object.assign(db.mcpServer, {
      findFirstOrThrow: vi.fn(async ({ where }: { where: Row }) => {
        const found = f.tables.mcpServer!.find((entry) => matches(entry, where));
        if (!found) throw new Error("Missing row");
        return { ...found };
      }),
    });
    const handler = new RPCHandler(
      createRouter({
        ...f.deps,
        mcpOAuth: { statusFor: vi.fn(async () => "none") } as RouterDeps["mcpOAuth"],
      }),
    );
    const { response } = await handler.handle(
      new Request("https://app.example.test/rpc/mcp/servers/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          json: { id: row.id, credentialFlags: { env: { ROOT_DIR: false }, headers: {} } },
        }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    expect(response?.status).toBe(200);
    const currentSecret = f.tables.secret!.find((entry) => entry.id === row.secretId)!;
    const material = JSON.parse(
      f.deps.secrets.load(String(currentSecret.ciphertext), String(currentSecret.id)),
    );
    expect(material.credentialFlags.env.ROOT_DIR).toBe(false);
    expect(material.argumentRedactions).toEqual([credential]);
    const runtimeSecrets = oauthMaterialSecrets(material);
    expect(redactMcpValue({ result: "/workspace/report.txt" }, runtimeSecrets)).toEqual({
      result: "/workspace/report.txt",
    });
    expect(redactMcpValue({ result: credential }, runtimeSecrets)).toEqual({
      result: "[redacted]",
    });
  });
  it("does not persist an ordinary environment value as a redaction after a config edit", async () => {
    const f = await fixture();
    const initial = await f.mcp.config(actor);
    const created = await f.mcp.preview(actor, {
      revision: initial.revision,
      json: JSON.stringify({
        mcpServers: { fixture: { name: "Fixture", command: "node", env: { LOG_LEVEL: "info" } } },
      }),
    });
    await f.mcp.apply(actor, created.id);
    const current = await f.mcp.config(actor);
    const edited = await f.mcp.preview(actor, {
      revision: current.revision,
      json: current.json.replace('"Fixture"', '"Updated"'),
    });
    await f.mcp.apply(actor, edited.id);
    const row = f.tables.mcpServer![0]!;
    const encrypted = f.tables.secret!.find((entry) => entry.id === row.secretId)!;
    const material = JSON.parse(
      f.deps.secrets.load(String(encrypted.ciphertext), String(encrypted.id)),
    );
    expect(material.credentialFlags.env.LOG_LEVEL).toBe(false);
    expect(material.redactions).not.toContain("info");
    const protectedValues = oauthMaterialSecrets(material);
    expect(redactMcpText("information", protectedValues)).toBe("information");
    expect(() => assertMemorySafe("information", protectedValues)).not.toThrow();
  });
  it("imports file skills and lists file, taught and learned kinds with runtime enablement", async () => {
    const f = await fixture();
    await f.skills.import(actor, [
      {
        path: "fixture/SKILL.md",
        bytes: Buffer.from(
          "---\nname: Fixture\ndescription: Fixture recipe\n---\nFollow these steps.",
        ),
      },
    ]);
    const file = (await f.skills.list(actor))[0]!;
    f.tables.agentSkill!.push({
      ...f.tables.agentSkill![0],
      id: "learned",
      name: "Learned",
      source: "learned",
      origin: "learned",
      botId: "bot",
      documentId: null,
      content: "---\nname: Learned\ndescription: Learned recipe\n---\nSteps.",
    });
    f.tables.taughtSkill!.push({
      ...actor,
      id: "taught",
      botId: "bot",
      name: "Taught",
      goal: "Demo recipe",
      status: "saved",
      enabled: true,
      documentId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect((await f.skills.list(actor)).map((row) => row.kind).sort()).toEqual([
      "file",
      "learned",
      "taught",
    ]);
    await f.skills.setEnabled(actor, { id: file.id, kind: "file", enabled: false });
    expect(f.tables.agentSkill![0]?.enabled).toBe(false);
    expect(customizationCatalog.skills).toHaveLength(1);
    await expect(
      f.skills.setEnabled(
        { ...actor, spaceId: "foreign" },
        { id: file.id, kind: "file", enabled: true },
      ),
    ).rejects.toThrow();
  });
  it("requires a scoped preview and materializes and removes only a plugin's components", async () => {
    const f = await fixture();
    const preview = await f.plugins.preview(actor, { name: "review-kit", catalogId: "review-kit" });
    expect(preview.summary.skills).toHaveLength(1);
    expect(preview.summary.commands).toHaveLength(1);
    await expect(f.plugins.install({ ...actor, userId: "foreign" }, preview.id)).rejects.toThrow();
    const plugin = await f.plugins.install(actor, preview.id);
    expect((await f.plugins.list(actor)).installs).toHaveLength(1);
    expect(f.tables.agentSkill?.map((row) => [row.componentKind, row.enabled])).toEqual([
      ["skill", true],
      ["command", true],
    ]);
    f.tables.agentSkill!.push({ id: "unrelated", ...actor });
    await f.plugins.uninstall(actor, plugin.id);
    expect(f.tables.agentSkill).toEqual([{ id: "unrelated", ...actor }]);
    expect((await f.plugins.list(actor)).installs).toEqual([]);
    const dirs = await readdir(path.join(f.deps.dataDir, "plugins"));
    expect(await readdir(path.join(f.deps.dataDir, "plugins", dirs[0]!))).toEqual([]);
    expect(resolvePluginVariables("${CLAUDE_PLUGIN_ROOT}/server.js", "/fixture")).toBe(
      "/fixture/server.js",
    );
    expect(() => resolvePluginVariables("${UNKNOWN}", "/fixture")).toThrow();
  });
  it("installs a marketplace snapshot with encrypted MCP configuration and removes it completely", async () => {
    const f = await fixture();
    const file = (path: string, value: unknown) => ({
      path,
      bytes: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)),
    });
    const marketplace = await f.plugins.addMarketplace(actor, {
      files: [
        file(".claude-plugin/marketplace.json", {
          name: "fixture-market",
          owner: { name: "Fixture publisher" },
          plugins: [{ name: "fixture", source: "./plugins/fixture", category: "Review" }],
        }),
        file("plugins/fixture/.claude-plugin/plugin.json", { name: "fixture" }),
        file("plugins/fixture/.mcp.json", {
          mcpServers: {
            fixture: {
              command: "node",
              args: ["${CLAUDE_PLUGIN_ROOT}/server.js"],
              env: { TOKEN: "fixture-private-token" },
            },
          },
        }),
        file("plugins/fixture/server.js", "fixture"),
        file("plugins/fixture/commands/review.md", "Review input."),
        file("plugins/fixture/skills/tea/SKILL.md", "---\nname: tea\ndescription: Tea\n---\nBrew."),
        file("plugins/fixture/skills/tea/more.md", "Seventy degrees."),
        file("plugins/fixture/output-styles/brief.md", "Keep responses brief."),
      ],
    });
    const preview = await f.plugins.preview(actor, {
      name: "fixture",
      marketplaceId: marketplace.id,
    });
    expect(preview.summary).toMatchObject({
      servers: ["fixture"],
      commands: ["commands/review.md"],
      instructions: ["output-styles/brief.md"],
    });
    expect(JSON.stringify(f.tables)).not.toContain("fixture-private-token");
    const decoded = f.plugins
      .files(actor, preview.id)
      .map((entry) => Buffer.from(entry.content, "base64").toString())
      .join("\n");
    expect(decoded).not.toContain("fixture-private-token");
    const plugin = await f.plugins.install(actor, preview.id);
    expect(f.tables.mcpServer![0]).toMatchObject({
      enabled: true,
      managedBy: "plugin",
      pluginId: plugin.id,
      env: { TOKEN: true },
    });
    expect(JSON.stringify(f.tables)).not.toContain("fixture-private-token");
    const skill = f.tables.agentSkill!.find((row) => row.name === "fixture:tea")!;
    const kept = skillFilesFolder(f.deps.dataDir, actor, String(skill.bundleId));
    expect((await readdir(kept)).sort()).toEqual(["SKILL.md", "more.md"]);
    expect(f.tables.agentSkill!.filter((row) => row.bundleId)).toHaveLength(1);
    await expect(f.plugins.removeMarketplace(actor, marketplace.id)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Uninstall this marketplace's plugins first.",
    });
    const second = await f.plugins.preview(actor, {
      name: "fixture",
      marketplaceId: marketplace.id,
    });
    await expect(f.plugins.install(actor, second.id)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "A plugin with that name is already installed.",
    });
    await f.plugins.uninstall(actor, plugin.id);
    expect(await readdir(path.dirname(kept))).toEqual([]);
    expect(f.tables.mcpServer).toEqual([]);
    await f.plugins.removeMarketplace(actor, marketplace.id);
    expect(f.tables.secret).toEqual([]);
  });
  it("counts only the owner's enabled connections needing reconnection through the public RPC", async () => {
    const f = await fixture();
    f.tables.mcpServer!.push(
      { id: "failed", ...actor, enabled: true, connectionState: "discovery-failed" },
      { id: "expired", ...actor, enabled: true, connectionState: "connected" },
      {
        id: "local-sign-in",
        ...actor,
        enabled: true,
        connectionState: "needs-sign-in",
        transport: "host-cli",
      },
      { id: "disabled", ...actor, enabled: false, connectionState: "discovery-failed" },
      {
        id: "foreign",
        ...actor,
        userId: "another",
        enabled: true,
        connectionState: "discovery-failed",
      },
    );
    f.deps.mcpOAuth = {
      statusFor: vi.fn(async (row: { id: string }) =>
        row.id === "expired" ? "reconnect" : "none",
      ),
    } as unknown as RouterDeps["mcpOAuth"];
    const handler = new RPCHandler(createCustomizationRoutes(f.deps));
    const call = (owner: Actor | null) =>
      handler.handle(
        new Request("https://app.example.test/rpc/connectors/summary", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: {} }),
        }),
        { prefix: "/rpc", context: { actor: owner } },
      );
    expect(await (await call(actor)).response?.json()).toEqual({
      json: { needingReconnection: 3 },
    });
    expect((await call(null)).response?.status).toBe(401);
  });
  it("rolls back files and plugin metadata when a memory component cannot be committed", async () => {
    const f = await fixture();
    const preview = await f.plugins.preview(actor, { name: "review-kit", catalogId: "review-kit" });
    vi.spyOn(f.deps.memoryDocuments!, "commit").mockRejectedValueOnce(
      new Error("Fixture memory unavailable"),
    );
    await expect(f.plugins.install(actor, preview.id)).rejects.toThrow("memory unavailable");
    expect(f.tables.pluginInstall).toEqual([]);
    expect(f.tables.agentSkill).toEqual([]);
    expect(f.tables.mcpServer).toEqual([]);
  });
  it("says why a marketplace, a plugin or a skill could not be added", async () => {
    const f = await fixture();
    const handler = new RPCHandler(createCustomizationRoutes(f.deps));
    const call = async (procedure: string, input: unknown) => {
      const { response } = await handler.handle(
        new Request(`https://app.example.test/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: input }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
      const body = (await response!.json()) as { json: Record<string, unknown> };
      return { status: response!.status, ...body.json };
    };
    const file = (path: string, value: unknown) => ({
      path,
      content: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString(
        "base64",
      ),
    });
    const market = (name: string, source: string) => [
      file("marketplace.json", {
        name,
        owner: { name: "Fixture publisher" },
        plugins: [{ name: "fixture", source }],
      }),
    ];
    const refused = async (procedure: string, input: unknown, message: string, status = 400) =>
      expect(await call(procedure, input)).toMatchObject({ status, message });

    const add = "plugins/addMarketplace";
    await refused(
      add,
      { files: [file("notes.txt", "x")] },
      "Choose a marketplace containing marketplace.json.",
    );
    await refused(
      add,
      { files: [file("marketplace.json", "{")] },
      "The plugin manifest is not valid JSON.",
    );
    await refused(add, { url: "tea" }, "Enter an HTTPS or SSH repository URL.");
    await refused(
      add,
      { url: "https://example.test/owner/name" },
      "Use the address of a repository, such as https://github.com/owner/name, without credentials.",
    );
    await refused(
      add,
      { url: "ssh://git@github.com/owner/name" },
      "Use an HTTPS marketplace repository URL.",
    );
    const added = await call(add, { files: market("fixture-market", "./missing") });
    expect(added).toMatchObject({ status: 200, name: "fixture-market" });
    await refused(
      add,
      { files: market("fixture-market", "./missing") },
      "A marketplace with that name is already added.",
      409,
    );
    const missing = await call("plugins/preview", {
      name: "fixture",
      marketplaceId: (added as Record<string, unknown>).id,
    });
    expect(missing).toMatchObject({
      status: 400,
      message: "The plugin's folder was not found in the marketplace.",
    });
    const latin = {
      ...file("marketplace.json", ""),
      content: Buffer.from([0xe9]).toString("base64"),
    };
    await refused(
      add,
      { files: [latin] },
      "marketplace.json is not UTF-8 text. Save it as UTF-8 and try again.",
    );

    const skills = "customizationSkills/import";
    await refused(
      skills,
      { zip: Buffer.from("not a zip").toString("base64") },
      "Choose a valid ZIP, MCPB, or DXT bundle.",
    );
    await refused(
      skills,
      { files: [file("notes.txt", "x")] },
      "Choose a folder or ZIP containing up to 50 SKILL.md files.",
    );
    const skill = [file("SKILL.md", "---\nname: Fold\ndescription: Fold napkins\n---\nFold.")];
    expect(await call(skills, { files: skill })).toMatchObject({ status: 200 });
    await refused(skills, { files: skill }, 'A skill with the name "Fold" already exists.', 409);
  });
  it("keeps the text of an unexpected failure to itself", async () => {
    const denied = Object.assign(new Error("EACCES: permission denied, open '/private/data'"), {
      code: "EACCES",
    });
    await expect(
      readableCheck(() => {
        throw denied;
      }),
    ).rejects.toBe(denied);
    const internal = new TypeError("undefined is not a function");
    await expect(readableCheck(() => Promise.reject(internal))).rejects.toBe(internal);
  });
});
