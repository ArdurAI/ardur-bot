import type { McpCredentialFlags, McpServerConfigInput } from "@ardurbot/contracts";
import { mcpCredentialFlagsForEntries } from "@ardurbot/contracts";
import {
  looksLikeCredentialVariable,
  redactMcpArguments,
} from "@ardurbot/host-runtime/mcp-diagnostics";

/** Shape of the encrypted MCP credential blob. `oauth` holds SDK OAuth state
 * (tokens, client registration, PKCE verifier) managed by McpOAuthBroker. */
export type McpSecretMaterial = {
  redactions?: string[];
  argumentRedactions?: string[];
  args?: string[];
  command?: string;
  cwd?: string;
  secret?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  credentialFlags?: McpCredentialFlags;
  /** Variables that are plain because nothing marked them private, not because the owner chose it. */
  declaredPlain?: string[];
  oauth?: Record<string, unknown>;
};

/** Named entries are classified by their flags, so a separate redaction must not
 * override an owner's choice for an environment or header value. */
export function independentMcpRedactions(material: {
  redactions?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
}): string[] {
  const namedValues = new Set([
    ...Object.values(material.env ?? {}),
    ...Object.values(material.headers ?? {}),
  ]);
  return (material.redactions ?? []).filter((value) => !namedValues.has(value));
}

/** An extension names its private settings, so its other variables are plain: a number of minutes
 * must not black out that digit in every answer. A variable that looks like a credential stays
 * private, and one that receives such a value later becomes private again. The owner's own
 * choice for a known variable stays. */
export function managedMcpCredentials(
  previous: McpSecretMaterial,
  next: {
    managedBy: "extension" | "plugin";
    env: Record<string, string>;
    secretValues: string[];
  },
): Pick<McpSecretMaterial, "credentialFlags" | "declaredPlain"> {
  const credentialFlags = mcpCredentialFlagsForEntries(previous, { env: next.env });
  const declaredPlain: string[] = [];
  for (const [name, value] of Object.entries(next.env)) {
    const known = Object.hasOwn(previous.env ?? {}, name);
    const declared = previous.declaredPlain?.includes(name) ?? false;
    const holdsSecret = next.secretValues.some((secret) => secret && value.includes(secret));
    if (known && !declared) continue;
    if (holdsSecret) credentialFlags.env[name] = true;
    else if (declared || next.managedBy === "extension")
      credentialFlags.env[name] = looksLikeCredentialVariable(name, value);
    if (credentialFlags.env[name] === false) declaredPlain.push(name);
  }
  return { credentialFlags, ...(declaredPlain.length ? { declaredPlain } : {}) };
}

const EVERYDAY_VALUE =
  /^(?:.{0,3}|true|false|none|null|auto|default|enabled|disabled|info|warn|warning|error|debug|trace|production|development|test|local|localhost)$/iu;

/** Short codes that a value of three characters can hold, beyond the usual names of credentials. */
const SHORT_CODE = /(?:^|_)(?:pin|puk|cvv|cvc|totp|auth|login)(?:_?\d+)?(?:_|$)|pin$/i;

/** A plugin does not say which of its settings are private, so they all are. Only a value such as
 * "7" or "true" is plain, because hiding it would tear apart every answer that contains it. One
 * that looks like a credential by its name stays private. */
export function pluginCredentialFlags(next: {
  env: Record<string, string>;
  headers: Record<string, string>;
}): McpCredentialFlags {
  const flags = mcpCredentialFlagsForEntries({}, next);
  for (const kind of ["env", "headers"] as const)
    for (const [name, value] of Object.entries(next[kind])) {
      const words = name.replaceAll("-", "_").replace(/([a-z\d])([A-Z])/g, "$1_$2");
      const code = SHORT_CODE.test(words) || (/code$/i.test(words) && /^\d+$/.test(value.trim()));
      if (EVERYDAY_VALUE.test(value.trim()) && !code && !looksLikeCredentialVariable(words, value))
        flags[kind][name] = false;
    }
  return flags;
}

/** The owner's choice replaces the automatic one, also when they later change it back. */
export function withOwnerCredentialFlags(
  material: McpSecretMaterial,
  credentialFlags: McpCredentialFlags,
): McpSecretMaterial {
  const { declaredPlain = [], ...rest } = material;
  const kept = declaredPlain.filter((name) => credentialFlags.env[name] === false);
  return { ...rest, credentialFlags, ...(kept.length ? { declaredPlain: kept } : {}) };
}

export type McpMaterialUpdate =
  | { action: "keep" }
  | { action: "store"; material: McpSecretMaterial };

export function visibleMcpCredentialFlags(material: McpSecretMaterial): McpCredentialFlags {
  return mcpCredentialFlagsForEntries(material, material);
}

/** Compute the next encrypted credential blob for an MCP server update.
 *
 * - "keep": the update carries no credential data; leave the stored blob as is.
 * - "store": rewrite the blob. An empty material means credentials were
 *   cleared entirely — the caller should delete the secret row and null the
 *   server's secretId instead of storing an empty object.
 *
 * env/headers use full-replace semantics (the update payload is the complete
 * set), matching the create handler. OAuth state is preserved unless the
 * endpoint changed, since tokens issued for one endpoint must never be sent to
 * another server. */
export function buildMcpUpdateMaterial(
  existing: McpSecretMaterial,
  config: McpServerConfigInput,
  options: { clearOAuth?: boolean } = {},
): McpMaterialUpdate {
  const material = options.clearOAuth ? { ...existing } : existing;
  const clearedOAuth = options.clearOAuth === true && material.oauth !== undefined;
  if (options.clearOAuth) delete material.oauth;
  const args =
    config.transport === "stdio" && config.args
      ? config.args.map((arg, i) =>
          arg === redactMcpArguments(material.args ?? [], Object.values(material.env ?? {}))[i]
            ? (material.args?.[i] ?? arg)
            : arg,
        )
      : undefined;
  const clearing = config.clearCredential === true;
  if (clearing) {
    return {
      action: "store",
      material: { ...(material.oauth ? { oauth: material.oauth } : {}), ...(args ? { args } : {}) },
    };
  }
  const secret = "secret" in config && config.secret ? config.secret : undefined;
  const env = "env" in config ? config.env : undefined;
  const headers = "headers" in config ? config.headers : undefined;
  const namedHeaders = headers && Object.keys(headers).length > 0 ? headers : undefined;
  const existingHasMaterial = Boolean(
    material.secret ||
      (material.env && Object.keys(material.env).length > 0) ||
      (material.headers && Object.keys(material.headers).length > 0) ||
      material.oauth ||
      material.args,
  );
  const suppliesMaterial = Boolean(
    args ||
      secret ||
      (env && Object.keys(env).length > 0) ||
      (headers && Object.keys(headers).length > 0),
  );
  if (!existingHasMaterial && !suppliesMaterial) {
    return clearedOAuth ? { action: "store", material } : { action: "keep" };
  }
  // One credential per server: a bearer replaces a named header, and a named header
  // replaces a bearer. Echoing the previous header beside a new bearer still clears it.
  const next: McpSecretMaterial = {
    ...material,
    ...(args ? { args, command: config.transport === "stdio" ? config.command : undefined } : {}),
    ...(env !== undefined ? { env } : {}),
  };
  if (secret) {
    next.secret = secret;
    delete next.headers;
  } else if (namedHeaders) {
    next.headers = namedHeaders;
    delete next.secret;
  } else if (headers !== undefined) next.headers = headers;
  if (Object.keys(next.env ?? {}).length || Object.keys(next.headers ?? {}).length)
    next.credentialFlags = mcpCredentialFlagsForEntries(existing, next);
  else delete next.credentialFlags;
  return { action: "store", material: next };
}
