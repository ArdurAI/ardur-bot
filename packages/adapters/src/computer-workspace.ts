import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  ComputerRef,
  PortableFile,
  SandboxProvider,
} from "@ardurbot/adapter-kit";
import type { ComputerMode, RuntimeComputerLocation } from "@ardurbot/contracts";
import { ComputerWorkspaceSaveError, computerRunsOnHost } from "@ardurbot/contracts";
import { parseScreenLeaseId } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { shouldSkipPortableWorkspaceFile } from "@ardurbot/host-runtime/fleet/portable-files";
import {
  normalizeWorkspacePath,
  teamBotWorkspaceDirectory,
  toComputerRef,
} from "./computer-support.js";
import { LocalAgentHomeStore } from "./home.js";
import { HUMAN_TERMINAL_CONTROL } from "./terminal-ownership.js";

export { shouldSkipPortableWorkspaceFile };
export const PORTABLE_TRANSFER_BATCH_BYTES = 8 * 1024 * 1024;
/** The largest single file a direct container or SSH transfer accepts. */
export const PORTABLE_FILE_BYTES = 16 * 1024 * 1024;

export async function restoreComputerWorkspace(
  home: AgentHomeStore,
  sandbox: SandboxProvider,
  homeKey: string,
  computer: ComputerRef,
  context: AdapterContext,
  portableHost = false,
): Promise<void> {
  if (!portableHost && computerRunsOnHost(computer) && computer.providerRef.startsWith("host:"))
    return;
  if (computer.kind === "docker" && home instanceof LocalAgentHomeStore) return;
  await sandbox.importWorkspace(computer, portableHome(home, homeKey, context), context);
}

/** An older saved copy can still hold browser files that are no longer saved. */
async function* portableHome(
  home: AgentHomeStore,
  homeKey: string,
  context: AdapterContext,
  only?: ReadonlySet<string>,
) {
  for await (const file of home.exportHome(homeKey, context, only))
    if (!shouldSkipPortableWorkspaceFile(file.path)) yield file;
}

/** Refuses a saved workspace the destination cannot take, while the old computer still exists. */
export async function assertWorkspaceFits(
  home: AgentHomeStore,
  destination: SandboxProvider,
  homeKey: string,
  context: AdapterContext,
): Promise<void> {
  const limit = destination.importFileBytes;
  if (limit === undefined) return;
  for await (const file of portableHome(home, homeKey, context))
    if (file.content.byteLength > limit)
      throw new ComputerWorkspaceSaveError("too-large", "too-large");
}

/** Preserve OS paths until the local or paired host checks its registered roots. */
export function isHostAbsolutePath(computer: ComputerRef, value: string) {
  return (
    computerRunsOnHost(computer) && (path.posix.isAbsolute(value) || path.win32.isAbsolute(value))
  );
}

export async function ensureComputerWorkspaceLayout(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  scope: ComputerMode,
  botId: string | undefined,
  context: AdapterContext,
): Promise<void> {
  if (scope !== "team" || !botId) return;
  if (computerRunsOnHost(computer) && computer.providerRef.startsWith("host:") && !context.runId)
    return;
  let exitCode: number | undefined;
  let stderr = "";
  for await (const event of sandbox.execute(
    computer,
    { argv: ["mkdir", "-p", "shared", teamBotWorkspaceDirectory(botId)] },
    context,
  )) {
    if (event.type === "stderr") stderr += event.data;
    if (event.type === "exit") exitCode = event.code;
  }
  // A person has a terminal open there. The bot can still answer, and its folder comes with the
  // next turn, if it is missing at all.
  if (exitCode !== 0 && stderr.includes(HUMAN_TERMINAL_CONTROL)) return;
  if (exitCode !== 0) {
    throw new Error(`Could not prepare Team Computer folders${stderr ? `: ${stderr.trim()}` : ""}`);
  }
}

/** The computer works in the saved home itself, so saving needs no answer from the computer. */
export function worksInSavedHome(
  home: AgentHomeStore,
  computer: Pick<ComputerRef, "kind" | "providerRef">,
): home is LocalAgentHomeStore {
  return (
    home instanceof LocalAgentHomeStore &&
    (computer.kind === "docker" ||
      (computerRunsOnHost(computer) && computer.providerRef.startsWith("host:")))
  );
}

/**
 * Notes a saved file that a person changed while the computer slept. A computer that keeps its own
 * disk takes the file over when it wakes; without the note its older file would win at the next
 * save. False when the computer started to wake in the meantime.
 */
export async function noteSavedHomeEdit(
  deps: { home: AgentHomeStore; prisma: PrismaClient },
  computer: Parameters<typeof toComputerRef>[0] & { id: string; state: string },
  filePath: string,
): Promise<boolean> {
  if (computer.providerRef && worksInSavedHome(deps.home, toComputerRef(computer))) return true;
  const noted = await deps.prisma.computer.updateMany({
    where: { id: computer.id, state: computer.state, providerRef: computer.providerRef },
    data: { homeEditedPaths: { push: normalizeWorkspacePath(filePath) } },
  });
  return noted.count === 1;
}

/** Copies only the noted files. The others can be newer on the computer's own disk. */
export async function restoreEditedFiles(
  home: AgentHomeStore,
  sandbox: SandboxProvider,
  computerRecord: { homeKey: string; homeEditedPaths?: string[] },
  computer: ComputerRef,
  context: AdapterContext,
): Promise<void> {
  if (!computerRecord.homeEditedPaths?.length) return;
  const edited = new Set(computerRecord.homeEditedPaths);
  const files = portableHome(home, computerRecord.homeKey, context, edited);
  await sandbox.importWorkspace(computer, files, context);
}

/**
 * The files of a sleeping computer are saved, and a person can have changed them since. A
 * computer that is the person's own machine keeps its files there and stays readable.
 */
export function savedHomeIsNewer(
  computer: RuntimeComputerLocation & { state: string; homeEditedPaths: string[] },
): boolean {
  if (computer.homeEditedPaths.length > 0) return true;
  return !computerRunsOnHost(computer) && ["stopped", "suspended"].includes(computer.state);
}

export async function checkpointComputerWorkspace(
  home: AgentHomeStore,
  sandbox: SandboxProvider,
  homeKey: string,
  computer: ComputerRef,
  context: AdapterContext,
  portableHost = false,
): Promise<string> {
  if (!portableHost && worksInSavedHome(home, computer)) return home.revise(homeKey);
  const staging = await mkdtemp(path.join(tmpdir(), "ardurbot-workspace-"));
  try {
    for await (const file of sandbox.exportWorkspace(computer, context)) {
      context.signal.throwIfAborted();
      await writePortableFile(staging, file);
    }
    context.signal.throwIfAborted();
    return await home.commit(homeKey, staging, context);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Remote exports quiesce browsers, so a run must not checkpoint while peers are driving them. */
export async function checkpointRunComputerWorkspace(
  deps: { home: AgentHomeStore; sandbox: SandboxProvider; prisma: PrismaClient },
  computerRecord: { id: string; homeKey: string; scope: string },
  computer: ComputerRef,
  context: AdapterContext,
): Promise<string | undefined> {
  if (computerRecord.scope !== "team" || computer.kind === "docker") {
    return checkpointAndRecordComputerWorkspace(deps, computerRecord, computer, context);
  }
  const now = new Date();
  const ownLease = context.screenLeaseId ? parseScreenLeaseId(context.screenLeaseId) : undefined;
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: computerRecord.id,
      state: "running",
      providerRef: computer.providerRef,
      executionLeases: {
        none: {
          expiresAt: { gt: now },
          ...(ownLease ? { NOT: { runId: ownLease.ownerId, fence: ownLease.fence } } : {}),
        },
      },
      OR: [
        { controlHolder: { not: "user" } },
        { controlLeaseId: null },
        { controlLeaseExpiresAt: null },
        { controlLeaseExpiresAt: { lte: now } },
        ...(context.botId ? [{ controlBotId: context.botId }] : []),
      ],
    },
    data: { state: "suspending", updatedAt: now },
  });
  // The last finishing run or the already scheduled idle job will checkpoint the shared home.
  if (claimed.count !== 1) return undefined;
  try {
    return await checkpointAndRecordComputerWorkspace(deps, computerRecord, computer, context);
  } finally {
    await deps.prisma.computer.updateMany({
      where: { id: computerRecord.id, state: "suspending", providerRef: computer.providerRef },
      data: { state: "running" },
    });
  }
}

export async function checkpointAndRecordComputerWorkspace(
  deps: { home: AgentHomeStore; sandbox: SandboxProvider; prisma: PrismaClient },
  computerRecord: { id: string; homeKey: string },
  computer: ComputerRef,
  context: AdapterContext,
): Promise<string> {
  const revision = await checkpointComputerWorkspace(
    deps.home,
    deps.sandbox,
    computerRecord.homeKey,
    computer,
    context,
  );
  await deps.prisma.computer.updateMany({
    where: { id: computerRecord.id },
    data: { homeRevision: revision },
  });
  return revision;
}

async function writePortableFile(root: string, file: PortableFile) {
  const relative = normalizeWorkspacePath(file.path);
  if (!relative) throw new Error("Workspace snapshots cannot contain an empty file path");
  const target = path.resolve(root, relative);
  const resolvedRoot = path.resolve(root);
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error("Workspace snapshot path escapes its staging directory");
  }
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, file.content, { mode: file.executable ? 0o700 : 0o600 });
}
