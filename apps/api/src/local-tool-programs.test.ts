import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { EncryptedSecretStore } from "@ardurbot/adapters";
import type { HostFrame, HostOperation, HostRequest } from "@ardurbot/contracts/host-bridge";
import type { PrismaClient } from "@ardurbot/db";
import type { HostWire } from "@ardurbot/host-runtime/bridge-wire";
import type { HostMcpServers } from "@ardurbot/host-runtime/host-mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostBridge } from "./host-bridge.js";
import { LocalToolPrograms } from "./local-tool-programs.js";

/** A real tool program: it speaks the protocol over its own input and output. */
const PROGRAM = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const out = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") out(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "tea", version: "1.0.0" } });
  else if (m.method === "tools/list") out(m.id, { tools: [{ name: "pour_tea", inputSchema: { type: "object" } }] });
  else if (m.method === "tools/call" && m.params.arguments.slow) process.stderr.write("still pouring\\n");
  else if (m.method === "tools/call") out(m.id, { content: [{ type: "text", text: "poured in " + process.cwd() + " " + process.env.TEA_KEY }] });
});
process.stdin.on("end", () => process.exit(0));
`;
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(options: { paired?: boolean; available?: boolean } = {}) {
  const folder = await mkdtemp(path.join(tmpdir(), "tool-programs-"));
  cleanup.push(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "tea.cjs");
  await writeFile(file, PROGRAM);
  const server = {
    id: "server",
    userId: "owner",
    spaceId: "space",
    revision: 1,
    placement: "host",
    transport: "stdio",
    enabled: true,
    catalogId: null,
    needsReview: false,
    secret: { id: "secret", userId: "owner", spaceId: "space", ciphertext: "fixture" },
  };
  const grant = {
    allowedTools: ["pour_tea"],
    allowAllTools: false,
    needsReview: false,
    server,
  };
  const matches = (where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => server[key as keyof typeof server] === value);
  const prisma = {
    hostRegistration: {
      findUnique: vi.fn(async () => (options.paired ? { userId: "owner", hostRoots: [] } : null)),
    },
    deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "owner" })) },
    spaceMember: {
      findFirst: vi.fn(async () => ({
        userId: "owner",
        spaceId: "space",
        role: "owner",
        member: { user: { email: "owner@example.test" } },
      })),
    },
    mcpServer: {
      findFirst: vi.fn(async ({ where }) => (matches(where) ? server : null)),
      findMany: vi.fn(async ({ where }) => (matches(where) ? [{ ...server }] : [])),
    },
    run: { findFirst: vi.fn(async (): Promise<{ id: string } | null> => ({ id: "run" })) },
    botMcpServer: { findFirst: vi.fn(async () => grant) },
  };
  const secrets = {
    load: () =>
      JSON.stringify({
        command: process.execPath,
        args: [file],
        env: { TEA_KEY: "green-tea-secret" },
        credentialFlags: { env: { TEA_KEY: true }, headers: {} },
      }),
  } as unknown as EncryptedSecretStore;
  const root = path.join(folder, "programs");
  const programs = new LocalToolPrograms({
    prisma: prisma as unknown as PrismaClient,
    secrets,
    root,
    guard: { paths: [], ports: [], sockets: [] },
    available: async (userId) => options.available !== false && userId === "owner",
  });
  cleanup.push(() => programs.close());
  const bridge = new HostBridge(prisma as unknown as PrismaClient, "fixture-key", programs);
  const frames: HostFrame[] = [];
  const wire: HostWire = {
    send: async (frame) => {
      frames.push(frame);
    },
    close: vi.fn(),
  };
  const receive = (frame: HostFrame) =>
    (
      bridge as unknown as { fromWorker(wire: HostWire, frame: HostFrame): Promise<void> }
    ).fromWorker(wire, frame);
  const request = (operation: HostOperation, scope = {}): HostRequest => ({
    v: 1,
    type: "request",
    id: "request",
    scope: { userId: "owner", spaceId: "space", botId: "bot", runId: "run", ...scope },
    operation,
  });
  const ended = () =>
    vi.waitFor(
      () => {
        const end = frames.find((frame) => frame.type === "end");
        if (end?.type !== "end") throw new Error("Not finished.");
        return end;
      },
      { timeout: 10_000 },
    );
  return { bridge, programs, prisma, server, grant, frames, wire, receive, request, ended, root };
}
const target = { serverId: "server", revision: 1 };
const pour: HostOperation = { op: "mcp.call", ...target, name: "pour_tea", args: {} };
const owner = { userId: "owner", spaceId: "space" };

describe("tool programs of the computer Ardur itself runs on", () => {
  it("lists the tools for Settings and answers a bot's call, without a paired computer", async () => {
    const f = await fixture();
    expect(await f.bridge.programHost("owner")).toEqual({
      configured: true,
      connected: true,
      local: true,
    });
    // The paired computer's own state stays honest: nothing is paired.
    expect(await f.bridge.status("owner")).toMatchObject({ configured: false, connected: false });
    expect(await f.bridge.result({ op: "mcp.tools", ...target }, owner)).toMatchObject({
      tools: [{ name: "pour_tea" }],
      serverVersion: "1.0.0",
    });
    expect(await f.bridge.result({ op: "mcp.status", ...target }, owner)).toMatchObject({
      status: "running",
    });
    await f.receive(f.request(pour));
    expect((await f.ended()).problem).toBeUndefined();
    const text = JSON.stringify(f.frames);
    expect(text).toContain("poured in");
    expect(text).toContain("tool-programs-");
    expect(text).not.toContain("green-tea-secret");
    // The worker's last acknowledgement may come after the end.
    await f.receive({ v: 1, type: "ack", id: "request", seq: 0 });
    expect(f.wire.close).not.toHaveBeenCalled();
  });

  it("refuses a tool, a run or a person without permission before any program starts", async () => {
    for (const change of [
      (f: Awaited<ReturnType<typeof fixture>>) => {
        f.grant.allowedTools = [];
      },
      (f: Awaited<ReturnType<typeof fixture>>) => {
        f.prisma.run.findFirst.mockResolvedValue(null);
      },
      (f: Awaited<ReturnType<typeof fixture>>) => {
        f.prisma.deploymentSettings.findUnique.mockResolvedValue({ ownerUserId: "else" });
      },
    ]) {
      const f = await fixture();
      change(f);
      await f.receive(f.request(pour));
      expect((await f.ended()).problem?.reason).toBe("This tool is not available for this run.");
      await expect(access(f.root)).rejects.toThrow();
    }
  });

  it("keeps an answer back when the permission ends while the tool works", async () => {
    const f = await fixture();
    f.prisma.run.findFirst.mockResolvedValueOnce({ id: "run" }).mockResolvedValue(null);
    await f.receive(f.request(pour));
    expect((await f.ended()).problem?.reason).toBe("This tool is not available for this run.");
    expect(JSON.stringify(f.frames)).not.toContain("poured in");
    // The program did work; only its answer was withheld.
    expect(await f.bridge.result({ op: "mcp.status", ...target }, owner)).toMatchObject({
      status: "running",
    });
  });

  it("stops a call that the worker cancels", async () => {
    const f = await fixture();
    await f.receive(f.request({ ...pour, args: { slow: true } }));
    await vi.waitFor(
      async () =>
        expect(
          JSON.stringify(await f.bridge.result({ op: "mcp.status", ...target }, owner)),
        ).toContain("still pouring"),
      { timeout: 10_000 },
    );
    await f.receive({ v: 1, type: "cancel", id: "request" });
    expect((await f.ended()).problem).toBeDefined();
  });

  it("runs a repeated request only once, also from another connection", async () => {
    const f = await fixture();
    await f.receive(f.request(pour));
    await f.ended();
    await expect(f.receive(f.request(pour))).rejects.toThrow("Repeated worker request.");
    const other: HostWire = { send: async () => undefined, close: vi.fn() };
    expect(f.programs.begin(other, "request")).toBeNull();
    expect(f.frames.filter((frame) => frame.type === "end")).toHaveLength(1);
  });

  it("starts nothing for a worker that left while its request was checked", async () => {
    const f = await fixture();
    let checked: (value: null) => void = () => undefined;
    f.prisma.hostRegistration.findUnique.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          checked = resolve;
        }),
    );
    const received = f.receive(f.request(pour));
    f.programs.cancel(f.wire);
    checked(null);
    await received;
    expect((await f.ended()).problem).toBeDefined();
    const servers = (f.programs as unknown as { servers: HostMcpServers }).servers;
    await expect(
      servers.execute(
        { op: "mcp.status", ...target },
        f.request(pour).scope,
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ status: "stopped" });
  });

  it("starts nothing after the app began to quit", async () => {
    const f = await fixture();
    let listed: () => void = () => undefined;
    f.prisma.mcpServer.findMany.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          listed = () => resolve([{ ...f.server }]);
        }),
    );
    const answer = f.bridge.result({ op: "mcp.tools", ...target }, owner);
    const refused = expect(answer).rejects.toThrow("Ardur is closing.");
    await vi.waitFor(() => expect(f.prisma.mcpServer.findMany).toHaveBeenCalled());
    const closed = f.programs.close();
    listed();
    await Promise.all([refused, closed]);
  });

  it("starts in its own folder although other commands are kept out of it", async () => {
    const f = await fixture();
    const programs = new LocalToolPrograms({
      prisma: f.prisma as unknown as PrismaClient,
      secrets: {} as EncryptedSecretStore,
      root: f.root,
      guard: { paths: [f.root, "/elsewhere"], ports: [], sockets: [] },
      available: async () => true,
    });
    const { servers } = programs as unknown as { servers: { guard: { paths: string[] } } };
    expect(servers.guard.paths).toEqual(["/elsewhere"]);
  });

  it("ends the program as soon as its server is removed", async () => {
    const f = await fixture();
    const servers = (f.programs as unknown as { servers: HostMcpServers }).servers;
    // Nothing has run yet, so a change starts nothing.
    f.bridge.toolServersChanged("owner");
    expect(f.prisma.mcpServer.findMany).not.toHaveBeenCalled();
    await f.bridge.result({ op: "mcp.tools", ...target }, owner);
    expect(servers.has("server", 1)).toBe(true);
    f.prisma.mcpServer.findMany.mockResolvedValue([]);
    f.bridge.toolServersChanged("owner");
    await vi.waitFor(() => expect(servers.has("server", 1)).toBe(false), { timeout: 5_000 });
  });

  it("ends a program that was switched off", async () => {
    const f = await fixture();
    await f.bridge.result({ op: "mcp.tools", ...target }, owner);
    f.server.enabled = false;
    f.server.revision = 2;
    expect(
      await f.bridge.result({ op: "mcp.stop", serverId: "server", revision: 2 }, owner),
    ).toMatchObject({ status: "stopped" });
    await f.receive(f.request({ ...pour, revision: 2 }));
    expect((await f.ended()).problem).toBeDefined();
  });

  it("leaves everything to a paired computer, and to nobody on a server", async () => {
    const paired = await fixture({ paired: true });
    expect(await paired.bridge.programHost("owner")).toEqual({
      configured: true,
      connected: false,
      local: false,
    });
    await paired.receive(paired.request(pour));
    expect((await paired.ended()).problem?.reason).toContain("Host service disconnected");
    const server = await fixture({ available: false });
    expect(await server.bridge.programHost("owner")).toEqual({
      configured: false,
      connected: false,
      local: false,
    });
    await expect(server.bridge.result({ op: "mcp.tools", ...target }, owner)).rejects.toThrow();
  });
});
