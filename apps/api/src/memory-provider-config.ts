import type { JobPublisher, SecretStore } from "@ardurbot/adapter-kit";
import type { EncryptedSecretStore } from "@ardurbot/adapters";
import {
  authenticatedMemoryAccess,
  classifyMemoryProviderSettings,
  lockMemorySpace,
  MemoryProviderDeploymentOwnerRequiredError,
  memoryProviderRequiresDeploymentOwner,
  prepareMemoryProviderConnection,
  selectDocumentStore,
  toStringRecord,
} from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import { findSpaceMemoryConfig, Prisma } from "@ardurbot/db";
import { bundleHash } from "@ardurbot/memory";
import { ORPCError } from "@orpc/server";
import { withSerializableRetry } from "./serializable-retry.js";

export interface MemoryProviderConfigDeps {
  prisma: PrismaClient;
  jobs?: Pick<JobPublisher, "enqueue">;
  dataDir?: string;
  secrets: Pick<SecretStore, "put"> & Partial<Pick<EncryptedSecretStore, "load">>;
  /** Test seam: override DNS/trust classification without probing. */
  classifySettings?: (
    provider: string,
    settings: Record<string, string>,
  ) => Promise<Record<string, string>>;
  /** Test seam: override prepare/probe. */
  prepareConnection?: (
    input: Parameters<typeof prepareMemoryProviderConnection>[0],
  ) => ReturnType<typeof prepareMemoryProviderConnection>;
}

export async function requireSpaceOwner(prisma: PrismaClient, actor: Actor): Promise<void> {
  const member = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
    select: { role: true },
  });
  const roles = member?.role.split(",").map((role) => role.trim());
  if (!roles?.includes("owner")) throw new ORPCError("FORBIDDEN");
}

async function prepareProviderForActor(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  input: {
    provider: string;
    settings: Record<string, string>;
    credentials: Record<string, string>;
  },
) {
  await requireSpaceOwner(deps.prisma, actor);
  let prepared: Awaited<ReturnType<typeof prepareMemoryProviderConnection>>;
  try {
    // Fast-path known private endpoints before probing.
    if (
      memoryProviderRequiresDeploymentOwner(input.provider, input.settings) &&
      !actor.isDeploymentOwner
    ) {
      throw new ORPCError("FORBIDDEN");
    }
    const classify = deps.classifySettings ?? classifyMemoryProviderSettings;
    const prepare = deps.prepareConnection ?? prepareMemoryProviderConnection;
    // Classify DNS/trust before any credentialed probe so LAN endpoints stay owner-gated.
    const classifiedSettings = await classify(input.provider, input.settings);
    if (
      memoryProviderRequiresDeploymentOwner(input.provider, classifiedSettings) &&
      !actor.isDeploymentOwner
    ) {
      throw new ORPCError("FORBIDDEN");
    }
    prepared = await prepare({
      ...input,
      settings: classifiedSettings,
      allowPrivateEndpoint: actor.isDeploymentOwner,
    });
    // Defense in depth if prepare reclassified further.
    if (
      memoryProviderRequiresDeploymentOwner(prepared.provider, prepared.settings) &&
      !actor.isDeploymentOwner
    ) {
      throw new ORPCError("FORBIDDEN");
    }
  } catch (error) {
    if (error instanceof ORPCError) throw error;
    if (error instanceof MemoryProviderDeploymentOwnerRequiredError) {
      throw new ORPCError("FORBIDDEN");
    }
    // Network and system errors carry a code, and their text is not written for people.
    const written = error instanceof Error && !(error instanceof TypeError) && !("code" in error);
    throw new ORPCError("BAD_REQUEST", {
      message: written
        ? error.message
        : "Could not connect the memory service. Check the connection and retry.",
    });
  }
  return prepared;
}

export async function testMemoryProviderConnection(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  input: {
    provider: string;
    settings: Record<string, string>;
    credentials: Record<string, string>;
  },
) {
  await prepareProviderForActor(deps, actor, input);
  return { ok: true as const };
}

export async function persistMemoryProviderConfig(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  input: {
    provider: string;
    settings: Record<string, string>;
    credentials: Record<string, string>;
    defaultMemoryScope: "isolated" | "shared";
    expectedGeneration?: number;
    expectedHash?: string;
  },
) {
  const prepared = await prepareProviderForActor(deps, actor, input);
  const stored = await deps.secrets.put(JSON.stringify(prepared.credentials), {
    operationId: "memory-provider-config",
    traceId: "memory-provider-config",
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: new AbortController().signal,
  });
  const config = await withSerializableRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        await lockMemorySpace(tx, actor.spaceId);
        const existing = await findSpaceMemoryConfig(tx, actor.spaceId);
        if (
          input.expectedGeneration !== undefined &&
          input.expectedGeneration !== (existing?.generation ?? 0)
        )
          throw new ORPCError("CONFLICT", {
            message: "The memory location changed. Preview it again.",
          });
        if (
          existing?.documentStore === "obsidian" &&
          toStringRecord(existing.documentSettings).ownerUserId !== actor.userId
        )
          throw new ORPCError("FORBIDDEN");
        const access = await authenticatedMemoryAccess(tx, {
          spaceId: actor.spaceId,
          userId: actor.userId,
          operationId: "memory-provider",
          traceId: "memory-provider",
          signal: new AbortController().signal,
        });
        const source = await selectDocumentStore(
          tx,
          existing,
          deps.dataDir ?? "./data",
          deps.secrets.load ? { load: deps.secrets.load.bind(deps.secrets) } : undefined,
        );
        const bundle = await source.exportBundle(access);
        if (
          (bundle.documents.length > 0 || input.expectedHash !== undefined) &&
          input.expectedHash !== bundleHash(bundle)
        )
          throw new ORPCError("CONFLICT", {
            message: "Preview the memory migration before connecting.",
          });
        const target = await selectDocumentStore(tx, null, deps.dataDir ?? "./data");
        await target.importBundle(
          bundle,
          {
            status: "pending",
            generation: (existing?.generation ?? 0) + 1,
            provider: prepared.provider,
          },
          access,
        );
        const secret = await tx.secret.create({
          data: {
            id: stored.id,
            userId: actor.userId,
            spaceId: actor.spaceId,
            kind: "memory-provider",
            ciphertext: stored.ciphertext,
          },
        });
        const updated = await tx.spaceMemoryConfig.upsert({
          where: { spaceId: actor.spaceId },
          create: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            generation: (existing?.generation ?? 0) + 1,
            provider: prepared.provider,
            settings: prepared.settings,
            secretId: secret.id,
            defaultMemoryScope: input.defaultMemoryScope,
          },
          update: {
            generation: { increment: 1 },
            documentStore: "postgres",
            documentSettings: {},
            userId: actor.userId,
            provider: prepared.provider,
            settings: prepared.settings,
            secretId: secret.id,
            defaultMemoryScope: input.defaultMemoryScope,
          },
        });
        // Retarget all current heads, including other members' private documents, without
        // changing their content, revision or ownership. Workers reopen each owner's context.
        await tx.memoryDocument.updateMany({
          where: { spaceId: actor.spaceId },
          data: {
            deliveryStatus: "pending",
            deliveryProvider: prepared.provider,
            deliveryGeneration: (existing?.generation ?? 0) + 1,
            deliveryReceipt: null,
            deliveryRetryAt: null,
          },
        });
        if (existing?.secretId && existing.secretId !== secret.id) {
          if (existing.secretId) await tx.secret.deleteMany({ where: { id: existing.secretId } });
        }
        return updated;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  if (deps.jobs) {
    const documents = await deps.prisma.memoryDocument.findMany({
      where: {
        spaceId: actor.spaceId,
        deliveryGeneration: config.generation,
        deliveryStatus: "pending",
      },
      select: { id: true, revision: true, userId: true, scope: true },
    });
    for (const document of documents)
      await deps.jobs
        .enqueue({
          name: "memory.deliver",
          payload: {
            spaceId: actor.spaceId,
            userId: document.scope === "space-shared" ? actor.userId : document.userId,
            documentId: document.id,
            revision: document.revision,
            generation: config.generation,
          },
          replaceKey: `memory.deliver:${actor.spaceId}:${document.id}:${document.revision}:${config.generation}`,
        })
        .catch(() => undefined);
  }
  return serializeSpaceMemoryConfig(config, actor);
}

export async function updateMemoryProviderDefaultScope(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  defaultMemoryScope: "isolated" | "shared",
) {
  await requireSpaceOwner(deps.prisma, actor);
  const updated = await deps.prisma.$transaction(async (tx) => {
    await lockMemorySpace(tx, actor.spaceId);
    const existing = await findSpaceMemoryConfig(tx, actor.spaceId);
    if (!existing) throw new ORPCError("NOT_FOUND");
    return tx.spaceMemoryConfig.update({
      where: { id: existing.id },
      data: { defaultMemoryScope },
    });
  });
  return serializeSpaceMemoryConfig(updated, actor);
}

export function serializeSpaceMemoryConfig(
  config: {
    provider: string;
    generation?: number;
    documentStore?: string;
    documentSettings?: unknown;
    settings: unknown;
    defaultMemoryScope: string;
    updatedAt: Date;
  },
  actor: Pick<Actor, "isDeploymentOwner">,
) {
  // Where a folder lies on the server is for the person who runs the server only.
  const hideFolder = config.documentStore === "obsidian" && !actor.isDeploymentOwner;
  return {
    generation: config.generation ?? 0,
    documentStore:
      config.documentStore === "git"
        ? ("git" as const)
        : config.documentStore === "obsidian"
          ? ("obsidian" as const)
          : ("postgres" as const),
    documentSettings: hideFolder ? {} : toStringRecord(config.documentSettings),
    provider: config.provider,
    settings: toStringRecord(config.settings),
    defaultMemoryScope: config.defaultMemoryScope as "isolated" | "shared",
    updatedAt: config.updatedAt.toISOString(),
  };
}

export async function disconnectMemoryProvider(deps: MemoryProviderConfigDeps, actor: Actor) {
  await requireSpaceOwner(deps.prisma, actor);
  await withSerializableRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        await lockMemorySpace(tx, actor.spaceId);
        const existing = await findSpaceMemoryConfig(tx, actor.spaceId);
        if (!existing) return;
        if (existing.documentStore === "git")
          throw new ORPCError("BAD_REQUEST", {
            message: "Change the memory location before disconnecting the repository.",
          });
        await tx.spaceMemoryConfig.update({
          where: { id: existing.id },
          data: { provider: "builtin", settings: {}, secretId: null, generation: { increment: 1 } },
        });
        if (existing.secretId) await tx.secret.deleteMany({ where: { id: existing.secretId } });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  return { ok: true as const };
}
