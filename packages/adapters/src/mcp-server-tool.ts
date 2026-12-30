/** Shared logic for the agent-facing add_mcp_server tool. Pure and unit-tested;
 * the executor wires the parsed result into Prisma + the secret store. */

import {
  McpRemoteEndpointSchema,
  type McpTransport,
  McpTransportSchema,
  defaultMcpEntrySecret,
  mcpCredentialConflict,
  mcpCredentialFlagsForEntries,
} from "@ardurbot/contracts";
import { deriveMcpSlug } from "@ardurbot/core";
import { redactMcpArguments } from "@ardurbot/host-runtime/mcp-diagnostics";
import { toStringRecord } from "./memory-provider-factory.js";

export { deriveMcpSlug } from "@ardurbot/core";

const MAX_ENV_ENTRIES = 32;
const MAX_ARGS = 64;

export type ParsedMcpServerArgs = {
  slug: string;
  name: string;
  description: string;
  transport: McpTransport;
  endpoint?: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  headers: Record<string, string>;
  secret?: string;
  assignToSelf: boolean;
};

/** Returns undefined for anything that would fail server-side validation,
 * so the model gets a single actionable error instead of a partial create. */
export function parseMcpServerToolArgs(
  args: Record<string, unknown>,
): ParsedMcpServerArgs | undefined {
  const name = typeof args.name === "string" ? args.name.trim().slice(0, 120) : "";
  if (!name) return undefined;
  const parsedTransport = McpTransportSchema.safeParse(args.transport);
  if (!parsedTransport.success) return undefined;
  const transport = parsedTransport.data;

  let endpoint: string | undefined;
  if (transport !== "stdio") {
    endpoint = typeof args.endpoint === "string" ? args.endpoint.trim() : "";
    if (!McpRemoteEndpointSchema.safeParse(endpoint).success) return undefined;
  }

  const command =
    transport === "stdio"
      ? typeof args.command === "string"
        ? args.command.trim()
        : ""
      : undefined;
  if (transport === "stdio" && !command) return undefined;

  let toolArgs: string[] = [];
  if (Array.isArray(args.args)) {
    toolArgs = args.args
      .filter((item): item is string => typeof item === "string")
      .slice(0, MAX_ARGS);
  } else if (typeof args.args === "string") {
    toolArgs = args.args.split(/\s+/).filter(Boolean).slice(0, MAX_ARGS);
  }

  const env = toStringRecord(args.env);
  const headers = toStringRecord(args.headers);
  if (Object.keys(env).length > MAX_ENV_ENTRIES || Object.keys(headers).length > MAX_ENV_ENTRIES) {
    return undefined;
  }

  return {
    slug: deriveMcpSlug(name),
    name,
    description: typeof args.description === "string" ? args.description.slice(0, 2000) : "",
    transport,
    endpoint,
    command,
    args: toolArgs,
    env,
    headers,
    secret:
      typeof args.secret === "string" && args.secret ? args.secret.slice(0, 16384) : undefined,
    assignToSelf: args.assign_to_self !== false,
  };
}

/** The arguments as they are stored in the open and shown on the card. */
export function shownMcpArguments(
  parsed: Pick<ParsedMcpServerArgs, "args" | "env" | "secret">,
): string[] {
  return redactMcpArguments(parsed.args, [
    // DEBUG=0 is no secret, and hiding every "0" would blur unrelated arguments.
    ...Object.entries(parsed.env).flatMap(([name, value]) =>
      defaultMcpEntrySecret(name) ? [value] : [],
    ),
    ...(parsed.secret ? [parsed.secret] : []),
  ]);
}

/**
 * Why a bot cannot add this server, or undefined. A program starts only when the operator allowed
 * it, so without that the approval card would offer something that never runs.
 */
export function mcpProgramRefusal(
  parsed: Pick<ParsedMcpServerArgs, "transport" | "command">,
  allowedCommands: readonly string[] = [],
): string | undefined {
  if (parsed.transport !== "stdio" || allowedCommands.includes(parsed.command ?? "")) return;
  return "A bot cannot add this program as an MCP server here. In the desktop app, the user can add it themselves in Settings > MCP. On a server, its operator has to allow the program first.";
}

/** What the person approves, in full. Values of variables stay out: they can be secret. */
export function mcpCommandLine(command: string, args: readonly string[], envKeys: string[]) {
  // Quoted, so that one argument with spaces does not read like several.
  const shown = [command, ...args].map((part) =>
    /^[^\s"']+$/.test(part) ? part : JSON.stringify(part),
  );
  // A program gets only variables with a proper name. Any other text here would mislead.
  const names = envKeys.filter((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
  return [...names.map((key) => `${key}=…`), ...shown].join(" ");
}

/** Serialized credential blob for the encrypted secret store; null when the
 * server has no static credential material. */
export function buildMcpCredentialBlob(parsed: {
  args?: string[];
  secret?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}): string | null {
  const conflict = mcpCredentialConflict(parsed);
  if (conflict) throw new Error(conflict);
  const env = parsed.env ?? {};
  const headers = parsed.headers ?? {};
  if (
    !parsed.args &&
    !parsed.secret &&
    Object.keys(env).length === 0 &&
    Object.keys(headers).length === 0
  ) {
    return null;
  }
  return JSON.stringify({
    ...(parsed.args ? { args: parsed.args } : {}),
    secret: parsed.secret,
    env,
    headers,
    ...(Object.keys(env).length || Object.keys(headers).length
      ? { credentialFlags: mcpCredentialFlagsForEntries({}, { env, headers }) }
      : {}),
  });
}

/** Heuristic for whether the approval card should lead with OAuth: remote
 * servers without a static credential usually need browser authorization. */
export function needsOAuthProbe(parsed: {
  transport: string;
  secret?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}): boolean {
  if (parsed.transport === "stdio") return false;
  const env = parsed.env ?? {};
  const headers = parsed.headers ?? {};
  return !parsed.secret && Object.keys(env).length === 0 && Object.keys(headers).length === 0;
}
