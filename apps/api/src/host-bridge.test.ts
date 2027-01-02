import { readFileSync } from "node:fs";
import type { Actor } from "@ardurbot/contracts";
import type { HostFrame, HostOperation, HostRequest } from "@ardurbot/contracts/host-bridge";
import type { PrismaClient } from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import { HostBridge, hostTokenHash } from "./host-bridge.js";

function fixture() {
  let registration: {
    userId: string;
    tokenHash: string;
    generation: string;
    hostRoots: string[];
  } | null = null;
  const settings = vi.fn(async () => ({ ownerUserId: "owner" }));
  const prisma = {
    deploymentSettings: {
      findUnique: settings,
      updateMany: vi.fn(async ({ where }) => ({
        count: (await settings()).ownerUserId === where.ownerUserId ? 1 : 0,
      })),
    },
    hostRegistration: {
      create: vi.fn(async ({ data }) => {
        if (registration) throw new Error("Already paired");
        registration = { ...data, hostRoots: [] };
        return registration;
      }),
      findUnique: vi.fn(async () => registration),
      deleteMany: vi.fn(async ({ where }) => {
        const former = typeof where.userId === "object";
        if (
          !registration ||
          (registration.userId === (where.userId.not ?? where.userId)) === former
        )
          return { count: 0 };
        registration = null;
        return { count: 1 };
      }),
    },
    spaceMember: {
      findUnique: vi.fn(async () => ({ role: "owner" })),
      findFirst: vi.fn(async () => ({
        userId: "owner",
        spaceId: "space",
        member: { user: { email: "owner@example.test" } },
      })),
    },
    run: { findFirst: vi.fn(async () => null) },
    botBrief: { findUnique: vi.fn(async () => null) },
    mcpServer: {
      findFirst: vi.fn(async () => ({ id: "server", enabled: true, catalogId: null })),
    },
    botMcpServer: {
      findFirst: vi.fn(async () => ({
        allowedTools: ["read_fixture"],
        allowAllTools: false,
        needsReview: false,
        server: { id: "server", enabled: true, catalogId: null, transport: "stdio" },
      })),
    },
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(prisma)),
  };
  return {
    prisma,
    bridge: new HostBridge(prisma as unknown as PrismaClient, "fixture-encryption-material"),
  };
}
describe.each([
  { name: "host", kind: "desktop", connectionId: null, host: true },
  { name: "legacy Docker", kind: "desktop", connectionId: "docker", host: false },
  { name: "legacy Podman", kind: "desktop", connectionId: "podman", host: false },
  { name: "remote Docker", kind: "remote-docker", connectionId: "docker", host: false },
  { name: "missing", kind: "desktop", connectionId: "missing", host: false },
  { name: "empty", kind: "desktop", connectionId: "", host: false },
])("$name bridge host authority", (row) => {
  it.each(["board", "files"])("gates %s forwarding", async (gate) => {
    const { bridge, prisma } = fixture();
    await bridge.pair("owner");
    const registration = (await prisma.hostRegistration.findUnique())!;
    prisma.run.findFirst.mockResolvedValue({
      id: "run",
      bot: { name: "Builder", spaceId: "space", computer: { ...row, homeKey: "computer" } },
    } as never);
    const host = { send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() };
    const worker = { send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() };
    const request: HostRequest = {
      v: 1,
      type: "request",
      id: "gate",
      scope: { userId: "owner", spaceId: "space", botId: "bot", runId: "run" },
      operation:
        gate === "board"
          ? { op: "board.run", request: { action: "discover", actor: "bot:Builder", argv: [] } }
          : { op: "computer.files.read", homeKey: "computer", path: "/workspace/test.txt" },
    };
    bridge.hub.attach(host, "owner", registration.generation);
    try {
      await bridge.hub.request(request, worker);
      expect(host.send).toHaveBeenCalledTimes(row.host ? 1 : 0);
      if (row.host) await bridge.hub.fromHost(host, { v: 1, type: "end", id: request.id });
    } finally {
      bridge.hub.detach();
    }
  });
});

describe("host pairing and grants", () => {
  it.each([
    "valid",
    "member",
    "stale-host",
    "stale-computer",
    "expired",
    "wrong-fence",
    "wrong-home",
    "wrong-space",
    "lease-lost",
    "bot-control",
    "maintenance",
    "sleeping",
    "turn-starts",
    "turn-saves",
    "cleanup-after-lease",
  ])("checks owner and terminal control at the bridge: %s", async (scenario) => {
    const { bridge, prisma } = fixture();
    await bridge.pair("owner");
    const registration = (await prisma.hostRegistration.findUnique())!;
    const host = { send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() };
    const worker = { send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() };
    const hostGeneration = "00000000-0000-4000-8000-000000000001";
    const computer = {
      kind: "desktop",
      connectionId: null,
      homeKey: "home",
      providerRef: "host:home",
      spaceId: "space",
      userId: "owner",
      scope: "dedicated",
      state: "running",
      maintenanceId: null as string | null,
      controlBotId: "bot",
      controlHolder: "user",
      controlLeaseId: "lease",
      controlFence: 3,
      controlLeaseExpiresAt: new Date(Date.now() + 60000),
    };
    Object.assign(prisma, { bot: { findFirst: vi.fn(async () => ({ id: "bot", computer })) } });
    bridge.hub.attach(host, "owner", registration.generation);
    bridge.hub.health = {
      platform: "linux",
      roots: [],
      load: 0,
      claude: { runtimeKind: "claude-code", available: false, models: [] },
      codex: { runtimeKind: "codex-app-server", available: false, models: [] },
      capabilities: { providerRelay: 1, hostTerminal: { generation: hostGeneration } },
    };
    const action = {
      type: "open" as const,
      cols: 80,
      rows: 24,
      shellProfileId: "default" as const,
      leaseId: "lease",
      fence: 3,
      generation: "host:home",
      hostGeneration,
      expiresAt: Date.now() + 30000,
      workingRoot: "/workspace",
    };
    const request: HostRequest = {
      v: 1,
      type: "request",
      id: "host-terminal",
      scope: { userId: "owner", spaceId: "space", botId: "bot", runId: "terminal" },
      operation: { op: "computer.terminal", homeKey: "home", action },
    };
    if (scenario === "member") request.scope.userId = "member";
    if (scenario === "stale-host") action.hostGeneration = "00000000-0000-4000-8000-000000000002";
    if (scenario === "stale-computer") action.generation = "stale";
    if (scenario === "expired") action.expiresAt = Date.now() - 1;
    if (scenario === "wrong-fence") action.fence++;
    if (scenario === "wrong-home" && request.operation.op === "computer.terminal")
      request.operation.homeKey = "other";
    if (scenario === "wrong-space") computer.spaceId = "other";
    if (scenario === "lease-lost" || scenario === "cleanup-after-lease")
      computer.controlLeaseId = "new-lease";
    if (scenario === "maintenance") computer.maintenanceId = "maintenance";
    if (scenario === "bot-control") computer.controlHolder = "bot";
    if (scenario === "sleeping") computer.state = "sleeping";
    if (scenario === "turn-starts") computer.state = "booting";
    if (scenario === "turn-saves") computer.state = "suspending";
    if (scenario === "cleanup-after-lease")
      request.operation = {
        op: "computer.terminal",
        homeKey: "home",
        action: { ...action, type: "close", sessionId: "00000000-0000-4000-8000-000000000003" },
      };
    try {
      await bridge.hub.request(request, worker);
      expect(host.send).toHaveBeenCalledTimes(
        ["valid", "turn-starts", "turn-saves", "cleanup-after-lease"].includes(scenario) ? 1 : 0,
      );
      if (host.send.mock.calls.length)
        await bridge.hub.fromHost(host, { v: 1, type: "end", id: request.id });
    } finally {
      bridge.hub.detach();
    }
  });
  it("allows owner import jobs without a bot run and rejects members, run scopes and revoked hosts", async () => {
    const { bridge, prisma } = fixture();
    await bridge.pair("owner");
    const registration = await prisma.hostRegistration.findUnique();
    const host = { send: vi.fn(async (_frame: HostFrame) => undefined), close: vi.fn() };
    const worker = { send: vi.fn(async (_frame: HostFrame) => undefined), close: vi.fn() };
    bridge.hub.attach(host, "owner", registration!.generation);
    const request: HostRequest = {
      v: 1,
      type: "request",
      id: "import-request",
      scope: { userId: "owner", spaceId: "space", botId: "owner-import", runId: "import-fixture" },
      operation: { op: "import.scan" },
    };
    await bridge.hub.request(request, worker);
    expect(host.send).toHaveBeenCalledWith(request);
    expect(prisma.run.findFirst).not.toHaveBeenCalled();
    await bridge.hub.fromHost(host, { v: 1, type: "end", id: request.id });
    await bridge.hub.request(
      { ...request, id: "bot-request", scope: { ...request.scope, botId: "bot", runId: "run" } },
      worker,
    );
    await bridge.hub.request(
      { ...request, id: "other-owner", scope: { ...request.scope, userId: "member" } },
      worker,
    );
    prisma.spaceMember.findUnique.mockResolvedValue({ role: "member" });
    await bridge.hub.request({ ...request, id: "space-member" }, worker);
    prisma.spaceMember.findUnique.mockResolvedValue({ role: "owner" });
    bridge.hub.detach();
    bridge.hub.attach(host, "owner", "revoked");
    await bridge.hub.request({ ...request, id: "revoked" }, worker);
    expect(host.send).toHaveBeenCalledTimes(1);
    bridge.hub.detach();
  });
  it("replaces the computer of a former owner, and only then lets its connection go", async () => {
    const { bridge, prisma } = fixture();
    const wire = () => ({ send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() });
    const former = wire();
    await bridge.pair("owner");
    bridge.hub.attach(former, "owner", "first");
    await bridge.disconnect("member");
    expect(former.close).not.toHaveBeenCalled();

    prisma.deploymentSettings.findUnique.mockResolvedValue({ ownerUserId: "next" });
    const { token } = await bridge.pair("next");
    expect(former.close).toHaveBeenCalledTimes(1);
    expect(await bridge.registrationFor(`Bearer ${token}`)).toMatchObject({ userId: "next" });
    await expect(bridge.pair("next")).rejects.toThrow("Already paired");
  });
  it("mints once for the owner, stores only a digest, and revokes", async () => {
    const { bridge, prisma } = fixture();
    await expect(bridge.pair("member")).rejects.toThrow("owner");
    const { token } = await bridge.pair("owner");
    expect(token).toHaveLength(43);
    expect(prisma.hostRegistration.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tokenHash: hostTokenHash(token), userId: "owner" }),
    });
    expect(JSON.stringify(prisma.hostRegistration.create.mock.calls)).not.toContain(token);
    await expect(bridge.pair("owner")).rejects.toThrow("Already paired");
    expect(await bridge.status("member")).toEqual({
      roots: [],
      configured: false,
      connected: false,
      health: null,
    });
    expect(JSON.stringify(await bridge.status("owner"))).not.toContain(token);
    await bridge.disconnect("owner");
    expect((await bridge.status("owner")).configured).toBe(false);
  });
  it("returns the loopback database and supervisor ports, and skips a remote database", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://app@127.0.0.1:23456/ardurbot");
    vi.stubEnv("REALTIME_DATABASE_URL", "postgres://app@10.1.2.3:5432/remote");
    vi.stubEnv("SANDBOX_SUPERVISOR_URL", "http://127.0.0.1:17091");
    try {
      const { bridge } = fixture();
      const paired = await bridge.pair("owner");
      expect(paired.guardPorts).toEqual([23456, 17091]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("keeps host tokens out of Compose and process logs", () => {
    const compose = readFileSync(
      new URL("../../../infra/compose/docker-compose.images.yml", import.meta.url),
      "utf8",
    );
    expect(compose).toContain("ARDURBOT_HOST_BRIDGE: api");
    expect(compose).not.toMatch(/HOST_(?:SERVICE_)?TOKEN|HOST_BRIDGE_TOKEN/);
    const host = readFileSync(new URL("../../host-service/src/index.ts", import.meta.url), "utf8");
    expect(host).not.toMatch(/console\.|logger\.|process\.stderr\.write/);
  });
  it("binds an active native turn to its owner, space, home, generation and saved pin", async () => {
    const { bridge, prisma } = fixture();
    await bridge.pair("owner");
    const registration = await prisma.hostRegistration.findUnique();
    const pin = {
      runtimeKind: "claude-code",
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      effort: "low",
      revision: 1,
      credentialId: "credential",
    } as const;
    const request: HostRequest = {
      v: 1,
      type: "request",
      id: "request",
      scope: { userId: "owner", spaceId: "space", botId: "bot", runId: "run" },
      operation: {
        op: "runtime.turn",
        homeKey: "computer",
        request: {
          botId: "bot",
          runId: "run",
          threadId: "thread",
          prompt: "test",
          instructions: "",
          history: [],
          tools: "none",
          model: { runtimePin: pin, provider: "anthropic", id: pin.modelId, thinkingLevel: "low" },
        },
      },
    };
    prisma.run.findFirst.mockResolvedValue({
      id: "run",
      botId: "bot",
      threadId: "thread",
      runtimePin: pin,
      bot: { spaceId: "space", computer: { kind: "desktop", homeKey: "computer" } },
    } as never);
    const sent: HostFrame[] = [];
    const host = {
      send: vi.fn(async (frame: HostFrame) => {
        sent.push(frame);
      }),
      close: vi.fn(),
    };
    const worker = { send: vi.fn(async (_frame: HostFrame) => undefined), close: vi.fn() };
    bridge.hub.attach(host, "owner", registration!.generation);
    await bridge.hub.request(request, worker);
    expect(sent).toEqual([request]);
    expect(prisma.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "run",
          botId: "bot",
          spaceId: "space",
          userId: "owner",
          status: "running",
          cancelRequestedAt: null,
        },
      }),
    );
    await bridge.hub.fromHost(host, { v: 1, type: "end", id: request.id });
    // This Mac does not make a sandboxed computer a host computer.
    prisma.deploymentSettings.findUnique.mockResolvedValue({
      ownerUserId: "owner",
      computerHost: "this-mac",
    } as never);
    for (const computer of [
      { kind: "docker", connectionId: null, homeKey: "computer" },
      { kind: "e2b", connectionId: null, homeKey: "computer" },
    ]) {
      prisma.run.findFirst.mockResolvedValueOnce({
        id: "run",
        botId: "bot",
        threadId: "thread",
        runtimePin: pin,
        bot: { spaceId: "space", computer },
      } as never);
      await bridge.hub.request({ ...request, id: `sandboxed-${computer.kind}` }, worker);
    }
    expect(sent).toEqual([request]);
    if (request.operation.op !== "runtime.turn") throw new Error("Expected native turn");
    for (const operation of [
      { ...request.operation, homeKey: "foreign-home" },
      {
        ...request.operation,
        request: { ...request.operation.request, threadId: "foreign-thread" },
      },
      {
        ...request.operation,
        request: {
          ...request.operation.request,
          model: { ...request.operation.request.model, runtimePin: { ...pin, revision: 2 } },
        },
      },
    ])
      await bridge.hub.request({ ...request, id: `refused-${sent.length}`, operation }, worker);
    expect(sent).toEqual([request]);
    await bridge.hub.request(
      { ...request, id: "foreign-owner", scope: { ...request.scope, userId: "member" } },
      worker,
    );
    expect(sent).toEqual([request]);
    bridge.hub.detach();
    bridge.hub.attach(host, "owner", "revoked-generation");
    await bridge.hub.request({ ...request, id: "revoked" }, worker);
    expect(sent).toEqual([request]);
    bridge.hub.detach();
  });
  it("authorizes a Hermes summary only for its source run and current brief lease", async () => {
    const { bridge, prisma } = fixture();
    await bridge.pair("owner");
    const registration = await prisma.hostRegistration.findUnique();
    const attemptedAt = new Date("2026-01-01T00:00:00.000Z");
    const pin = {
      runtimeKind: "hermes" as const,
      provider: "openai-compatible",
      modelId: "fixture",
      effort: "off",
      revision: 1,
      credentialId: "connection",
    };
    prisma.run.findFirst.mockResolvedValue({
      id: "source",
      botId: "bot",
      threadId: "thread",
      runtimePin: pin,
      bot: { spaceId: "space", computer: { kind: "desktop", homeKey: "computer" } },
    } as never);
    prisma.botBrief.findUnique.mockResolvedValue({
      pendingRunId: "source",
      attemptedAt,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      spaceId: "space",
      userId: "owner",
    } as never);
    const request: HostRequest = {
      v: 1,
      type: "request",
      id: "summary-request",
      scope: { userId: "owner", spaceId: "space", botId: "bot", runId: "brief-source" },
      operation: {
        op: "runtime.turn",
        homeKey: "computer",
        request: {
          botId: "bot",
          runId: "brief-source",
          threadId: "thread",
          providerSourceRunId: "source",
          providerPurpose: "summary",
          providerBriefAttemptedAt: attemptedAt.toISOString(),
          providerBroker: {
            protocol: 1,
            id: "00000000-0000-4000-8000-000000000001",
            token: "a".repeat(43),
            expiresAt: Date.now() + 60_000,
            hostGeneration: registration!.generation,
          },
          prompt: "fixture",
          instructions: "",
          history: [],
          tools: "none",
          model: { runtimePin: pin, provider: pin.provider, id: pin.modelId },
        },
      },
    };
    const host = { send: vi.fn(async (_frame: HostFrame) => undefined), close: vi.fn() };
    const worker = { send: vi.fn(async (_frame: HostFrame) => undefined), close: vi.fn() };
    bridge.hub.attach(host, "owner", registration!.generation);
    await bridge.hub.fromHost(host, {
      v: 1,
      type: "health",
      health: {
        platform: "linux",
        roots: [],
        load: 0,
        claude: { runtimeKind: "claude-code", available: false, models: [] },
        codex: { runtimeKind: "codex-app-server", available: false, models: [] },
        capabilities: { providerRelay: 1 },
      },
    });
    if (request.operation.op !== "runtime.turn" || !request.operation.request.providerBroker)
      throw new Error("Expected brokered summary turn");
    request.operation.request.providerBroker.hostGeneration = (await bridge.status("owner")).health!
      .generation!;
    await bridge.hub.request(request, worker);
    expect(host.send).toHaveBeenCalledWith(request);
    expect(prisma.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "source" }) }),
    );
    await bridge.hub.fromHost(host, { v: 1, type: "end", id: request.id });
    const stale = { ...request, id: "stale-summary" };
    if (stale.operation.op !== "runtime.turn") throw new Error("Expected summary turn");
    stale.operation = {
      ...stale.operation,
      request: { ...stale.operation.request, providerBriefAttemptedAt: new Date(0).toISOString() },
    };
    await bridge.hub.request(stale, worker);
    expect(host.send).toHaveBeenCalledTimes(1);
    bridge.hub.detach();
  });
});

describe.each(["editor", "settings"] as const)("shared %s host grants", (kind) => {
  const actor: Actor = {
    userId: "owner",
    spaceId: "space",
    email: "owner@example.test",
    isDeploymentOwner: true,
  };
  const operation: HostOperation =
    kind === "editor"
      ? {
          op: "computer.files.read",
          homeKey: "ide",
          path: "/workspace/project/main.ts",
          editor: true,
        }
      : { op: "mcp.status", serverId: "server", revision: 1 };
  const open = (bridge: HostBridge) =>
    kind === "editor" ? bridge.ownerFile(actor, operation) : bridge.result(operation, actor);

  async function grantFixture() {
    const { bridge, prisma } = fixture();
    await bridge.pair("owner");
    const registration = (await prisma.hostRegistration.findUnique())!;
    registration.hostRoots = ["/workspace/project"];
    let forwarded!: (request: HostRequest) => void;
    const received = new Promise<HostRequest>((resolve) => {
      forwarded = resolve;
    });
    const host = {
      send: vi.fn(async (frame: HostFrame) => {
        if (frame.type === "request") forwarded(frame);
      }),
      close: vi.fn(),
    };
    bridge.hub.attach(host, "owner", registration.generation);
    return { bridge, prisma, registration, host, received };
  }

  it("acknowledges streams, finishes on end and rejects replayed grants", async () => {
    const { bridge, prisma, host, received } = await grantFixture();
    try {
      const result = open(bridge);
      const request = await received;
      const value = kind === "editor" ? Buffer.from("saved text").toString("base64") : { ok: true };
      await bridge.hub.fromHost(host, {
        v: 1,
        type: "stream",
        id: request.id,
        seq: 0,
        channel: kind === "editor" ? "file" : "result",
        data: value,
      });
      expect(host.send).toHaveBeenCalledWith({ v: 1, type: "ack", id: request.id, seq: 0 });
      await bridge.hub.fromHost(host, { v: 1, type: "end", id: request.id });
      if (kind === "editor")
        expect(await result).toMatchObject({ bytes: new Uint8Array(Buffer.from("saved text")) });
      else expect(await result).toEqual(value);
      expect(prisma.run.findFirst).not.toHaveBeenCalled();
      expect(prisma.spaceMember.findFirst).toHaveBeenCalled();
      const worker = { send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() };
      await bridge.hub.request({ ...request, id: "replayed-grant" }, worker);
      expect(worker.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: "end", problem: expect.any(Object) }),
      );
      expect(host.send.mock.calls.filter(([frame]) => frame.type === "request")).toHaveLength(1);
    } finally {
      bridge.hub.detach();
    }
  });

  it.each(["generation", "registration owner", "deployment owner", "membership"])(
    "refuses requests and responses after revoking %s",
    async (revoked) => {
      const { bridge, prisma, registration, host, received } = await grantFixture();
      try {
        const result = open(bridge);
        const rejection = expect(result).rejects.toThrow();
        const request = await received;
        if (revoked === "generation") registration.generation = "revoked";
        else if (revoked === "registration owner") registration.userId = "foreign";
        else if (revoked === "deployment owner")
          prisma.deploymentSettings.findUnique.mockResolvedValue({ ownerUserId: "foreign" });
        else prisma.spaceMember.findFirst.mockResolvedValue(null as never);
        await bridge.hub.fromHost(host, {
          v: 1,
          type: "stream",
          id: request.id,
          seq: 0,
          channel: "result",
          data: "must not escape",
        });
        await rejection;
        expect(host.send).toHaveBeenCalledWith({ v: 1, type: "cancel", id: request.id });
        await expect(open(bridge)).rejects.toThrow();
        expect(host.send.mock.calls.filter(([frame]) => frame.type === "request")).toHaveLength(1);
      } finally {
        bridge.hub.detach();
      }
    },
  );
});

it("keeps MCP calls tied to active bot runs and tool grants alongside settings requests", async () => {
  const { bridge, prisma } = fixture();
  await bridge.pair("owner");
  const registration = (await prisma.hostRegistration.findUnique())!;
  const host = { send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() };
  const worker = { send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() };
  bridge.hub.attach(host, "owner", registration.generation);
  const request: HostRequest = {
    v: 1,
    type: "request",
    id: "call",
    scope: { userId: "owner", spaceId: "space", botId: "bot", runId: "run" },
    operation: { op: "mcp.call", serverId: "server", revision: 1, name: "read_fixture", args: {} },
  };
  try {
    await expect(bridge.result(request.operation, request.scope)).rejects.toThrow("active bot run");
    bridge.hub.detach();
    await expect(
      bridge.result({ op: "mcp.tools", serverId: "server", revision: 1 }, request.scope),
    ).rejects.toThrow("The computer that runs this program is not connected.");
    bridge.hub.attach(host, "owner", registration.generation);
    const left = bridge.result({ op: "mcp.tools", serverId: "server", revision: 1 }, request.scope);
    bridge.hub.detach();
    await expect(left).rejects.toThrow("The computer that runs this program is not connected.");
    bridge.hub.attach(host, "owner", registration.generation);
    host.send.mockClear();
    await bridge.hub.request({ ...request, id: "missing-run" }, worker);
    expect(host.send).not.toHaveBeenCalled();
    prisma.run.findFirst.mockResolvedValue({ id: "run" } as never);
    await bridge.hub.request(request, worker);
    expect(host.send).toHaveBeenCalledExactlyOnceWith(request);
    prisma.botMcpServer.findFirst.mockResolvedValue({
      allowedTools: [],
      allowAllTools: false,
      needsReview: true,
      server: { id: "server", enabled: true, catalogId: null, transport: "stdio" },
    });
    await bridge.hub.fromHost(host, {
      v: 1,
      type: "stream",
      id: request.id,
      seq: 0,
      channel: "result",
      data: "must not escape",
    });
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "stream" }));
    expect(host.send).toHaveBeenLastCalledWith({ v: 1, type: "cancel", id: request.id });
  } finally {
    bridge.hub.detach();
  }
});

it("grants owner editor files only inside current roots and never accepts a worker-forged grant", async () => {
  const { bridge, prisma } = fixture();
  await bridge.pair("owner");
  const registration = (await prisma.hostRegistration.findUnique())!;
  registration.hostRoots = ["/workspace/project"];
  const actor: Actor = {
    userId: "owner",
    spaceId: "space",
    email: "owner@example.test",
    isDeploymentOwner: true,
  };
  const host = {
    send: vi.fn(async (frame: HostFrame) => {
      if (frame.type !== "request") return;
      await bridge.hub.fromHost(host, {
        v: 1,
        type: "stream",
        id: frame.id,
        seq: 0,
        channel: "file",
        data: Buffer.from("file text").toString("base64"),
      });
      await bridge.hub.fromHost(host, { v: 1, type: "end", id: frame.id });
    }),
    close: vi.fn(),
  };
  bridge.hub.attach(host, "owner", registration.generation);
  const operation = {
    op: "computer.files.read",
    homeKey: "ide",
    path: "/workspace/project/main.ts",
    editor: true,
  } as const;
  expect(Buffer.from((await bridge.ownerFile(actor, operation)).bytes).toString()).toBe(
    "file text",
  );
  expect(prisma.run.findFirst).not.toHaveBeenCalled();
  await expect(bridge.ownerFile({ ...actor, isDeploymentOwner: false }, operation)).rejects.toThrow(
    "owner",
  );
  await expect(
    bridge.ownerFile(actor, { ...operation, path: "/workspace/project-other/main.ts" }),
  ).rejects.toThrow("unavailable");
  const worker = { send: vi.fn(async (_frame: HostFrame) => {}), close: vi.fn() };
  const granted = host.send.mock.calls.find(
    ([frame]) => frame.type === "request",
  )![0] as HostRequest;
  await bridge.hub.request({ ...granted, id: "forged" }, worker);
  expect(worker.send).toHaveBeenCalledWith(
    expect.objectContaining({ type: "end", problem: expect.any(Object) }),
  );
  worker.send.mockClear();
  await bridge.hub.request(
    { ...granted, id: "forged-maintenance", operation: { ...operation, maintenanceId: "update" } },
    worker,
  );
  expect(worker.send).toHaveBeenCalledWith(
    expect.objectContaining({ type: "end", problem: expect.any(Object) }),
  );
  registration.hostRoots = [];
  await expect(bridge.ownerFile(actor, operation)).rejects.toThrow("unavailable");
  bridge.hub.detach();
});
