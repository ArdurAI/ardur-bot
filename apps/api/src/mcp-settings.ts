import { createHash, randomUUID } from "node:crypto";
import type { AdapterContext } from "@ardurbot/adapter-kit";
import type { EncryptedSecretStore } from "@ardurbot/adapters";
import { lockMcpServerRevision, McpConnector } from "@ardurbot/adapters";
import type {
  Actor,
  LocalServerConfig,
  ManagedServerInputSchema,
  McpCredentialFlags,
} from "@ardurbot/contracts";
import {
  LocalServerConfigSchema,
  McpDiagnosticsSchema,
  mcpCredentialFlagsForEntries,
  mcpEntryIsSecret,
} from "@ardurbot/contracts";
import { deriveMcpSlug } from "@ardurbot/core";
import type { McpServer, Prisma, PrismaClient } from "@ardurbot/db";
import { IsolationError } from "@ardurbot/db";
import {
  argumentSecrets,
  mcpTextContainsSecret,
  redactMcpArguments,
  redactMcpText,
} from "@ardurbot/host-runtime/mcp-diagnostics";
import { ORPCError } from "@orpc/server";
import type * as z from "zod";
import type { HostBridge } from "./host-bridge.js";
import { hostMcpRegistration, UNREADABLE_SERVER } from "./host-mcp-routes.js";
import { independentMcpRedactions, managedMcpCredentials } from "./mcp-material.js";
import { mcpServerDto } from "./mcp-server-dto.js";
import { createOwnerPreviews } from "./pending-previews.js";

type Owner = Pick<Actor, "spaceId" | "userId">;
type Material = {
  redactions?: string[];
  argumentRedactions?: string[];
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  secret?: string;
  credentialFlags?: McpCredentialFlags;
  declaredPlain?: string[];
};
type ManagedInput = z.infer<typeof ManagedServerInputSchema>;
const saved = "[saved]";
const scope = (owner: Owner) => ({ spaceId: owner.spaceId, userId: owner.userId });
function context(owner: Owner): AdapterContext {
  return {
    ...owner,
    operationId: "mcp-settings",
    traceId: "mcp-settings",
    signal: AbortSignal.timeout(30_000),
  };
}
function revision(rows: McpServer[]) {
  return createHash("sha256")
    .update(JSON.stringify(rows.map((row) => [row.id, row.revision]).sort()))
    .digest("hex");
}
function publicConfig(
  config: LocalServerConfig,
  redactions: Record<string, string[]> = {},
): LocalServerConfig {
  return {
    mcpServers: Object.fromEntries(
      Object.entries(config.mcpServers).map(([slug, server]) => [
        slug,
        {
          ...server,
          command: redactMcpText(server.command, [
            ...(redactions[slug] ?? []),
            ...Object.values(server.env),
            ...(server.secret ? [server.secret] : []),
          ]),
          args: redactMcpArguments(server.args, [
            ...(redactions[slug] ?? []),
            ...Object.values(server.env),
            ...(server.secret ? [server.secret] : []),
          ]),
          env: Object.fromEntries(Object.keys(server.env).map((key) => [key, "[redacted]"])),
          ...(server.secret ? { secret: "[redacted]" } : {}),
        },
      ]),
    ),
  };
}
export function configDiff(
  before: LocalServerConfig,
  after: LocalServerConfig,
  redactions: Record<string, string[]> = {},
) {
  const a = publicConfig(before, redactions).mcpServers,
    b = publicConfig(after, redactions).mcpServers;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap((name) => {
    const left = a[name] ? JSON.stringify(a[name], null, 2) : null;
    const right = b[name] ? JSON.stringify(b[name], null, 2) : null;
    // Changed secrets must produce a visible change, even though neither value is returned.
    if (JSON.stringify(before.mcpServers[name]) === JSON.stringify(after.mcpServers[name]))
      return [];
    return [
      {
        name,
        action: (!left ? "add" : !right ? "remove" : "change") as "add" | "change" | "remove",
        before: left,
        after: right,
      },
    ];
  });
}
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const invalidName = (name: string) =>
  `"${name}" is not a valid name. Use letters, digits, "-" and "_".`;
/** Tool servers publish entries without a name, under keys such as "GitHub" or "My Server". */
function publishedEntries(servers: Record<string, unknown>) {
  const entries = new Map<string, unknown>();
  for (const [key, entry] of Object.entries(servers)) {
    if (isObject(entry) && !("command" in entry) && typeof entry.url === "string")
      throw new ORPCError("BAD_REQUEST", {
        message: `"${key}" has a web address. Use "Add MCP server" for it.`,
      });
    // A key that is valid as it is may belong to a saved server and must not change.
    const slug =
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key) && /^[A-Za-z0-9][\w./ -]*$/.test(key)
        ? deriveMcpSlug(key)
        : key;
    // "constructor" and "__proto__" mean something else to JavaScript.
    if (slug in {}) throw new ORPCError("BAD_REQUEST", { message: invalidName(key) });
    if (entries.has(slug))
      throw new ORPCError("BAD_REQUEST", { message: `"${key}" is listed twice.` });
    entries.set(
      slug,
      // Other apps switch a server off with "disabled".
      isObject(entry)
        ? { name: key, ...(entry.disabled === true ? { enabled: false } : {}), ...entry }
        : entry,
    );
  }
  return Object.fromEntries(entries);
}
export function parseServerConfig(json: string): LocalServerConfig {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new ORPCError("BAD_REQUEST", { message: "Enter valid JSON." });
  }
  const result = LocalServerConfigSchema.safeParse(
    isObject(value) && isObject(value.mcpServers)
      ? { ...value, mcpServers: publishedEntries(value.mcpServers) }
      : value,
  );
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const [list, server, ...path] = issue?.path ?? [];
  // A pasted "TOKEN=value" can stand where a name belongs. Never repeat it.
  const field = path.filter((part) => /^[\w.-]{1,64}$/.test(String(part)));
  const named = list === "mcpServers" && server !== undefined;
  throw new ORPCError("BAD_REQUEST", {
    message: !named
      ? "Check server names, commands, arguments, and environment fields."
      : field.length
        ? `Check "${field.join(".")}" of "${String(server)}".`
        : issue?.code === "invalid_key"
          ? invalidName(String(server))
          : `Check the entry "${String(server)}".`,
  });
}

export function createMcpSettings(deps: {
  prisma: PrismaClient;
  secrets: EncryptedSecretStore;
  hostBridge?: HostBridge;
}) {
  const previews = createOwnerPreviews<{
    owner: Owner;
    revision: string;
    config: LocalServerConfig;
    redactions: Record<string, string[]>;
    argumentRedactions: Record<string, string[]>;
    expires: number;
  }>();
  async function requireHostOwner(owner: Owner) {
    const deployment = await deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    });
    if (
      deployment?.ownerUserId !== owner.userId ||
      !deps.hostBridge ||
      !(await deps.hostBridge.programHost(owner.userId)).configured
    )
      throw new ORPCError("FORBIDDEN", { message: "Connect this computer as its owner first." });
  }
  async function stopHost(owner: Owner, rows: McpServer[]) {
    if (!deps.hostBridge || !(await deps.hostBridge.programHost(owner.userId)).connected) return;
    for (const row of rows.filter((row) => row.placement === "host"))
      await deps.hostBridge.result(
        { op: "mcp.stop", serverId: row.id, revision: row.revision },
        context(owner),
      );
  }
  async function material(
    row: McpServer,
    tx: Prisma.TransactionClient = deps.prisma,
  ): Promise<Material> {
    if (!row.secretId) return {};
    const secret = await tx.secret.findFirst({ where: { ...scope(row), id: row.secretId } });
    if (!secret) throw new Error("Reconnect this server to restore its configuration.");
    return JSON.parse(deps.secrets.load(secret.ciphertext, secret.id));
  }
  async function localRows(owner: Owner, tx: Prisma.TransactionClient = deps.prisma) {
    return tx.mcpServer.findMany({
      where: { ...scope(owner), transport: "stdio" },
      orderBy: { slug: "asc" },
    });
  }
  async function configuration(
    rows: McpServer[],
    reveal: boolean,
    tx?: Prisma.TransactionClient,
  ): Promise<LocalServerConfig> {
    const entries = await Promise.all(
      rows
        .filter((row) => !row.managedBy && !row.catalogId)
        .map(async (row) => {
          const stored = await material(row, tx);
          const args = stored.args ?? (Array.isArray(row.args) ? row.args.map(String) : []);
          const env = stored.env ?? {};
          const secrets = [
            ...(stored.redactions ?? []),
            ...(stored.argumentRedactions ?? []),
            ...Object.values(env),
            ...(stored.secret ? [stored.secret] : []),
          ];
          const redacted = redactMcpArguments(args, secrets);
          const command = stored.command ?? row.command ?? "";
          return [
            row.slug,
            {
              name: row.name,
              description: row.description,
              enabled: row.enabled,
              command: reveal || redactMcpText(command, secrets) === command ? command : saved,
              args: reveal ? args : args.map((arg, i) => (arg === redacted[i] ? arg : saved)),
              env: reveal ? env : Object.fromEntries(Object.keys(env).map((key) => [key, saved])),
              ...(stored.secret ? { secret: reveal ? stored.secret : saved } : {}),
            },
          ];
        }),
    );
    return { mcpServers: Object.fromEntries(entries) };
  }
  async function store(owner: Owner, value: Material, tx: Prisma.TransactionClient) {
    const secret = await deps.secrets.put(
      JSON.stringify({
        ...value,
        credentialFlags: value.credentialFlags ?? mcpCredentialFlagsForEntries({}, value),
      }),
      context(owner),
    );
    await tx.secret.create({
      data: { ...scope(owner), id: secret.id, kind: "mcp", ciphertext: secret.ciphertext },
    });
    return secret.id;
  }
  async function removeRows(rows: McpServer[], tx: Prisma.TransactionClient) {
    for (const row of rows) {
      await tx.mcpServer.delete({ where: { id: row.id } });
      if (row.secretId) await tx.secret.deleteMany({ where: { ...scope(row), id: row.secretId } });
    }
  }
  return {
    async register(owner: Owner, input: ManagedInput) {
      if (input.placement === "host") await requireHostOwner(owner);
      const row = await deps.prisma.$transaction(async (tx) => {
        const lock = `${owner.spaceId}:${owner.userId}:${input.managedBy}:${input.managedId}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('managed-mcp'), hashtext(${lock}))`;
        const candidate = await tx.mcpServer.findFirst({
          where: { ...scope(owner), managedBy: input.managedBy, managedId: input.managedId },
        });
        if (candidate) await lockMcpServerRevision(tx, candidate.id, owner);
        const existing = candidate
          ? await tx.mcpServer.findFirst({ where: { ...scope(owner), id: candidate.id } })
          : null;
        const previous = existing ? await material(existing, tx) : {};
        const value: Material = {
          command: input.command,
          args: input.args,
          env: input.env,
          ...managedMcpCredentials(previous, input),
          cwd: input.cwd,
          redactions: independentMcpRedactions({
            // The password in an address stays hidden when it stands alone.
            redactions: [
              ...input.secretValues,
              ...Object.values(input.env).flatMap((entry) => argumentSecrets([entry])),
            ],
            env: input.env,
          }),
        };
        if (
          existing &&
          JSON.stringify(previous) === JSON.stringify(value) &&
          existing.name === input.name &&
          existing.description === input.description &&
          existing.placement === input.placement
        )
          return existing;
        const secretId = await store(owner, value, tx);
        const data = {
          ...scope(owner),
          name: input.name,
          description: input.description,
          transport: "stdio",
          command: redactMcpText(input.command, [
            ...Object.values(input.env),
            ...input.secretValues,
          ]),
          args: redactMcpArguments(input.args, [
            ...Object.values(input.env),
            ...input.secretValues,
          ]),
          env: Object.fromEntries(Object.keys(input.env).map((key) => [key, true])),
          secretId,
          managedBy: input.managedBy,
          managedId: input.managedId,
          placement: input.placement,
        };
        const updated = existing
          ? await tx.mcpServer.update({
              where: {
                id: existing.id,
                revision: existing.revision,
                secretId: existing.secretId,
              },
              data: { ...data, revision: { increment: 1 } },
            })
          : await tx.mcpServer.create({
              data: {
                ...data,
                slug: `${input.managedBy}-${createHash("sha256").update(input.managedId).digest("hex").slice(0, 24)}`,
              },
            });
        if (existing?.secretId)
          await tx.secret.deleteMany({ where: { ...scope(owner), id: existing.secretId } });
        return updated;
      });
      await McpConnector.invalidateConnection(row.id, owner);
      return { serverId: row.id, revision: row.revision, ...scope(owner) };
    },
    async removeManaged(
      owner: Owner,
      input: { managedBy: "extension" | "plugin"; managedId: string },
    ) {
      const rows = await deps.prisma.mcpServer.findMany({ where: { ...scope(owner), ...input } });
      await stopHost(owner, rows);
      await deps.prisma.$transaction((tx) => removeRows(rows, tx));
      await Promise.all(rows.map((row) => McpConnector.invalidateConnection(row.id, owner)));
      return { ok: true as const };
    },
    async list(owner: Owner) {
      return (await localRows(owner)).map((row) => mcpServerDto(row));
    },
    async logs(owner: Owner, serverId: string) {
      const row = await deps.prisma.mcpServer.findFirst({
        where: { ...scope(owner), id: serverId, transport: "stdio" },
        include: { secret: true },
      });
      if (!row) throw new IsolationError();
      if (row.placement === "host") {
        const diagnostics = McpDiagnosticsSchema.safeParse(row.diagnostics).data;
        if (!row.enabled && diagnostics?.status === "error") return diagnostics;
        if (
          !row.enabled ||
          !deps.hostBridge ||
          !(await deps.hostBridge.programHost(owner.userId)).connected
        )
          return { status: "stopped" as const, lastError: null, lines: [], updatedAt: null };
        // Such a server is never started, so the computer has nothing to say about it.
        if (!hostMcpRegistration(deps, row))
          return {
            status: "error" as const,
            lastError: UNREADABLE_SERVER,
            lines: [],
            updatedAt: null,
          };
        return McpDiagnosticsSchema.parse(
          await deps.hostBridge.result(
            { op: "mcp.status", serverId, revision: row.revision },
            context(owner),
          ),
        );
      }
      const diagnostics = McpDiagnosticsSchema.safeParse(row.diagnostics).data ?? {
        status: "stopped" as const,
        lastError: null,
        lines: [],
        updatedAt: null,
      };
      if (
        !row.enabled ||
        (diagnostics.status === "running" &&
          (!diagnostics.updatedAt || Date.now() - Date.parse(diagnostics.updatedAt) > 90_000))
      )
        diagnostics.status = "stopped";
      return diagnostics;
    },
    async config(owner: Owner) {
      const rows = await localRows(owner);
      return {
        json: JSON.stringify(await configuration(rows, false), null, 2),
        revision: revision(rows),
      };
    },
    async preview(owner: Owner, input: { json: string; revision: string }) {
      const rows = await localRows(owner);
      if (revision(rows) !== input.revision)
        throw new ORPCError("CONFLICT", {
          message: "The server configuration changed. Reload it and try again.",
        });
      const config = parseServerConfig(input.json);
      const before = await configuration(rows, true);
      const storedMaterials = await Promise.all(
        rows.map(async (row) => ({ slug: row.slug, stored: await material(row) })),
      );
      const redactions = Object.fromEntries(
        storedMaterials.map(({ slug, stored }) => [slug, independentMcpRedactions(stored)]),
      );
      const argumentRedactions = Object.fromEntries(
        storedMaterials.map(({ slug, stored }) => {
          const launch = before.mcpServers[slug];
          const legacyLaunchRedactions = independentMcpRedactions(stored).filter(
            (value) =>
              value !== stored.secret &&
              launch &&
              [launch.command, ...launch.args].some((part) => mcpTextContainsSecret(part, value)),
          );
          return [
            slug,
            [...new Set([...(stored.argumentRedactions ?? []), ...legacyLaunchRedactions])],
          ];
        }),
      );
      for (const [slug, server] of Object.entries(config.mcpServers)) {
        if (rows.some((row) => row.slug === slug && (row.managedBy || row.catalogId)))
          throw new ORPCError("BAD_REQUEST", { message: "Managed servers cannot be edited here." });
        const prior = before.mcpServers[slug];
        if (server.command === saved) {
          if (!prior)
            throw new ORPCError("BAD_REQUEST", { message: "Enter a command for the new server." });
          server.command = prior.command;
        }
        server.args = server.args.map((value, i) => {
          if (value !== saved) return value;
          if (prior?.args[i] === undefined)
            throw new ORPCError("BAD_REQUEST", { message: "Enter a value for the new argument." });
          return prior.args[i];
        });
        for (const key of Object.keys(server.env))
          if (server.env[key] === saved) {
            if (!(key in (prior?.env ?? {})))
              throw new ORPCError("BAD_REQUEST", {
                message: "Enter a value for the new environment field.",
              });
            server.env[key] = prior!.env[key]!;
          }
        if (server.secret === saved) {
          if (!prior?.secret)
            throw new ORPCError("BAD_REQUEST", {
              message: "Enter a value for the new credential.",
            });
          server.secret = prior.secret;
        }
      }
      const pending = previews(owner);
      if (pending.size >= 128) throw new ORPCError("TOO_MANY_REQUESTS");
      const id = randomUUID();
      pending.set(id, {
        owner,
        revision: input.revision,
        config,
        redactions,
        argumentRedactions,
        expires: Date.now() + 10 * 60_000,
      });
      const previewValues = Object.fromEntries(
        Object.entries(before.mcpServers).map(([slug, server]) => [
          slug,
          [
            ...(redactions[slug] ?? []),
            ...(argumentRedactions[slug] ?? []),
            ...Object.values(server.env),
            ...(server.secret ? [server.secret] : []),
          ],
        ]),
      );
      return { id, changes: configDiff(before, config, previewValues) };
    },
    async apply(owner: Owner, previewId: string, placement: "host" | "worker" = "worker") {
      if (placement === "host") await requireHostOwner(owner);
      const preview = previews(owner).get(previewId);
      if (
        !preview ||
        preview.expires <= Date.now() ||
        preview.owner.userId !== owner.userId ||
        preview.owner.spaceId !== owner.spaceId
      )
        throw new IsolationError();
      // Keep disabled host rows addressable until shutdown is acknowledged. The new revision
      // invalidates old grants and lets the host refresh its allowlist before handling mcp.stop.
      const prepared = await deps.prisma.$transaction(
        async (tx) => {
          const lock = `${owner.spaceId}:${owner.userId}`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('developer-config'), hashtext(${lock}))`;
          const rows = await localRows(owner, tx);
          if (revision(rows) !== preview.revision)
            throw new ORPCError("CONFLICT", {
              message: "The server configuration changed. Reload it and try again.",
            });
          const hosts = rows.filter(
            (row) => row.placement === "host" && !row.managedBy && !row.catalogId,
          );
          for (const row of hosts)
            await tx.mcpServer.update({
              where: { id: row.id },
              data: { enabled: false, revision: { increment: 1 } },
            });
          return {
            hosts,
            revision: revision(
              rows.map((row) =>
                hosts.includes(row) ? { ...row, revision: row.revision + 1 } : row,
              ),
            ),
          };
        },
        { isolationLevel: "Serializable" },
      );
      try {
        await stopHost(
          owner,
          prepared.hosts.map((row) => ({ ...row, revision: row.revision + 1 })),
        );
        const changed = await deps.prisma.$transaction(
          async (tx) => {
            const lock = `${owner.spaceId}:${owner.userId}`;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('developer-config'), hashtext(${lock}))`;
            const rows = await localRows(owner, tx);
            if (revision(rows) !== prepared.revision)
              throw new ORPCError("CONFLICT", {
                message: "The server configuration changed. Reload it and try again.",
              });
            const editable = rows.filter((row) => !row.managedBy && !row.catalogId);
            await removeRows(
              editable.filter((row) => !preview.config.mcpServers[row.slug]),
              tx,
            );
            for (const [slug, server] of Object.entries(preview.config.mcpServers)) {
              const existing = editable.find((row) => row.slug === slug);
              const previous = existing ? await material(existing, tx) : {};
              const flags = mcpCredentialFlagsForEntries(previous, { env: server.env });
              const envValues = Object.values(server.env);
              const launchParts = [server.command, ...server.args];
              const namedSecrets = new Set([
                ...(server.secret ? [server.secret] : []),
                ...Object.entries(server.env).flatMap(([key, value]) =>
                  mcpEntryIsSecret(flags, "env", key) ? [value] : [],
                ),
              ]);
              const redactions = independentMcpRedactions({
                redactions: preview.redactions[slug],
                env: server.env,
              });
              // Retain old argument credentials after their named entry is removed or rotated.
              // An ordinary named value cannot replace that independent protection.
              const removedCredentials = [
                ...(previous.secret ? [previous.secret] : []),
                ...Object.entries(previous.env ?? {}).flatMap(([key, value]) =>
                  mcpEntryIsSecret(previous.credentialFlags, "env", key) ? [value] : [],
                ),
              ].filter((value) => !namedSecrets.has(value));
              const argumentRedactions = [
                ...new Set(
                  [...(preview.argumentRedactions[slug] ?? []), ...removedCredentials].filter(
                    (value) =>
                      value && launchParts.some((part) => mcpTextContainsSecret(part, value)),
                  ),
                ),
              ];
              const secretId = await store(
                owner,
                {
                  command: server.command,
                  args: server.args,
                  env: server.env,
                  secret: server.secret,
                  redactions,
                  argumentRedactions,
                  credentialFlags: flags,
                },
                tx,
              );
              const data = {
                ...scope(owner),
                slug,
                name: server.name,
                description: server.description,
                enabled: server.enabled,
                placement,
                transport: "stdio",
                command: redactMcpText(server.command, [
                  ...redactions,
                  ...argumentRedactions,
                  ...envValues,
                  ...(server.secret ? [server.secret] : []),
                ]),
                args: redactMcpArguments(server.args, [
                  ...redactions,
                  ...argumentRedactions,
                  ...envValues,
                  ...(server.secret ? [server.secret] : []),
                ]),
                env: Object.fromEntries(Object.keys(server.env).map((key) => [key, true])),
                secretId,
              };
              if (existing) {
                await tx.mcpServer.update({
                  where: { id: existing.id },
                  data: { ...data, revision: { increment: 1 } },
                });
                if (existing.secretId)
                  await tx.secret.deleteMany({ where: { ...scope(owner), id: existing.secretId } });
              } else await tx.mcpServer.create({ data });
            }
            return editable;
          },
          { isolationLevel: "Serializable" },
        );
        previews(owner).delete(previewId);
        await Promise.all(changed.map((row) => McpConnector.invalidateConnection(row.id, owner)));
        return { ok: true as const };
      } catch (error) {
        // Restore only this apply's staged rows. Never roll revisions back or overwrite a later edit.
        for (const row of prepared.hosts)
          await deps.prisma.mcpServer.updateMany({
            where: { ...scope(owner), id: row.id, revision: row.revision + 1 },
            data: { enabled: row.enabled, revision: { increment: 1 } },
          });
        throw error;
      }
    },
  };
}
