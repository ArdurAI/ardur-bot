import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorTool,
} from "@ardurbot/adapter-kit";
import { connectorToolRequiresApproval } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { z } from "zod";
import {
  AuthSchema,
  applyCredential,
  asRecord,
  assertNoSensitiveQuery,
  HeaderName,
  isSensitiveHeader,
  isTransportHeader,
  PublicHeadersSchema,
  readBoundedText,
  requireCredential,
} from "./connector-http.js";
import {
  combineSignals,
  redactConnectorPayload,
  sanitizeConnectorError,
} from "./connector-safety.js";
import { executeGraphqlOperation, GraphqlConfigSchema } from "./graphql-connectors.js";
import {
  CATALOG_EXECUTE,
  catalogEntries,
  catalogGroupLabel,
  DIRECT_TOOL_LIMIT,
  disambiguateInstalledToolNames,
  executeLazyCatalogControl,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  resolveCatalogCall,
} from "./lazy-tool-catalog.js";
import {
  assertSafeRemoteUrl,
  callRemoteMcpTool,
  createSafeRemoteFetch,
  listRemoteMcpTools,
  type RemoteTransportDependencies,
} from "./remote-mcp.js";
import type { EncryptedSecretStore } from "./secrets.js";

const ModelHeaderName = HeaderName.refine(
  (name) => !isSensitiveHeader(name),
  "Sensitive headers cannot be model-controlled",
);
const McpAuthSchema = z
  .object({
    type: z.enum(["none", "bearer", "header"]).default("none"),
    name: HeaderName.optional(),
  })
  .default({ type: "none" });

const McpConfigSchema = z.object({
  preset: z.enum(["treg", "custom"]).default("custom"),
  auth: McpAuthSchema,
  headers: PublicHeadersSchema,
});

const MAX_ID_LENGTH = 160;
const MAX_PATH_LENGTH = 2_048;
const ApiOperationSchema = z.object({
  id: z.string().min(1).max(MAX_ID_LENGTH),
  name: z.string().min(1).max(MAX_ID_LENGTH).optional(),
  description: z.string().max(2_000).optional(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().startsWith("/").max(MAX_PATH_LENGTH),
  inputSchema: z.record(z.string(), z.unknown()).default({
    type: "object",
    properties: {},
  }),
  readOnly: z.boolean().default(false),
  queryParameters: z.array(z.string().min(1).max(120)).default([]),
  headerParameters: z.array(ModelHeaderName).default([]),
});

const ApiConfigSchema = z.object({
  auth: AuthSchema,
  headers: PublicHeadersSchema,
  operations: z.array(ApiOperationSchema).min(1).max(100),
});

type ApiOperation = z.infer<typeof ApiOperationSchema>;
type InstalledRow = {
  id: string;
  kind: string;
  name: string;
  source: string;
  secretId: string | null;
  config: unknown;
};

export type RemoteConnectorDependencies = RemoteTransportDependencies;

/**
 * Approvals go by a tool's name, and the author of an API chooses that name. A call that changes
 * something but sounds like a lookup gets the word for its change in front, so it asks. No two
 * names of one API become the same.
 */
function toolNames<T extends { id: string; name?: string }>(
  operations: T[],
  change: (operation: T) => string | undefined,
): Map<T, string> {
  const own = (operation: T) => operation.name ?? operation.id;
  const word = (operation: T) =>
    connectorToolRequiresApproval(own(operation)) ? undefined : change(operation);
  const taken = new Set(operations.filter((operation) => !word(operation)).map(own));
  const names = new Map<T, string>();
  for (const operation of operations) {
    const first = word(operation);
    let name = first ? `${first}_${own(operation)}` : own(operation);
    if (first) {
      for (let copy = 2; taken.has(name); copy += 1) name = `${first}_${own(operation)}_${copy}`;
      taken.add(name);
    }
    names.set(operation, name);
  }
  return names;
}

/** A call is found by its id, so a second one with the same id could never run. */
function firstOfEachId<T extends { id: string }>(operations: T[]): T[] {
  const ids = new Set<string>();
  return operations.filter(({ id }) => !ids.has(id) && ids.add(id));
}

export class InstalledConnectorProvider implements ConnectorProvider {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: EncryptedSecretStore,
    private readonly remote: RemoteConnectorDependencies = {},
  ) {}

  describe() {
    return {
      id: "installed",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: false, secretsBrokered: true },
    };
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const tools = await this.authorizedTools(context);
    if (
      context.toolAccessMode === "all" ||
      tools.length === 0 ||
      (context.toolAccessMode !== "when-needed" && tools.length <= DIRECT_TOOL_LIMIT)
    )
      return tools;
    return lazyCatalogTools("installed", "installed", "API", catalogEntries(tools));
  }

  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    // Wrappers have no resourceId; real tools always do.
    if (call.route?.resourceId || call.route?.toolName !== CATALOG_EXECUTE) return undefined;
    return resolveCatalogCall(call, catalogEntries(await this.authorizedTools(context)));
  }

  private async authorizedTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const installs = await this.prisma.capabilityInstall.findMany({
      where: {
        spaceId: context.spaceId,
        userId: context.userId,
        kind: { in: ["mcp", "api", "graphql"] },
      },
      orderBy: { createdAt: "asc" },
    });
    const tools: ConnectorTool[] = [];
    for (let offset = 0; offset < installs.length; offset += 4) {
      const groups = await Promise.all(
        installs.slice(offset, offset + 4).map((install) => this.discoverInstall(install, context)),
      );
      tools.push(...groups.flat());
    }
    return disambiguateInstalledToolNames(tools);
  }

  private async discoverInstall(
    install: InstalledRow,
    context: AdapterContext,
  ): Promise<ConnectorTool[]> {
    const catalogGroup = catalogGroupLabel(install.name, install.kind, install.id);
    try {
      if (install.kind === "mcp") {
        const config = McpConfigSchema.parse(install.config);
        const credential = await this.loadCredential(install, context);
        const remote = await listRemoteMcpTools({
          endpoint: install.source,
          headers: connectorHeaders(config, credential),
          signal: context.signal,
          fetch: this.remote.fetch,
          resolveHostname: this.remote.resolveHostname,
        });
        return remote.map((tool) => ({
          ...tool,
          route: {
            connectorId: "installed",
            resourceId: install.id,
            toolName: tool.name,
            catalogGroup,
          },
        }));
      }
      if (install.kind === "api") {
        const config = ApiConfigSchema.parse(install.config);
        const operations = firstOfEachId(config.operations);
        const names = toolNames(operations, ({ method }) =>
          method === "GET" ? undefined : method.toLowerCase(),
        );
        return operations.map((operation) => ({
          name: names.get(operation)!,
          description: operation.description ?? `${operation.method} ${operation.path}`,
          inputSchema: operation.inputSchema,
          readOnly: operation.readOnly && operation.method === "GET",
          route: {
            connectorId: "installed",
            resourceId: install.id,
            toolName: operation.id,
            catalogGroup,
          },
        }));
      }
      if (install.kind === "graphql") {
        const config = GraphqlConfigSchema.parse(install.config);
        const operations = firstOfEachId(config.operations);
        const names = toolNames(operations, ({ operationType }) =>
          operationType === "query" ? undefined : "execute",
        );
        return operations.map((operation) => ({
          name: names.get(operation)!,
          description: operation.description ?? `${operation.operationType} ${operation.fieldName}`,
          inputSchema: operation.inputSchema,
          readOnly: operation.readOnly && operation.operationType === "query",
          route: {
            connectorId: "installed",
            resourceId: install.id,
            toolName: operation.id,
            catalogGroup,
          },
        }));
      }
    } catch {
      // One unavailable user-installed source must not hide the other tools.
    }
    return [];
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    if (call.route?.connectorId === "installed" && isLazyCatalogControlRoute(call.route)) {
      try {
        yield* executeLazyCatalogControl(
          call,
          catalogEntries(await this.authorizedTools(context)),
          (resolved) => this.execute(resolved, context),
        );
      } catch (error) {
        yield { type: "error", message: sanitizeConnectorError(error) };
      }
      return;
    }
    const installId = call.route?.resourceId;
    if (!installId) {
      yield { type: "error", message: "Installed connector route is missing" };
      return;
    }
    const install = await this.prisma.capabilityInstall.findFirst({
      where: {
        id: installId,
        spaceId: context.spaceId,
        userId: context.userId,
        kind: { in: ["mcp", "api", "graphql"] },
      },
    });
    if (!install) {
      yield { type: "error", message: "Installed connector is unavailable" };
      return;
    }
    let credential: string | undefined;
    try {
      credential = await this.loadCredential(install, context);
      if (install.kind === "mcp") {
        const config = McpConfigSchema.parse(install.config);
        const result = await callRemoteMcpTool(
          {
            endpoint: install.source,
            headers: connectorHeaders(config, credential),
            signal: context.signal,
            fetch: this.remote.fetch,
            resolveHostname: this.remote.resolveHostname,
          },
          call.route?.toolName ?? call.tool,
          call.args,
        );
        yield {
          type: "result",
          data: redactConnectorPayload(result, credential ? [credential] : []),
        };
        return;
      }
      if (install.kind === "graphql") {
        const config = GraphqlConfigSchema.parse(install.config);
        const operation = config.operations.find(
          (candidate) => candidate.id === (call.route?.toolName ?? call.tool),
        );
        if (!operation) throw new Error("GraphQL operation is unavailable");
        const result = await executeGraphqlOperation(
          install.source,
          config,
          operation,
          call.args,
          credential,
          context.signal,
          this.remote,
        );
        yield {
          type: "result",
          data: redactConnectorPayload(result, credential ? [credential] : []),
        };
        return;
      }
      const config = ApiConfigSchema.parse(install.config);
      const operation = config.operations.find(
        (candidate) => candidate.id === (call.route?.toolName ?? call.tool),
      );
      if (!operation) throw new Error("API operation is unavailable");
      const result = await executeApiOperation(
        install.source,
        config,
        operation,
        call.args,
        credential,
        context.signal,
        this.remote,
      );
      yield {
        type: "result",
        data: redactConnectorPayload(result, credential ? [credential] : []),
      };
    } catch (error) {
      yield {
        type: "error",
        message: sanitizeConnectorError(error, credential ? [credential] : []),
      };
    }
  }

  private async loadCredential(
    install: Pick<InstalledRow, "secretId">,
    context: AdapterContext,
  ): Promise<string | undefined> {
    if (!install.secretId) return undefined;
    const row = await this.prisma.secret.findFirst({
      where: {
        id: install.secretId,
        spaceId: context.spaceId,
        userId: context.userId,
      },
    });
    return row ? this.secrets.load(row.ciphertext, row.id) : undefined;
  }
}

export async function verifyMcpInstall(input: {
  source: string;
  config: unknown;
  credential?: string;
  signal?: AbortSignal;
  remote?: RemoteConnectorDependencies;
}): Promise<{ config: Record<string, unknown>; toolCount: number }> {
  assertNoSensitiveQuery(input.source);
  const config = McpConfigSchema.parse(input.config);
  requireCredential(config.auth, input.credential);
  const tools = await listRemoteMcpTools({
    endpoint: input.source,
    headers: connectorHeaders(config, input.credential),
    signal: input.signal,
    fetch: input.remote?.fetch,
    resolveHostname: input.remote?.resolveHostname,
  });
  if (tools.length === 0) throw new Error("MCP server returned no tools");
  return { config, toolCount: tools.length };
}

export async function prepareApiInstall(input: {
  source: string;
  config: Record<string, unknown>;
  credential?: string;
  signal?: AbortSignal;
  remote?: RemoteConnectorDependencies;
}): Promise<{ source: string; config: Record<string, unknown>; operationCount: number }> {
  const auth = AuthSchema.parse(input.config.auth);
  requireCredential(auth, input.credential);
  const headers = PublicHeadersSchema.parse(input.config.headers);
  assertNoSensitiveQuery(input.source);
  let source = input.source;
  let operationsValue = input.config.operations;
  if (input.config.openApi === true || input.config.openapi === true) {
    const documentUrl = new URL(input.source);
    const documentHeaders: Record<string, string> = { accept: "application/json", ...headers };
    applyCredential(documentUrl, documentHeaders, auth, input.credential);
    const document = await loadOpenApiDocument(
      documentUrl,
      documentHeaders,
      input.signal,
      input.remote,
    );
    const imported = importOpenApiDocument(document, input.source, auth);
    source = imported.baseUrl;
    operationsValue = imported.operations;
  }
  await assertSafeRemoteUrl(source, input.remote?.resolveHostname);
  const config = ApiConfigSchema.parse({ auth, headers, operations: operationsValue });
  if (JSON.stringify(config).length > MAX_CONFIG_LENGTH) {
    throw new Error("OpenAPI document is too large");
  }
  return {
    source,
    config,
    operationCount: config.operations.length,
  };
}

async function loadOpenApiDocument(
  url: URL,
  headers: Record<string, string>,
  signal?: AbortSignal,
  remote: RemoteConnectorDependencies = {},
): Promise<Record<string, unknown>> {
  const safeFetch = createSafeRemoteFetch(remote.fetch, remote.resolveHostname);
  try {
    const response = await safeFetch(url, {
      headers,
      signal: combineSignals(signal, AbortSignal.timeout(15_000)),
    });
    if (!response.ok) throw new Error(`OpenAPI document returned HTTP ${response.status}`);
    const size = Number(response.headers.get("content-length") ?? 0);
    if (size > 2_000_000) throw new Error("OpenAPI document is too large");
    const { text, truncated } = await readBoundedText(response, 2_000_000);
    if (truncated) throw new Error("OpenAPI document is too large");
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      // Handled below: a web page or a YAML file is no more usable than a JSON list.
    }
    const record = asRecord(document);
    if (!record) throw new Error("This address does not return an OpenAPI document in JSON format");
    return record;
  } finally {
    await safeFetch.close().catch(() => undefined);
  }
}

const MAX_CONFIG_LENGTH = 2_000_000;
const MAX_OPERATIONS = 100;
const API_METHODS = ["get", "post", "put", "patch", "delete"] as const;
/** How many values one operation's inputs may have. Fewer are tried when all together are too long. */
const SCHEMA_VALUES = [1_500, 400, 50];
const MAX_PARAMETERS = 200;
/** Data and not schemas: a "$ref" in here is a plain value. */
const LITERAL_KEYS = new Set(["const", "default", "enum", "example", "examples"]);
/** Their keys are names that the author chose, also when one is called "default". */
const NAMED_SCHEMAS = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

/** Kept for all calls of a document, because many of them can use the same large definition. */
interface OpenApiLookups {
  found: Map<string, unknown>;
  names: Map<object, string[]>;
}

/** Rules of a schema that would forbid too much when a part of the schema is missing. */
const FORBIDDING_RULES = new Set([
  "additionalProperties",
  "unevaluatedProperties",
  "not",
  "if",
  "oneOf",
]);

/** Models cannot look up "#/components/…", so every reference is replaced by what it names. */
function openApiResolver(
  document: Record<string, unknown>,
  values: number,
  { found, names }: OpenApiLookups,
) {
  let left = values;
  function target(reference: string): unknown {
    if (!found.has(reference)) found.set(reference, lookUp(reference));
    return found.get(reference);
  }
  function lookUp(reference: string): unknown {
    if (!reference.startsWith("#/")) return undefined;
    let value: unknown = document;
    let path = reference.slice(2);
    try {
      path = decodeURIComponent(path);
    } catch {
      // Not encoded: a name can hold a plain percent sign.
    }
    for (const part of path.split("/")) {
      const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
      if (Array.isArray(value)) {
        value = /^\d+$/.test(key) ? value[Number(key)] : undefined;
        continue;
      }
      const record = asRecord(value);
      if (!record || !Object.hasOwn(record, key)) return undefined;
      value = record[key];
    }
    return value;
  }
  /** The parameter or body that a value is or names. Only a text may stand beside its reference. */
  function follow(value: unknown) {
    let record = asRecord(value);
    let description = record?.description;
    for (let hops = 0; typeof record?.$ref === "string"; hops += 1) {
      record = hops < 20 ? asRecord(target(record.$ref)) : undefined;
      description ??= record?.description;
    }
    return (
      record && {
        name: record.name,
        in: record.in,
        required: record.required,
        schema: record.schema,
        content: record.content,
        description,
      }
    );
  }
  /** Undefined once the inputs are full. A list without some of its values would mean another thing. */
  function resolve(
    value: unknown,
    open: readonly string[] = [],
    kind: "schema" | "names" | "literal" = "schema",
  ): unknown {
    left -= typeof value === "string" ? 1 + value.length / 40 : 1;
    if (left < 0) return undefined;
    if (Array.isArray(value)) {
      const list: unknown[] = [];
      for (const item of value) {
        const resolved = resolve(item, open, kind);
        if (resolved === undefined) return undefined;
        list.push(resolved);
      }
      return list;
    }
    const record = asRecord(value);
    if (!record) return value;
    const reference = record.$ref;
    if (kind !== "schema" || typeof reference !== "string") {
      const entries = resolveEntries(record, open, kind);
      // Part of a value would be another value.
      return kind === "literal" && left < 0 ? undefined : entries;
    }
    // A definition that contains itself accepts anything.
    const named = open.includes(reference)
      ? {}
      : resolve(target(reference) ?? {}, [...open, reference]);
    const beside = resolveEntries(record, open, kind, "$ref");
    const definition = asRecord(named);
    if (!definition || !Object.keys(beside).length) return named;
    // What stands beside a reference counts too. A text may replace the definition's, a rule not.
    // Without its type, a rule in "allOf" would not be checked.
    return Object.keys(beside).some(
      (key) => !["description", "summary", "title"].includes(key) && Object.hasOwn(definition, key),
    )
      ? {
          allOf: [definition, { ...(definition.type ? { type: definition.type } : {}), ...beside }],
        }
      : { ...definition, ...beside };
  }
  function resolveEntries(
    record: Record<string, unknown>,
    open: readonly string[],
    kind: "schema" | "names" | "literal",
    except?: string,
  ) {
    const entries: Array<[string, unknown]> = [];
    const keys = names.get(record) ?? Object.keys(record);
    names.set(record, keys);
    for (const key of keys) {
      if (left < 0) break;
      if (key === except) continue;
      left -= key.length / 40;
      let inside: typeof kind = kind === "literal" ? "literal" : "schema";
      if (kind === "schema" && LITERAL_KEYS.has(key)) inside = "literal";
      if (kind === "schema" && NAMED_SCHEMAS.has(key)) inside = "names";
      const resolved = resolve(record[key], open, inside);
      if (resolved !== undefined) entries.push([key, resolved]);
    }
    // Fields that did not fit can still be required, and the opposite of half a rule is another one.
    const cut = kind === "schema" && left < 0;
    return Object.fromEntries(entries.filter(([key]) => !(cut && FORBIDDING_RULES.has(key))));
  }
  return { follow, resolve };
}

/** The first of these lists of servers that is not empty. The innermost one of a call counts. */
function openApiServers(...levels: unknown[]): unknown[] | undefined {
  return levels.find(
    (servers): servers is unknown[] => Array.isArray(servers) && servers.length > 0,
  );
}

function openApiServerUrl(
  servers: unknown[] | undefined,
  documentUrl?: string,
): string | undefined {
  const server = asRecord(servers?.[0]);
  const variables = asRecord(server?.variables);
  // The format's own default is "/", read from where the document is.
  const url = (typeof server?.url === "string" && server.url ? server.url : "/").replace(
    /\{([^}]+)\}/g,
    (match, name: string) => {
      const value = asRecord(variables?.[name])?.default;
      return typeof value === "string" ? value : match;
    },
  );
  if (/[{}]/.test(url) || !URL.canParse(url, documentUrl)) return undefined;
  return new URL(url, documentUrl).href;
}

export function importOpenApiDocument(
  document: Record<string, unknown>,
  documentUrl?: string,
  auth?: { type: string; name?: string },
): {
  baseUrl: string;
  operations: ApiOperation[];
} {
  if (typeof document.swagger === "string") {
    throw new Error("Only OpenAPI 3 documents can be added. This one uses the older Swagger 2");
  }
  const paths = asRecord(document.paths);
  if (!paths) throw new Error("OpenAPI document has no paths");
  let servers = openApiServers(document.servers);
  for (const path of servers ? [] : Object.values(paths)) {
    const item = asRecord(path);
    for (const method of API_METHODS) {
      servers ??= openApiServers(asRecord(item?.[method])?.servers, item?.servers);
    }
    if (servers) break;
  }
  const baseUrl = openApiServerUrl(servers, documentUrl);
  if (!baseUrl) throw new Error("The OpenAPI document does not say where its API is");
  assertNoSensitiveQuery(baseUrl);
  // A key is meant for one server, so calls to another one are left out.
  const withoutSlash = (url: string | undefined) => url?.replace(/\/$/, "");
  let elsewhere = false;
  const isHere = (...levels: unknown[]) => {
    const own = openApiServerUrl(openApiServers(...levels, document.servers), documentUrl);
    const here = withoutSlash(own) === withoutSlash(baseUrl);
    elsewhere ||= !here;
    return here;
  };
  const schemes = asRecord(asRecord(document.components)?.securitySchemes) ?? {};
  const keys = new Set(
    [{ in: auth?.type, name: auth?.name }, ...Object.values(schemes).map(asRecord)].flatMap(
      (key) => (typeof key?.name === "string" ? [keyPlace(key.in, key.name)] : []),
    ),
  );
  for (const values of SCHEMA_VALUES) {
    const saved = JSON.stringify(openApiOperations(document, keys, values, isHere));
    if (saved.length > MAX_CONFIG_LENGTH / 2) continue;
    // PostgreSQL stores neither a zero character nor half of an emoji.
    const text = saved.replace(/(?<!\\)((?:\\\\)*)\\u(?:0000|d[89a-f][0-9a-f]{2})/g, "$1");
    const operations = JSON.parse(text) as ApiOperation[];
    if (operations.length === 0) {
      throw new Error(
        elsewhere
          ? "The calls of this OpenAPI document go to other servers than the one it names"
          : "OpenAPI document has no operations with operationId",
      );
    }
    return { baseUrl, operations };
  }
  throw new Error("OpenAPI document is too large");
}

function openApiOperations(
  document: Record<string, unknown>,
  keys: ReadonlySet<string>,
  values: number,
  isHere: (...servers: unknown[]) => boolean,
): ApiOperation[] {
  const operations: ApiOperation[] = [];
  const ids = new Set<string>();
  const lookups: OpenApiLookups = { found: new Map(), names: new Map() };
  let tried = 0;
  for (const [path, pathValue] of Object.entries(asRecord(document.paths) ?? {})) {
    const item = asRecord(pathValue);
    for (const method of API_METHODS) {
      const operation = asRecord(item?.[method]);
      if (typeof operation?.operationId !== "string" || !operation.operationId) continue;
      if (operation.operationId.length > MAX_ID_LENGTH || path.length > MAX_PATH_LENGTH) continue;
      if (!isHere(operation.servers, item?.servers)) continue;
      tried += 1;
      if (tried > MAX_OPERATIONS * 10) return operations;
      const { follow, resolve } = openApiResolver(document, values, lookups);
      const properties: Record<string, unknown> = {};
      const required = new Set<string>();
      const queryParameters = new Set<string>();
      const headerParameters = new Set<string>();
      // A call's own parameter replaces the one of its path.
      const parameters = new Map<string, Record<string, unknown> & { name: string }>();
      for (const value of [operation.parameters, item?.parameters].flatMap((list) =>
        Array.isArray(list) ? list.slice(0, MAX_PARAMETERS) : [],
      )) {
        const parameter = follow(value);
        if (typeof parameter?.name !== "string") continue;
        if (!openToModel(parameter.name, parameter.in, keys)) continue;
        const key = `${parameter.in}:${parameter.name}`;
        if (!parameters.has(key)) parameters.set(key, { ...parameter, name: parameter.name });
      }
      // What a call cannot do without comes first, in case its inputs get too long.
      const needed = [...parameters.values()].filter(
        (parameter) => parameter.in === "path" || parameter.required === true,
      );
      const add = (parameter: Record<string, unknown> & { name: string }) => {
        const { name } = parameter;
        const description = resolve(parameter.description);
        properties[name] = {
          ...(typeof description === "string" ? { description } : {}),
          ...(asRecord(resolve(parameter.schema)) ?? { type: "string" }),
        };
        if (parameter.in === "query") queryParameters.add(name);
        if (parameter.in === "header") headerParameters.add(name);
      };
      for (const parameter of needed.sort(
        (one, two) => Number(two.in === "path") - Number(one.in === "path"),
      )) {
        add(parameter);
        required.add(parameter.name);
      }
      // A call cannot run without every value of its path, also when the document forgot one.
      for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) {
        properties[name!] ??= { type: "string" };
        required.add(name!);
      }
      const requestBody = follow(operation.requestBody);
      const jsonBody = asRecord(
        Object.entries(asRecord(requestBody?.content) ?? {}).find(([type]) =>
          /^application\/json *(;|$)/i.test(type),
        )?.[1],
      );
      if (asRecord(jsonBody?.schema)) {
        properties.body = asRecord(resolve(jsonBody?.schema)) ?? {};
        if (requestBody?.required === true) required.add("body");
      }
      for (const parameter of parameters.values()) if (!needed.includes(parameter)) add(parameter);
      let id = operation.operationId;
      for (let copy = 2; ids.has(id); copy += 1) id = `${operation.operationId}_${copy}`;
      const text = [operation.description, operation.summary].find(
        (value) => typeof value === "string",
      ) as string | undefined;
      const parsed = ApiOperationSchema.safeParse({
        id,
        name: id,
        description: (text ?? `${method.toUpperCase()} ${path}`).slice(0, 2_000),
        method: method.toUpperCase(),
        path,
        inputSchema: {
          type: "object",
          properties,
          ...(required.size > 0 ? { required: [...required] } : {}),
        },
        readOnly: method === "get",
        queryParameters: [...queryParameters],
        headerParameters: [...headerParameters],
      });
      // One odd call, such as one with a very long name, does not cost the others.
      if (!parsed.success) continue;
      ids.add(id);
      operations.push(parsed.data);
      if (operations.length >= MAX_OPERATIONS) return operations;
    }
  }
  return operations;
}

/** Upper and lower case differ in the names of query values, but not in those of headers. */
function keyPlace(place: unknown, name: string): string {
  return `${place}:${place === "header" ? name.toLowerCase() : name}`;
}

/** Whether a model may fill in a parameter. A key comes from the encrypted credential field. */
function openToModel(name: string, place: unknown, keys: ReadonlySet<string>): boolean {
  if (place === "path") return true;
  if (place === "cookie" || keys.has(keyPlace(place, name))) return false;
  if (place === "header") {
    return !(
      isSensitiveHeader(name) ||
      isTransportHeader(name) ||
      /^(accept|content-type)$/i.test(name)
    );
  }
  return !/^(api[-_]?key|access[-_]?token|client[-_]?secret)$/i.test(name);
}

function connectorHeaders(
  config: z.infer<typeof McpConfigSchema>,
  credential?: string,
): Record<string, string> {
  const headers = { ...config.headers };
  if (!credential || config.auth.type === "none") return headers;
  const name = config.auth.type === "header" ? config.auth.name : "authorization";
  if (!name) throw new Error("Authentication header name is required");
  headers[name] = config.auth.type === "bearer" ? `Bearer ${credential}` : credential;
  return headers;
}

async function executeApiOperation(
  baseUrl: string,
  config: z.infer<typeof ApiConfigSchema>,
  operation: ApiOperation,
  args: Record<string, unknown>,
  credential: string | undefined,
  signal: AbortSignal,
  remote: RemoteConnectorDependencies,
): Promise<unknown> {
  const consumed = new Set<string>();
  const path = operation.path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = args[name];
    if (value == null) throw new Error(`Missing path parameter ${name}`);
    consumed.add(name);
    return encodeURIComponent(String(value));
  });
  const url = joinApiUrl(baseUrl, path);
  const headers: Record<string, string> = { accept: "application/json", ...config.headers };
  let body: string | undefined;
  for (const key of operation.headerParameters) {
    const value = args[key];
    consumed.add(key);
    if (value != null) headers[key] = String(value);
  }
  if (operation.method === "GET" || operation.method === "DELETE") {
    for (const [key, value] of Object.entries(args)) {
      if (consumed.has(key) || value == null) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else if (typeof value !== "object") {
        url.searchParams.set(key, String(value));
      }
    }
  } else {
    for (const key of operation.queryParameters) {
      const value = args[key];
      consumed.add(key);
      if (value == null) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    const payload =
      args.body ?? Object.fromEntries(Object.entries(args).filter(([key]) => !consumed.has(key)));
    body = JSON.stringify(payload);
    headers["content-type"] = "application/json";
  }
  applyCredential(url, headers, config.auth, credential);
  const safeFetch = createSafeRemoteFetch(remote.fetch, remote.resolveHostname);
  try {
    const response = await safeFetch(url, {
      method: operation.method,
      headers,
      body,
      signal: combineSignals(signal, AbortSignal.timeout(30_000)),
    });
    const { text, truncated } = await readBoundedText(response, 1_000_000);
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Keep non-JSON API responses as bounded text.
    }
    if (!response.ok) {
      return {
        error: true,
        status: response.status,
        data,
        ...(truncated ? { truncated: true } : {}),
      };
    }
    return { status: response.status, data, ...(truncated ? { truncated: true } : {}) };
  } finally {
    await safeFetch.close().catch(() => undefined);
  }
}

function joinApiUrl(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/$/, "");
  base.pathname = `${prefix}/${path.replace(/^\//, "")}`;
  base.search = "";
  base.hash = "";
  return base;
}
