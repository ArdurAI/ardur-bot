import type { EncryptedSecretStore } from "@ardurbot/adapters";
import { oauthMaterialSecrets } from "@ardurbot/adapters";
import type { HostMcpRegistration } from "@ardurbot/contracts/host-bridge";
import { HostMcpRegistrationSchema } from "@ardurbot/contracts/host-bridge";
import type { Prisma, PrismaClient } from "@ardurbot/db";
import type { Hono } from "hono";
import type { HostBridge } from "./host-bridge.js";

export type HostMcpDeps = { prisma: PrismaClient; secrets: EncryptedSecretStore };

type StoredServer = Prisma.McpServerGetPayload<{ include: { secret: true } }>;

export const UNREADABLE_SERVER =
  "The saved settings of this server cannot be used. Remove it, then add it again.";

/** What starts one server, or null when its saved settings cannot be read or used. */
export function hostMcpRegistration(
  deps: Pick<HostMcpDeps, "secrets">,
  row: StoredServer,
): HostMcpRegistration | null {
  if (!row.secret || row.secret.userId !== row.userId || row.secret.spaceId !== row.spaceId)
    return null;
  try {
    const material = JSON.parse(deps.secrets.load(row.secret.ciphertext, row.secret.id));
    return HostMcpRegistrationSchema.parse({
      serverId: row.id,
      userId: row.userId,
      spaceId: row.spaceId,
      revision: row.revision,
      command: material.command ?? row.command,
      args: material.args ?? row.args,
      env: material.env ?? {},
      credentialFlags: material.credentialFlags,
      cwd: material.cwd ?? ".",
      redactions: oauthMaterialSecrets(material),
    });
  } catch {
    return null;
  }
}

/**
 * What may run on the owner's computer. Refuses, with a reason, what goes beyond the limit. A
 * server that cannot be used is left out, so that it does not stop the others.
 */
export async function hostMcpRegistrations(
  deps: HostMcpDeps,
  userId: string,
): Promise<HostMcpRegistration[]> {
  const rows = await deps.prisma.mcpServer.findMany({
    where: { userId, placement: "host", transport: "stdio", enabled: true },
    include: { secret: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 201,
  });
  const accepted = rows.slice(0, 200);
  if (rows.length > 200)
    await deps.prisma.mcpServer.updateMany({
      where: {
        userId,
        placement: "host",
        transport: "stdio",
        enabled: true,
        id: { notIn: accepted.map((row) => row.id) },
      },
      data: {
        enabled: false,
        revision: { increment: 1 },
        connectionState: "discovery-failed",
        diagnostics: {
          status: "error",
          lastError:
            "This computer supports up to 200 local servers. Disable another server, then enable this one.",
          lines: [],
          updatedAt: new Date().toISOString(),
        },
      },
    });
  return accepted.flatMap((row) => hostMcpRegistration(deps, row) ?? []);
}

/** Launch definitions travel only to the paired host, never through the worker operation wire. */
export function mountHostMcpRoutes(app: Hono, deps: HostMcpDeps & { hostBridge: HostBridge }) {
  app.get("/api/host-bridge/mcp", async (c) => {
    if (c.req.header("origin")) return c.json({ error: "Forbidden" }, 403);
    const registration = await deps.hostBridge.registrationFor(c.req.header("authorization"));
    if (!registration) return c.json({ error: "Unauthorized" }, 401);
    const servers = await hostMcpRegistrations(deps, registration.userId);
    c.header("cache-control", "no-store");
    return c.json(servers);
  });
}
