import { homedir } from "node:os";
import { nativeHostOwner } from "@ardurbot/adapters";
import type { HostHealth, HostStatus } from "@ardurbot/contracts/host-bridge";
import type { HostIntegration } from "@ardurbot/contracts/host-integrations";
import { sandboxKindForBot } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { readRegisteredFolders } from "@ardurbot/host-runtime/desktop-sandbox";
import {
  getHostEnvironment,
  inspectHostEnvironment,
} from "@ardurbot/host-runtime/host-environment";
import { inspectHostIntegrations } from "@ardurbot/host-runtime/host-integrations";
import { probeAntigravity } from "@ardurbot/host-runtime/runtimes/antigravity-runtime";
import { probeClaude } from "@ardurbot/host-runtime/runtimes/claude-code-runtime";
import { probeCodex } from "@ardurbot/host-runtime/runtimes/codex-app-server-runtime";

let health: Promise<HostHealth> | undefined;
let checkedAt = 0;

/** Whether these services run on this person's own computer and use it as the bots' computer. */
export async function ownsSourceHost(
  prisma: PrismaClient,
  userId: string,
  sandboxKind: string,
): Promise<boolean> {
  if (process.env.ARDURBOT_HOST_BRIDGE === "api") return false;
  const deployment = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
  return (
    sandboxKindForBot(sandboxKind, deployment?.computerHost) === "desktop" &&
    (await nativeHostOwner(prisma, userId))
  );
}

/**
 * Whether this process may start the owner's local tool programs. Only the installed desktop app
 * says so itself; a server never does, also when its bots work on the computer it runs on. A
 * paired computer runs its own programs.
 */
export async function runsToolPrograms(
  prisma: PrismaClient,
  userId: string,
  sandboxKind: string,
): Promise<boolean> {
  if (process.env.ARDURBOT_LOCAL_WORKER !== "true") return false;
  if (await prisma.hostRegistration.findUnique({ where: { id: "default" } })) return false;
  return ownsSourceHost(prisma, userId, sandboxKind);
}

/**
 * Source deployments already run host adapters locally; never inspect a packaged API container.
 * The roots are the folders the command sandbox allows beyond a computer's own workspace. Local
 * mode's list is read fresh so an added folder applies at once; there are none until someone
 * adds one. A source checkout without that list keeps the home folder.
 */
export async function sourceHostStatus(
  prisma: PrismaClient,
  userId: string,
  sandboxKind: string,
): Promise<HostStatus | null> {
  if (!(await ownsSourceHost(prisma, userId, sandboxKind))) return null;
  if (!health || Date.now() - checkedAt >= 30_000) {
    checkedAt = Date.now();
    health = Promise.all([
      inspectHostEnvironment(getHostEnvironment(), false),
      probeClaude(),
      probeCodex(),
      probeAntigravity(),
    ])
      .then(([environment, claude, codex, antigravity]) => ({
        platform: process.platform as HostHealth["platform"],
        roots: [],
        load: 0,
        environment,
        claude,
        codex,
        antigravity,
      }))
      .catch((error) => {
        health = undefined;
        throw error;
      });
  }
  const file = process.env.ARDURBOT_HOST_ROOTS_FILE;
  const [current, roots] = await Promise.all([
    health,
    file ? readRegisteredFolders(file) : [homedir()],
  ]);
  // There is no paired registration to disconnect in source mode.
  return { configured: false, connected: true, roots, health: { ...current, roots } };
}

/**
 * The sign-ins of the command-line tools on this computer. They are asked for on their own,
 * because one slow tool takes up to eight seconds and most pages need only the status above.
 */
export async function sourceHostIntegrations(
  prisma: PrismaClient,
  userId: string,
  sandboxKind: string,
): Promise<HostIntegration[] | null> {
  return (await ownsSourceHost(prisma, userId, sandboxKind)) ? inspectHostIntegrations() : null;
}
