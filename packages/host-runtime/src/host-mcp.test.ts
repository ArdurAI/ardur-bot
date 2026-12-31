import { PassThrough } from "node:stream";
import type { HostMcpRegistration } from "@ardurbot/contracts/host-bridge";
import { HostMcpRegistrationSchema } from "@ardurbot/contracts/host-bridge";
import { describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  starts: vi.fn(),
  closes: vi.fn(),
  calls: vi.fn(),
  transports: [] as { command: string; args?: string[]; env?: Record<string, string> }[],
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    onclose?: () => void;
    async connect(transport: { stderr: PassThrough }) {
      fixture.starts();
      transport.stderr.write("TOKEN=fixture-secret\n");
    }
    async close() {
      fixture.closes();
      this.onclose?.();
    }
    async listTools() {
      return { tools: [{ name: "read_fixture", inputSchema: { type: "object" } }] };
    }
    getServerVersion() {
      return { version: "1.0.0" };
    }
    async callTool() {
      fixture.calls();
      return { content: [{ type: "text", text: "fixture-secret information" }] };
    }
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {
    stderr = new PassThrough();
    constructor(options: { command: string; args?: string[]; env?: Record<string, string> }) {
      fixture.transports.push(options);
    }
  },
}));

vi.mock("./host-environment.js", () => ({
  getHostEnvironment: async () => ({ env: { PATH: "/fixture/login/bin", TOKEN: "login-secret" } }),
}));

import { HostMcpServers } from "./host-mcp.js";

describe("paired host MCP process ownership", () => {
  it("starts only a registered revision, redacts logs and results, and closes removed processes", async () => {
    const registration: HostMcpRegistration = HostMcpRegistrationSchema.parse({
      serverId: "server",
      spaceId: "space",
      userId: "owner",
      revision: 1,
      command: "node",
      args: ["server.js"],
      env: { TOKEN: "fixture-secret" },
      cwd: "/fixture",
    });
    const servers = new HostMcpServers([registration]);
    const scope = { spaceId: "space", userId: "owner", botId: "bot", runId: "run" };
    const signal = new AbortController().signal;
    await expect(
      servers.execute(
        { op: "mcp.tools", serverId: "server", revision: 1 },
        { ...scope, userId: "foreign" },
        signal,
      ),
    ).rejects.toThrow("authorized");
    expect(fixture.starts).not.toHaveBeenCalled();
    expect(
      await servers.execute({ op: "mcp.tools", serverId: "server", revision: 1 }, scope, signal),
    ).toMatchObject({ serverVersion: "1.0.0" });
    const result = await servers.execute(
      { op: "mcp.call", serverId: "server", revision: 1, name: "read_fixture", args: {} },
      scope,
      signal,
    );
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
    expect(
      await servers.execute({ op: "mcp.status", serverId: "server", revision: 1 }, scope, signal),
    ).toMatchObject({ status: "running", lines: ["TOKEN=[redacted]"] });
    await servers.replace([]);
    expect(fixture.closes).toHaveBeenCalledTimes(1);
    await expect(
      servers.execute(
        { op: "mcp.call", serverId: "server", revision: 1, name: "read_fixture", args: {} },
        scope,
        signal,
      ),
    ).rejects.toThrow();
    expect(fixture.calls).toHaveBeenCalledTimes(1);
  });
  it("keeps an explicitly unmarked environment value out of host redaction", async () => {
    const registration = HostMcpRegistrationSchema.parse({
      serverId: "plain-server",
      spaceId: "space",
      userId: "owner",
      revision: 1,
      command: "node",
      args: [],
      env: { LOG_LEVEL: "info" },
      credentialFlags: { env: { LOG_LEVEL: false }, headers: {} },
      redactions: ["fixture-secret"],
      cwd: "/fixture",
    });
    const servers = new HostMcpServers([registration]);
    const result = await servers.execute(
      { op: "mcp.call", serverId: "plain-server", revision: 1, name: "read_fixture", args: {} },
      { spaceId: "space", userId: "owner", botId: "bot", runId: "run" },
      new AbortController().signal,
    );
    expect(JSON.stringify(result)).toContain("[redacted] information");
    await servers.replace([]);
  });
});

describe("paired host MCP servers under the host guardrail", () => {
  const guard = {
    paths: ["/fixture/user-data/secrets.env"],
    ports: [55433],
    sockets: ["/fixture/run/docker.sock"],
  };
  const scope = { spaceId: "space", userId: "owner", botId: "bot", runId: "run" };

  function registration(): HostMcpRegistration {
    return HostMcpRegistrationSchema.parse({
      serverId: "server",
      spaceId: "space",
      userId: "owner",
      revision: 1,
      command: "node",
      args: ["server.js"],
      env: {},
      cwd: "/fixture",
    });
  }

  it("starts the server process through sandbox-exec with the guardrail profile on macOS", async () => {
    fixture.transports.length = 0;
    const servers = new HostMcpServers([registration()], guard, "darwin");
    await servers.execute(
      { op: "mcp.tools", serverId: "server", revision: 1 },
      scope,
      new AbortController().signal,
    );
    const transport = fixture.transports.at(-1)!;
    expect(transport.command).toBe("/usr/bin/sandbox-exec");
    expect(transport.args?.[0]).toBe("-p");
    const profile = transport.args?.[1] ?? "";
    expect(profile).toContain('(subpath "/fixture/user-data/secrets.env")');
    expect(profile).toContain('(remote ip "localhost:55433")');
    expect(profile).toContain('(remote unix-socket (literal "/fixture/run/docker.sock"))');
    // The registered server follows the profile untouched.
    expect(transport.args?.slice(2)).toEqual(["node", "server.js"]);
    await servers.close();
  });

  it("starts unwrapped off macOS without implying protection", async () => {
    fixture.transports.length = 0;
    const servers = new HostMcpServers([registration()], guard, "linux");
    await servers.execute(
      { op: "mcp.tools", serverId: "server", revision: 1 },
      scope,
      new AbortController().signal,
    );
    const transport = fixture.transports.at(-1)!;
    expect(transport.command).toBe("node");
    expect(transport.args).toEqual(["server.js"]);
    await servers.close();
  });

  it("finds programs where the person's terminal does, and passes on nothing else", async () => {
    fixture.transports.length = 0;
    const start = async (env: Record<string, string>) => {
      const servers = new HostMcpServers([{ ...registration(), env }], undefined, "linux");
      await servers.execute(
        { op: "mcp.tools", serverId: "server", revision: 1 },
        scope,
        new AbortController().signal,
      );
      await servers.close();
      return fixture.transports.at(-1)!.env;
    };
    expect(await start({})).toEqual({ PATH: "/fixture/login/bin" });
    expect(await start({ PATH: "/own/bin" })).toEqual({ PATH: "/own/bin" });
  });

  it("refuses the server with a clear message when the profile cannot be built", async () => {
    fixture.transports.length = 0;
    const servers = new HostMcpServers(
      [registration()],
      { paths: ["relative/secrets.env"], ports: [], sockets: [] },
      "darwin",
    );
    await expect(
      servers.execute(
        { op: "mcp.tools", serverId: "server", revision: 1 },
        scope,
        new AbortController().signal,
      ),
    ).rejects.toThrow("cannot start inside the host guardrail");
    // It never starts unsandboxed.
    expect(fixture.transports).toEqual([]);
    await servers.close();
  });
});
