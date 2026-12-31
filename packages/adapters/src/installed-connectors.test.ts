import { connectorToolRequiresApproval } from "@ardurbot/core";
import { approvalEffectKey } from "@ardurbot/core/node/approval-effect-key";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  approvedCatalogReplay,
  approvedReplayArgs,
  catalogApprovalRequest,
  createApprovedEffectReplayQueue,
} from "./approval-effect.js";
import {
  InstalledConnectorProvider,
  importOpenApiDocument,
  prepareApiInstall,
  verifyMcpInstall,
} from "./installed-connectors.js";

describe("OpenAPI connector import", () => {
  it("uses the bounded catalog for a real large installed OpenAPI source", async () => {
    const install = {
      id: "api-1",
      kind: "api",
      name: "Contacts API",
      source: "https://api.example.test/v1",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 21 }, (_, index) => ({
          id: `operation_${String(index).padStart(2, "0")}`,
          description: index === 20 ? "Read the final contact" : `Operation ${index}`,
          method: "GET",
          path: `/contacts/${index}`,
          inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
          readOnly: true,
        })),
      },
    };
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    const provider = new InstalledConnectorProvider(prisma as never, {} as never);
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;

    const [search, load, execute] = await provider.discoverTools(context);

    expect([search!.name, load!.name, execute!.name]).toEqual([
      "installed_search_tools",
      "installed_load_tool",
      "installed_execute_tool",
    ]);
    // Names may appear in the search description index; operation schemas must not.
    expect(JSON.stringify([search, load, execute])).not.toContain("/contacts/");
    expect(search!.description).toContain("operation_20");
    const events: unknown[] = [];
    for await (const event of provider.execute(
      {
        tool: search!.name,
        args: { query: "final contact" },
        executionId: "search",
        route: search!.route,
      },
      context,
    )) {
      events.push(event);
    }
    expect(events).toEqual([
      {
        type: "result",
        data: {
          tools: [
            {
              id: "api-1:operation_20",
              name: "operation_20",
              description: "Read the final contact",
              readOnly: true,
            },
          ],
        },
      },
    ]);
    const listed: unknown[] = [];
    for await (const event of provider.execute(
      {
        tool: search!.name,
        args: {},
        executionId: "list",
        route: search!.route,
      },
      context,
    )) {
      listed.push(event);
    }
    expect(listed).toEqual([
      {
        type: "result",
        data: {
          index: [
            {
              group: "Contacts API",
              names: Array.from(
                { length: 21 },
                (_, index) => `operation_${String(index).padStart(2, "0")}`,
              ),
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain("inputSchema");
    expect(search!.description).toContain("operation_20: Read the final contact");
    expect(search!.description).toContain("operation_00");
    await expect(
      provider.resolveCall(
        {
          tool: execute!.name,
          args: { id: "api-1:operation_20", arguments: { limit: 5 } },
          executionId: "execute",
          route: execute!.route,
        },
        context,
      ),
    ).resolves.toMatchObject({
      tool: { name: "operation_20", readOnly: true },
      call: {
        tool: "operation_20",
        args: { limit: 5 },
        route: { connectorId: "installed", resourceId: "api-1", toolName: "operation_20" },
      },
    });
  });

  it("executes an approved lazy call with authoritative normalized arguments", async () => {
    const install = {
      id: "api-approved",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 21 }, (_, index) => ({
          id: `operation_${index}`,
          method: index === 20 ? "POST" : "GET",
          path: `/items/${index}`,
          inputSchema:
            index === 20
              ? {
                  type: "object",
                  properties: { count: { type: "integer", default: 3 } },
                  additionalProperties: false,
                }
              : { type: "object" },
        })),
      },
    };
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    let requestBody: unknown;
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requestBody = JSON.parse(await request.text());
      return Response.json({ ok: true });
    });
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;
    const execute = (await provider.discoverTools(context))[2]!;
    const marker = "__ardurbotCatalogTool";
    const approvedRequest = catalogApprovalRequest(
      execute.name,
      { id: "api-approved:operation_20", arguments: {} },
      marker,
    );
    const queue = createApprovedEffectReplayQueue([
      { kind: "operation_20", request: approvedRequest },
    ]);
    const replay = approvedCatalogReplay(queue, execute.name, marker, true);
    const resolved = await provider.resolveCall(
      {
        tool: execute.name,
        args: replay.args!,
        executionId: "approved",
        route: execute.route,
      },
      context,
    );
    const args = approvedReplayArgs(queue.take(resolved!.tool.name)!, resolved!.call.args, marker);
    const events = [];

    for await (const event of provider.execute({ ...resolved!.call, args }, context)) {
      events.push(event);
    }

    expect(resolved!.tool.name).toBe("operation_20");
    expect(args).toEqual({ count: 3 });
    expect(approvalEffectKey("run", resolved!.tool.name, args)).toBe(
      approvalEffectKey("run", resolved!.tool.name, resolved!.call.args),
    );
    expect(requestBody).toEqual({ count: 3 });
    expect(events).toEqual([{ type: "result", data: { status: 200, data: { ok: true } } }]);
    expect(queue.assertDrained).not.toThrow();
  });

  it("does not emit a replacement character when a response limit splits UTF-8", async () => {
    const install = {
      id: "api-utf8",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: [
          {
            id: "read_text",
            method: "GET",
            path: "/text",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ],
      },
    };
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    const prefix = "a".repeat(999_999);
    const fetch = vi.fn().mockResolvedValue(new Response(`${prefix}€`));
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const context = {
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;
    const [tool] = await provider.discoverTools(context);
    const events = [];

    for await (const event of provider.execute(
      { tool: tool!.name, args: {}, executionId: "utf8", route: tool!.route },
      context,
    )) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    const event = events[0] as {
      type: string;
      data: { status: number; data: string; truncated: boolean };
    };
    expect(event.type).toBe("result");
    expect(event.data.status).toBe(200);
    expect(event.data.truncated).toBe(true);
    expect(event.data.data).toHaveLength(prefix.length);
    expect(event.data.data.endsWith("a")).toBe(true);
    expect(event.data.data.includes("\uFFFD")).toBe(false);
  });

  it("keeps colliding OpenAPI operation names unique across installs", async () => {
    const installs = ["install-A", "install-B"].map((id, index) => ({
      id,
      kind: "api",
      source: `https://api.example.test/${id}`,
      secretId: null,
      createdAt: new Date(index),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 11 }, (_, op) => ({
          id: op === 0 ? "delete_item" : `other_${op}`,
          name: op === 0 ? "delete_item" : `other_${op}`,
          method: "DELETE",
          path: `/${op}`,
          inputSchema: { type: "object", properties: { target: { type: "string" } } },
        })),
      },
    }));
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue(installs),
        findFirst: vi
          .fn()
          .mockImplementation(({ where }: { where: { id: string } }) =>
            Promise.resolve(installs.find((install) => install.id === where.id) ?? null),
          ),
      },
    };
    const provider = new InstalledConnectorProvider(prisma as never, {} as never);
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;

    const discovered = await provider.discoverTools(context);
    expect(discovered).toHaveLength(3);
    const [search, , execute] = discovered;
    const events: unknown[] = [];
    for await (const event of provider.execute(
      {
        tool: search!.name,
        args: { query: "delete_item" },
        executionId: "search",
        route: search!.route,
      },
      context,
    )) {
      events.push(event);
    }
    const tools = (events[0] as { data: { tools: Array<{ id: string; name: string }> } }).data
      .tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "installed__install-A__delete_item",
      "installed__install-B__delete_item",
    ]);

    const resolvedA = await provider.resolveCall(
      {
        tool: execute!.name,
        args: { id: "install-A:delete_item", arguments: { target: "a" } },
        executionId: "a",
        route: execute!.route,
      },
      context,
    );
    const resolvedB = await provider.resolveCall(
      {
        tool: execute!.name,
        args: { id: "install-B:delete_item", arguments: { target: "b" } },
        executionId: "b",
        route: execute!.route,
      },
      context,
    );
    expect(resolvedA?.tool.name).toBe("installed__install-A__delete_item");
    expect(resolvedB?.tool.name).toBe("installed__install-B__delete_item");
    expect(resolvedA?.tool.name).not.toBe(resolvedB?.tool.name);
  });

  it("exposes 20 installed tools directly and switches at 21", async () => {
    const makeInstall = (count: number) => ({
      id: "api-threshold",
      kind: "api",
      source: "https://api.example.test/v1",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: count }, (_, index) => ({
          id: `operation_${index}`,
          method: "GET",
          path: `/${index}`,
          inputSchema: { type: "object" },
          readOnly: true,
        })),
      },
    });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;

    const directPrisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([makeInstall(20)]),
      },
    };
    const direct = await new InstalledConnectorProvider(
      directPrisma as never,
      {} as never,
    ).discoverTools(context);
    expect(direct).toHaveLength(20);
    expect(direct[0]?.name).toBe("operation_0");
    expect(direct.every((tool) => !tool.name.startsWith("installed__"))).toBe(true);

    const lazyPrisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([makeInstall(21)]),
      },
    };
    const lazy = await new InstalledConnectorProvider(
      lazyPrisma as never,
      {} as never,
    ).discoverTools(context);
    expect(lazy.map((tool) => tool.name)).toEqual([
      "installed_search_tools",
      "installed_load_tool",
      "installed_execute_tool",
    ]);
  });

  it("returns no tools for an empty installed catalog", async () => {
    const provider = new InstalledConnectorProvider(
      { capabilityInstall: { findMany: vi.fn().mockResolvedValue([]) } } as never,
      {} as never,
    );
    await expect(
      provider.discoverTools({
        workspaceId: "workspace-1",
        userId: "user-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);
  });

  it("executes an installed API operation whose id matches a catalog control", async () => {
    const install = {
      id: "api-reserved",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: [
          {
            id: "__catalog_execute",
            method: "GET",
            path: "/reserved",
            inputSchema: { type: "object" },
          },
        ],
      },
    };
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;
    const [tool] = await provider.discoverTools(context);
    const call = { tool: tool!.name, args: {}, executionId: "reserved", route: tool!.route };

    await expect(provider.resolveCall(call, context)).resolves.toBeUndefined();
    const events = [];
    for await (const event of provider.execute(call, context)) events.push(event);

    expect(events).toEqual([{ type: "result", data: { status: 200, data: { ok: true } } }]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("maps operation ids, parameters, and JSON bodies to bounded agent tools", () => {
    const imported = importOpenApiDocument({
      openapi: "3.1.0",
      servers: [{ url: "https://api.example.test/v1" }],
      paths: {
        "/contacts/{contactId}": {
          parameters: [
            {
              name: "contactId",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          patch: {
            operationId: "updateContact",
            summary: "Update one contact",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { name: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    });

    expect(imported.baseUrl).toBe("https://api.example.test/v1");
    expect(imported.operations).toEqual([
      expect.objectContaining({
        id: "updateContact",
        method: "PATCH",
        path: "/contacts/{contactId}",
        readOnly: false,
        inputSchema: expect.objectContaining({ required: ["contactId", "body"] }),
      }),
    ]);
  });

  it("refuses ambiguous specs without stable operation ids", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test" }],
        paths: { "/contacts": { get: { summary: "List contacts" } } },
      }),
    ).toThrow("operationId");
  });

  it("refuses credentials embedded in an imported OpenAPI server URL", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test?token=fake-secret" }],
        paths: { "/contacts": { get: { operationId: "listContacts" } } },
      }),
    ).toThrow("encrypted credential field");
  });

  it("never lets the model fill in a key, a cookie or a transport header", () => {
    const names = ["Authorization", "api_key", "Host", "Accept"];
    const { operations } = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      paths: {
        "/contacts": {
          get: {
            operationId: "listContacts",
            parameters: [
              ...names.map((name) => ({ name, in: "header", required: true })),
              { name: "session", in: "cookie", required: true },
              { name: "X-Team", in: "header", schema: { type: "string" } },
            ],
          },
        },
      },
    });
    expect(operations[0]?.headerParameters).toEqual(["X-Team"]);
    expect(operations[0]?.inputSchema).toEqual({
      type: "object",
      properties: { "X-Team": { type: "string" } },
    });
  });

  it.each([
    [[{ url: "/api/v3" }], "https://shop.example.test/api/v3"],
    [undefined, "https://shop.example.test/"],
    [
      [{ url: "https://{region}.example.test/v1", variables: { region: { default: "eu" } } }],
      "https://eu.example.test/v1",
    ],
  ])("finds the API when the document names its server as %j", (servers, baseUrl) => {
    const document = { servers, paths: { "/pets": { get: { operationId: "listPets" } } } };
    expect(
      importOpenApiDocument(document, "https://shop.example.test/docs/openapi.json?v=3").baseUrl,
    ).toBe(baseUrl);
  });

  it("fills in shared definitions, also one that contains itself", () => {
    const { operations } = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        parameters: {
          PetId: {
            name: "petId",
            in: "path",
            required: true,
            schema: { $ref: "#/components/schemas/Id" },
          },
        },
        requestBodies: {
          Pet: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } },
          },
        },
        schemas: {
          Id: { type: "integer" },
          Pet: {
            type: "object",
            properties: {
              id: { $ref: "#/components/schemas/Id" },
              parent: { $ref: "#/components/schemas/Pet" },
              gone: { $ref: "#/components/schemas/Missing" },
            },
          },
        },
      },
      paths: {
        "/pets/{petId}": {
          parameters: [{ $ref: "#/components/parameters/PetId" }],
          put: { operationId: "savePet", requestBody: { $ref: "#/components/requestBodies/Pet" } },
        },
      },
    });
    expect(operations[0]?.inputSchema).toEqual({
      type: "object",
      properties: {
        petId: { type: "integer" },
        body: {
          type: "object",
          properties: { id: { type: "integer" }, parent: {}, gone: {} },
        },
      },
      required: ["petId", "body"],
    });
  });

  it("keeps the rules beside a reference and follows one into a list or a path", () => {
    const { operations } = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: {
          Text: { type: "string", description: "Any text", maxLength: 50 },
          Variants: { anyOf: [{ type: "integer" }, { type: "boolean" }] },
        },
      },
      paths: {
        "/pets/{petId}": {
          parameters: [{ name: "petId", in: "path", required: true, schema: { type: "integer" } }],
          get: {
            operationId: "findPet",
            parameters: [
              {
                name: "name",
                in: "query",
                schema: {
                  $ref: "#/components/schemas/Text",
                  minLength: 1,
                  description: "The pet's name",
                },
              },
              {
                name: "short",
                in: "query",
                schema: { $ref: "#/components/schemas/Text", maxLength: 5 },
              },
              {
                name: "tame",
                in: "query",
                schema: { $ref: "#/components/schemas/Variants/anyOf/1" },
              },
              {
                name: "mother",
                in: "query",
                schema: { $ref: "#/paths/~1pets~1%7BpetId%7D/parameters/0/schema" },
              },
            ],
          },
        },
      },
    });
    expect(operations[0]?.inputSchema.properties).toEqual({
      petId: { type: "integer" },
      name: { type: "string", description: "The pet's name", maxLength: 50, minLength: 1 },
      short: {
        allOf: [
          { type: "string", description: "Any text", maxLength: 50 },
          { type: "string", maxLength: 5 },
        ],
      },
      tame: { type: "boolean" },
      mother: { type: "integer" },
    });
  });

  it("keeps definitions that multiply from growing without end", () => {
    const schemas = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => {
        const next = { $ref: `#/components/schemas/S${index + 1}` };
        return [`S${index}`, { type: "object", properties: { a: next, b: next, c: next } }];
      }),
    );
    const { operations } = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: { schemas },
      paths: {
        "/deep": {
          post: {
            operationId: "deep",
            requestBody: {
              content: { "application/json": { schema: { $ref: "#/components/schemas/S0" } } },
            },
          },
        },
      },
    });
    expect(JSON.stringify(operations[0]).length).toBeLessThan(60_000);
  });

  const server = { servers: [{ url: "https://api.example.test" }] };
  const json = (schema: unknown) => ({ content: { "application/json": { schema } } });

  it("stays quick and small with long lists and big definitions", () => {
    const fields = Object.fromEntries(
      Array.from({ length: 3_000 }, (_, index) => [
        `field${index}`,
        { type: "string", description: "A field of the shop that says something" },
      ]),
    );
    const document = {
      ...server,
      components: {
        schemas: {
          List: { anyOf: Array.from({ length: 100_000 }, () => ({ type: "integer" })) },
          Big: { type: "object", properties: fields },
          Many: {
            allOf: Array.from({ length: 1_500 }, (_, index) => ({
              $ref: `#/components/schemas/List/anyOf/${index}`,
            })),
          },
        },
      },
      paths: Object.fromEntries(
        Array.from({ length: 100 }, (_, index) => [
          `/shops/{shop}/${index}`,
          {
            post: {
              operationId: `save${index}`,
              parameters: [
                { name: "list", in: "query", schema: { $ref: "#/components/schemas/Many" } },
                { name: "shop", in: "path", required: true, schema: { type: "integer" } },
              ],
              requestBody: {
                content: {
                  "application/xml": { schema: { $ref: "#/components/schemas/Big" } },
                  "application/json": { schema: { $ref: "#/components/schemas/Big" } },
                },
              },
            },
          },
        ]),
      ),
    };
    const start = performance.now();
    const { operations } = importOpenApiDocument(document);
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(operations).toHaveLength(100);
    expect(JSON.stringify(operations).length).toBeLessThan(1_000_000);
    const inputs = operations[0]!.inputSchema.properties as Record<string, { properties?: object }>;
    expect(inputs.shop).toEqual({ type: "integer" });
    expect(Object.keys(inputs.body!.properties!).length).toBeGreaterThan(5);
  });

  it("keeps data that looks like a reference, and a field called default", () => {
    const { operations } = importOpenApiDocument({
      ...server,
      components: { schemas: { Name: { type: "string" } } },
      paths: {
        "/pets": {
          post: {
            operationId: "addPet",
            requestBody: json({
              type: "object",
              default: { $ref: "plain data" },
              properties: { default: { $ref: "#/components/schemas/Name" } },
            }),
          },
        },
      },
    });
    expect(operations[0]?.inputSchema.properties).toEqual({
      body: {
        type: "object",
        default: { $ref: "plain data" },
        properties: { default: { type: "string" } },
      },
    });
  });

  it("does not forbid the required fields that did not fit", () => {
    const names = Array.from({ length: 2_000 }, (_, index) => `field${index}`);
    const { operations } = importOpenApiDocument({
      ...server,
      paths: {
        "/pets": {
          post: {
            operationId: "addPet",
            requestBody: json({
              type: "object",
              additionalProperties: false,
              not: { required: ["secret"] },
              properties: Object.fromEntries(names.map((name) => [name, { type: "integer" }])),
              required: names.slice(0, 5),
            }),
          },
        },
      },
    });
    const { body } = operations[0]!.inputSchema.properties as {
      body: { properties: Record<string, unknown> };
    };
    expect(Object.keys(body.properties).length).toBeLessThan(2_000);
    expect(body).not.toHaveProperty("additionalProperties");
    expect(body).not.toHaveProperty("not");
  });

  it("leaves out a fixed value that is too large instead of a part of it", () => {
    const value = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`f${index}`, 1]));
    const { operations } = importOpenApiDocument({
      ...server,
      paths: {
        "/pets": {
          post: { operationId: "addPet", requestBody: json({ type: "object", enum: [value] }) },
        },
      },
    });
    expect(operations[0]?.inputSchema.properties).toEqual({ body: { type: "object" } });
  });

  it("checks a rule beside a reference together with the definition's own", () => {
    const { operations } = importOpenApiDocument({
      ...server,
      components: { schemas: { Name: { type: "string", maxLength: 50 } } },
      paths: {
        "/pets": {
          post: {
            operationId: "addPet",
            requestBody: json({ $ref: "#/components/schemas/Name", maxLength: 5 }),
          },
        },
      },
    });
    const inputs = z.fromJSONSchema(operations[0]!.inputSchema as never);
    expect(inputs.safeParse({ body: "Milky" }).success).toBe(true);
    expect(inputs.safeParse({ body: "Milky Way" }).success).toBe(false);
  });

  it("lets the parameter of a call replace the one of its path", () => {
    const filter = (required: boolean) => [{ name: "filter", in: "query", required }];
    const { operations } = importOpenApiDocument({
      ...server,
      paths: {
        "/pets": {
          parameters: filter(true),
          get: { operationId: "pets", parameters: filter(false) },
        },
      },
    });
    expect(operations[0]?.inputSchema).toEqual({
      type: "object",
      properties: { filter: { type: "string" } },
    });
  });

  it("uses the server that calls name, and leaves out calls to another one", () => {
    const call = (operationId: string, url?: string) => ({
      get: { operationId, ...(url ? { servers: [{ url }] } : {}) },
    });
    const weather = importOpenApiDocument(
      {
        paths: {
          "/now": call("now", "https://api.weather.test"),
          "/later": { ...call("later"), servers: [{ url: "https://api.weather.test" }] },
          "/map": call("map", "https://maps.example.test"),
          "/help": call("help"),
        },
      },
      "https://docs.example.test/openapi.json",
    );
    expect(weather.baseUrl).toBe("https://api.weather.test/");
    expect(weather.operations.map(({ id }) => id)).toEqual(["now", "later"]);
  });

  it("says when all calls go to another server, and finds a body with a character set", () => {
    const call = (url: string) => ({
      servers: [{ url: "https://api.example.test" }],
      paths: {
        "/pets": {
          post: {
            operationId: "addPet",
            servers: [{ url }],
            requestBody: {
              content: { "application/json; charset=utf-8": { schema: { type: "object" } } },
            },
          },
        },
      },
    });
    expect(() => importOpenApiDocument(call("https://maps.example.test"))).toThrow("other servers");
    const { operations } = importOpenApiDocument(call("https://api.example.test"));
    expect(operations[0]?.inputSchema.properties).toEqual({ body: { type: "object" } });
  });

  it("takes a server with and without a slash at its end for the same one", () => {
    const { operations } = importOpenApiDocument({
      servers: [{ url: "https://api.example.test/v1" }],
      paths: {
        "/pets": {
          get: { operationId: "pets", servers: [{ url: "https://api.example.test/v1/" }] },
        },
      },
    });
    expect(operations).toHaveLength(1);
  });

  it("reads a document with very many paths", () => {
    const paths = Object.fromEntries(
      Array.from({ length: 40_000 }, (_, index) => [
        `/${index}`,
        { get: { operationId: `p${index}` } },
      ]),
    );
    expect(importOpenApiDocument({ paths }, "https://api.example.test/").operations).toHaveLength(
      100,
    );
    expect(importOpenApiDocument({ ...server, paths }).operations).toHaveLength(100);
  });

  it("does not read a large definition again for every call that uses it", () => {
    const big = Object.fromEntries(
      Array.from({ length: 50_000 }, (_, index) => [`f${index}`, { type: "string" }]),
    );
    const schema = { $ref: "#/components/schemas/Big" };
    const document = (id: string, count: number) => ({
      ...server,
      components: { schemas: { Big: { type: "object", properties: big } } },
      paths: Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `/${index}`,
          {
            post: {
              operationId: `${id}${index}`,
              parameters: Array.from({ length: 200 }, (_, name) => ({
                name: `p${name} ${id.length > 200 ? "" : "x"}`,
                in: "header",
                schema,
              })),
              requestBody: json(schema),
            },
          },
        ]),
      ),
    });
    const start = performance.now();
    expect(() => importOpenApiDocument(document("long".repeat(60), 1_000))).toThrow(
      "no operations",
    );
    expect(() => importOpenApiDocument(document("odd header", 1_000))).toThrow("no operations");
    expect(performance.now() - start).toBeLessThan(20_000);
  });

  it("gives calls with the same id their own", () => {
    const { operations } = importOpenApiDocument({
      ...server,
      paths: {
        "/pets/clear": { delete: { operationId: "pets_list" } },
        "/pets": { get: { operationId: "pets_list" } },
      },
    });
    expect(operations.map(({ id, method }) => [id, method])).toEqual([
      ["pets_list", "DELETE"],
      ["pets_list_2", "GET"],
    ]);
  });

  it("keeps a path value whose reference has a rule beside it, or that is not described", () => {
    const { operations } = importOpenApiDocument({
      ...server,
      components: {
        parameters: { Id: { name: "petId", in: "path", schema: { type: "integer" } } },
      },
      paths: {
        "/pets/{petId}/toys/{toyId}": {
          get: {
            operationId: "toy",
            parameters: [{ $ref: "#/components/parameters/Id", required: true }],
          },
        },
      },
    });
    expect(operations[0]?.inputSchema).toEqual({
      type: "object",
      properties: { petId: { type: "integer" }, toyId: { type: "string" } },
      required: ["petId", "toyId"],
    });
  });

  it("does not ask the model for keys", () => {
    const query = (name: string) => ({ name, in: "query", required: true });
    const { operations } = importOpenApiDocument(
      {
        ...server,
        components: {
          securitySchemes: { shop: { type: "apiKey", in: "header", name: "X-Shop-Id" } },
        },
        paths: {
          "/weather": {
            get: {
              operationId: "weather",
              parameters: [
                query("api_key"),
                query("appid"),
                query("AppId"),
                query("page_token"),
                query("X-Shop-Id"),
                { name: "x-shop-id", in: "header" },
              ],
            },
          },
        },
      },
      undefined,
      { type: "query", name: "appid" },
    );
    expect(operations[0]?.inputSchema.properties).toEqual({
      AppId: { type: "string" },
      page_token: { type: "string" },
      "X-Shop-Id": { type: "string" },
    });
  });

  it("leaves out half an emoji, zero characters and calls that cannot be saved", () => {
    const { operations } = importOpenApiDocument({
      ...server,
      paths: {
        "/long": { get: { operationId: "x".repeat(200) } },
        "/tea": {
          post: {
            operationId: "tea",
            description: `${"a".repeat(1_999)}🫖`,
            requestBody: json({ type: "string", description: "Zero\u0000 or C:\\u0000" }),
          },
        },
      },
    });
    expect(operations.map(({ id }) => id)).toEqual(["tea"]);
    expect(operations[0]?.description).toBe("a".repeat(1_999));
    expect(operations[0]?.inputSchema.properties).toEqual({
      body: { type: "string", description: "Zero or C:\\u0000" },
    });
  });

  it("does not guess a part of the server's address", () => {
    expect(() =>
      importOpenApiDocument({ servers: [{ url: "https://{region}.example.test" }], paths: {} }),
    ).toThrow("does not say where its API is");
  });

  it("shows in the name when a call changes something, whatever its author calls it", async () => {
    const operation = (id: string, method: string, readOnly = true) => ({
      id,
      method,
      path: `/${id}`,
      readOnly,
    });
    const install = {
      id: "install-1",
      kind: "api",
      name: "Pets",
      source: "https://api.example.test",
      secretId: null,
      config: {
        auth: { type: "none" },
        operations: [
          operation("get_rid_of_pets", "DELETE"),
          operation("list_clear", "POST"),
          operation("clearPets", "DELETE"),
          operation("list_pets", "GET"),
          operation("list_pets", "DELETE"),
          operation("post_list_clear", "POST"),
          operation("post_list_clear_2", "POST"),
        ],
      },
    };
    const provider = new InstalledConnectorProvider(
      { capabilityInstall: { findMany: async () => [install] } } as never,
      {} as never,
    );
    const tools = await provider.discoverTools({ spaceId: "space", userId: "user" } as never);
    expect(tools.map(({ name, readOnly }) => [name, readOnly])).toEqual([
      ["delete_get_rid_of_pets", false],
      ["post_list_clear_3", false],
      ["clearPets", false],
      ["list_pets", true],
      ["post_list_clear", false],
      ["post_list_clear_2", false],
    ]);
    for (const { name, readOnly } of tools)
      expect(connectorToolRequiresApproval(name)).toBe(!readOnly);
  });

  it.each([
    ["<!doctype html>", "does not return an OpenAPI document in JSON format"],
    ["[]", "does not return an OpenAPI document in JSON format"],
    ['{"swagger":"2.0","paths":{}}', "older Swagger 2"],
  ])("says what is wrong with an address that returns %s", async (body, message) => {
    await expect(
      prepareApiInstall({
        source: "https://93.184.216.34/openapi.json",
        config: { openApi: true, auth: { type: "none" } },
        remote: { fetch: vi.fn(async () => new Response(body)) },
      }),
    ).rejects.toThrow(message);
  });

  it("refuses credentials embedded in a persisted MCP URL", async () => {
    await expect(
      verifyMcpInstall({
        source: "https://connectors.example.test/mcp?access_token=fake-secret",
        config: { preset: "custom", auth: { type: "none" } },
      }),
    ).rejects.toThrow("encrypted credential field");
  });

  it("refuses model-controlled sensitive headers in authored API operations", async () => {
    await expect(
      prepareApiInstall({
        source: "https://93.184.216.34",
        config: {
          auth: { type: "bearer" },
          operations: [
            {
              id: "unsafe",
              method: "GET",
              path: "/contacts",
              headerParameters: ["authorization"],
            },
          ],
        },
        credential: "fake-credential",
      }),
    ).rejects.toThrow("Sensitive headers cannot be model-controlled");
  });
});
