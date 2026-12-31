import { access as checkAccess, constants, lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { EncryptedSecretStore } from "@ardurbot/adapters";
import {
  authenticatedMemoryAccess,
  lockMemorySpace,
  selectDocumentStore,
  toStringRecord,
} from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import {
  assertMemorySafe,
  bundleHash,
  previewImport,
  requireImportReady,
  samePortableRevision,
} from "@ardurbot/memory";
import { ORPCError } from "@orpc/server";
import { requireSpaceOwner, serializeSpaceMemoryConfig } from "./memory-provider-config.js";

export interface MemoryLocationInput {
  location: "postgres" | "obsidian";
  folder?: string;
  expectedGeneration: number;
  expectedHash?: string;
}
/** What the chosen folder holds, or a sentence about why it cannot be used. */
async function dedicatedFolderEntries(folder: string): Promise<string[]> {
  try {
    // The store refuses a link anywhere in the path, so say so here.
    for (let at = path.resolve(folder); at !== path.dirname(at); at = path.dirname(at))
      if ((await lstat(at)).isSymbolicLink())
        throw new ORPCError("BAD_REQUEST", { message: "Choose a folder without symbolic links." });
    if (!(await lstat(folder)).isDirectory())
      throw new ORPCError("BAD_REQUEST", { message: "This path is a file. Choose a folder." });
    const entries = await readdir(folder);
    await checkAccess(folder, constants.W_OK);
    return entries;
  } catch (error) {
    if (error instanceof ORPCError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new ORPCError("BAD_REQUEST", {
      message:
        code === "ENOENT" || code === "ENOTDIR"
          ? "This folder does not exist. Create it first, or check the path."
          : "The server cannot read and write this folder. Check its permissions.",
    });
  }
}
export async function changeMemoryLocation(
  deps: { prisma: PrismaClient; dataDir: string; secrets?: EncryptedSecretStore },
  actor: Actor,
  input: MemoryLocationInput,
) {
  await requireSpaceOwner(deps.prisma, actor);
  if (input.location === "obsidian" && !actor.isDeploymentOwner)
    throw new ORPCError("FORBIDDEN", {
      message: "Only the owner of this server can keep memory in one of its folders.",
    });
  assertMemorySafe(input.folder ?? "");
  return deps.prisma.$transaction(
    async (tx) => {
      await lockMemorySpace(tx, actor.spaceId);
      const existing = await tx.spaceMemoryConfig.findUnique({ where: { spaceId: actor.spaceId } });
      if ((existing?.generation ?? 0) !== input.expectedGeneration)
        throw new ORPCError("CONFLICT", {
          message: "The memory location changed. Preview it again.",
        });
      const previousSettings = toStringRecord(existing?.documentSettings);
      if (existing?.documentStore === "obsidian" && previousSettings.ownerUserId !== actor.userId)
        throw new ORPCError("FORBIDDEN");
      const folder = input.folder?.trim();
      if (input.location === "obsidian") {
        if (!folder || !path.isAbsolute(folder) || path.parse(folder).root === folder)
          throw new ORPCError("BAD_REQUEST", {
            message: "Enter the full path of an empty folder.",
          });
        // The rule that keeps bots' commands out of the folder cannot be written for such a name.
        if (/\p{Cc}/u.test(folder))
          throw new ORPCError("BAD_REQUEST", {
            message:
              "This folder name contains a character that cannot be used here. Choose another folder.",
          });
        const entries = await dedicatedFolderEntries(folder);
        if (entries.length && !entries.includes(".ardur-memory.json"))
          throw new ORPCError("BAD_REQUEST", {
            message: "This folder is not empty. Choose an empty folder used only for memory.",
          });
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`memory-folder:${folder}`}, 0))`;
        const registered = await tx.spaceMemoryConfig.findFirst({
          where: {
            spaceId: { not: actor.spaceId },
            documentStore: "obsidian",
            documentSettings: { path: ["folder"], equals: folder },
          },
        });
        if (registered)
          throw new ORPCError("CONFLICT", {
            message: "This folder belongs to another space. Choose an empty folder.",
          });
      }
      const context = {
        spaceId: actor.spaceId,
        userId: actor.userId,
        operationId: "memory-location",
        traceId: "memory-location",
        signal: new AbortController().signal,
      };
      const access = await authenticatedMemoryAccess(tx, context);
      const source = await selectDocumentStore(tx, existing, deps.dataDir, deps.secrets);
      const documentSettings =
        input.location === "obsidian"
          ? { folder: folder!, ownerUserId: actor.userId, spaceId: actor.spaceId }
          : {};
      const target = await selectDocumentStore(
        tx,
        { documentStore: input.location, documentSettings },
        deps.dataDir,
      );
      const bundle = await source.exportBundle(access);
      const preview = previewImport(bundle, await target.exportBundle(access), access).preview;
      const hash = bundleHash(bundle);
      if (input.expectedHash === undefined)
        return { ...preview, hash, generation: existing?.generation ?? 0, config: null };
      requireImportReady({ ...preview, hash }, input.expectedHash);
      await target.importBundle(
        bundle,
        { status: "delivered", generation: (existing?.generation ?? 0) + 1, provider: null },
        access,
      );
      // Re-export verifies documents, history, timestamps and hashes before the atomic pointer switch.
      const copied = await target.exportBundle(access);
      const copiedIds = new Set(bundle.documents.map((doc) => doc.id));
      const verified = {
        version: 1 as const,
        documents: copied.documents
          .filter((doc) => copiedIds.has(doc.id))
          .sort((a, b) => a.id.localeCompare(b.id)),
      };
      const expected = {
        ...bundle,
        documents: [...bundle.documents].sort((a, b) => a.id.localeCompare(b.id)),
      };
      if (
        verified.documents.length !== expected.documents.length ||
        !expected.documents.every(
          (doc, index) =>
            doc.id === verified.documents[index]?.id &&
            doc.revisions.length === verified.documents[index]?.revisions.length &&
            doc.revisions.every((r, revision) =>
              samePortableRevision(r, verified.documents[index]!.revisions[revision]!),
            ),
        )
      )
        throw new ORPCError("CONFLICT", {
          message: "Memory verification failed. The previous location is still active.",
        });
      const next = await tx.spaceMemoryConfig.upsert({
        where: { spaceId: actor.spaceId },
        create: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          provider: "builtin",
          settings: {},
          documentStore: input.location,
          documentSettings,
          generation: 1,
        },
        update: {
          provider: "builtin",
          settings: {},
          secretId: null,
          documentStore: input.location,
          documentSettings,
          generation: { increment: 1 },
        },
      });
      return {
        ...preview,
        hash,
        generation: next.generation,
        config: serializeSpaceMemoryConfig(next, actor),
      };
    },
    { timeout: 60_000 },
  );
}
