import type { EncryptedSecretStore } from "@ardurbot/adapters";
import { oauthMaterialSecrets } from "@ardurbot/adapters";
import type { HostMcpRegistration } from "@ardurbot/contracts/host-bridge";
import { HostMcpRegistrationSchema } from "@ardurbot/contracts/host-bridge";
import type { PrismaClient } from "@ardurbot/db";
import type { Hono } from "hono";
import type { HostBridge } from "./host-bridge.js";

export type HostMcpDeps = { prisma: PrismaClient; secrets: EncryptedSecretStore };

/** What may run on the owner's computer. Refuses, with a reason, what goes beyond the limit. */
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
  return accepted.map((row) => {
    if (!row.secret || row.secret.userId !== row.userId || row.secret.spaceId !== row.spaceId)
      throw new Error("Local server configuration is unavailable.");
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
  });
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
