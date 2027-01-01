import type { McpCredentialFlags, McpServer } from "@ardurbot/contracts";
import { SpaceToolPoliciesSchema } from "@ardurbot/contracts";
import { ImportedProvenanceSchema } from "@ardurbot/contracts/local-import";
import { redactMcpArguments } from "@ardurbot/host-runtime/mcp-diagnostics";

/** A sign-in that never worked out leaves only the registration of this app, and no access. */
const NEVER_SIGNED_IN = ["not-connected", "cancelled", "discovery-failed"];

export function mcpServerDto(
  row: {
    imported?: unknown;
    catalogId?: string | null;
    spaceToolPolicies?: unknown;
    spaceAllowedTools?: unknown;
    needsReview?: boolean;
    managedBy?: string | null;
    managedId?: string | null;
    placement?: string;
    connectionState?: string;
    pendingOauthSessionId?: string | null;
    lastError?: string | null;
    id: string;
    spaceId: string;
    slug: string;
    name: string;
    description: string;
    transport: string;
    endpoint: string | null;
    command: string | null;
    args: unknown;
    env: unknown;
    headers: unknown;
    secretId: string | null;
    enabled: boolean;
    revision: number;
    createdAt: Date;
    updatedAt: Date;
  },
  oauthStatus: McpServer["oauthStatus"] = "none",
  credentialConflict = false,
  credentialFlags?: McpCredentialFlags,
): McpServer {
  const args = Array.isArray(row.args)
    ? row.args.filter((item): item is string => typeof item === "string")
    : [];
  const envKeys =
    row.env && typeof row.env === "object" && !Array.isArray(row.env) ? Object.keys(row.env) : [];
  const headerKeys =
    row.headers && typeof row.headers === "object" && !Array.isArray(row.headers)
      ? Object.entries(row.headers)
          .filter(([, value]) => !row.imported || !value || typeof value !== "object")
          .map(([key]) => key)
      : [];
  const connectionState = row.connectionState ?? "not-connected";
  const leftover = oauthStatus === "reconnect" && NEVER_SIGNED_IN.includes(connectionState);
  const ownCredential = credentialConflict || envKeys.length > 0 || headerKeys.length > 0;
  return {
    needsReview: row.needsReview ?? false,
    spaceAllowedTools: Array.isArray(row.spaceAllowedTools)
      ? row.spaceAllowedTools.filter((item): item is string => typeof item === "string")
      : [],
    spaceToolPolicies: SpaceToolPoliciesSchema.safeParse(row.spaceToolPolicies).data ?? {},
    catalogId: row.catalogId ?? null,
    id: row.id,
    spaceId: row.spaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    transport: row.transport as McpServer["transport"],
    endpoint: row.endpoint,
    command: row.command,
    args: redactMcpArguments(args),
    managedBy: row.managedBy === "extension" || row.managedBy === "plugin" ? row.managedBy : null,
    managedId: row.managedId ?? null,
    placement: row.placement === "host" ? "host" : "worker",
    connectionState,
    pendingOauthSessionId: row.pendingOauthSessionId ?? null,
    lastError: row.lastError ?? null,
    envKeys,
    headerKeys,
    ...(credentialFlags ? { credentialFlags } : {}),
    hasSecret: row.secretId !== null && (!leftover || ownCredential),
    ...(credentialConflict ? { credentialConflict } : {}),
    ...(row.imported ? { imported: ImportedProvenanceSchema.parse(row.imported) } : {}),
    oauthStatus: leftover ? "none" : oauthStatus,
    enabled: row.enabled,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
