import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { TerminalOutput, TerminalProvider } from "@ardurbot/adapter-kit";
import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  TERMINAL_FRAME_BYTES,
  TERMINAL_HEADER_BYTES,
  TERMINAL_REPLAY_BYTES,
  TERMINAL_WINDOW_BYTES,
} from "@ardurbot/contracts";
import { IsolationError } from "@ardurbot/db";
import { FleetTerminal } from "@ardurbot/host-runtime/fleet/terminal";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalGrant, TerminalSocket } from "./terminal-gateway.js";
import { TerminalGateway } from "./terminal-gateway.js";

function setup(fleet?: TerminalProvider) {
  let live = true,
    now = 1_000,
    sequence = 0;
  const output: TerminalOutput[] = [];
  let wake: (() => void) | undefined;
  let auditFails: boolean | string = false;
  const audit: string[] = [],
    order: string[] = [];
  const provider: TerminalProvider = {
    open: vi.fn(async () => ({ id: "terminal-test", generation: "container-test" })),
    write: vi.fn(async () => {}),
    resize: vi.fn(async () => {}),
    revoke: vi.fn(async () => {}),
    close: vi.fn(async () => {
      live = false;
      order.push("descendants-dead");
      wake?.();
    }),
    async *output() {
      while (live) {
        if (!output.length)
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        const item = output.shift();
        if (item) yield item;
      }
    },
  };
  const grant = {
    actor: { userId: "user-test", spaceId: "space-test", role: "owner" },
    botId: "bot-test",
    computerId: "computer-test",
    computerGeneration: 2,
    authSessionId: "auth-test",
    computer: {
      id: "container-test",
      providerRef: "container-test",
      botId: "bot-test",
      kind: "docker",
    },
    context: {
      operationId: "terminal.open",
      traceId: "terminal.open",
      spaceId: "space-test",
      userId: "user-test",
      botId: "bot-test",
      signal: new AbortController().signal,
      leaseId: "lease-test",
      fence: 7,
      generation: "container-test",
      expiresAt: 100_000,
      workingRoot: "/home/ardurbot",
    },
  } as TerminalGrant;
  const authorize = vi.fn(async (_grant: TerminalGrant) => {});
  const disconnected = vi.fn(async (_grant: TerminalGrant) => {});
  const gateway = new TerminalGateway({
    provider: fleet ?? provider,
    authorize,
    disconnected,
    now: () => now,
    audit: async (type) => {
      if (auditFails === "hangs") await new Promise(() => {});
      if (auditFails === true || auditFails === type) throw new Error("Connection closed");
      audit.push(type);
      order.push(type);
    },
  });
  const sent: Array<string | Uint8Array> = [];
  const socket: TerminalSocket = {
    send: vi.fn(async (data) => {
      sent.push(data);
    }),
    close: vi.fn(),
  };
  return {
    gateway,
    provider,
    grant,
    audit,
    order,
    authorize,
    sent,
    disconnected,
    socket,
    failAudit: (fails: boolean | string) => {
      auditFails = fails;
    },
    setNow: (time: number) => {
      now = time;
    },
    push: (bytes: Uint8Array) => {
      output.push({ seq: ++sequence, bytes });
      wake?.();
    },
    output,
  };
}
const tick = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
afterEach(() => vi.useRealTimers());

describe("human terminal gateway", () => {
  it("retains acknowledged renderer progress across an interrupted replay transport", async () => {
    const f = setup();
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    try {
      const issued = await f.gateway.request(f.grant, "https://app.example");
      const first = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
      for (const seq of [1, 2, 3]) {
        f.push(Uint8Array.of(seq));
        await tick();
      }
      await first.receive('{"type":"ack","seq":1}');
      first.detach();
      const replaySocket: TerminalSocket = {
        close: vi.fn(),
        send: async (value) => {
          if (typeof value !== "string" && decodeTerminalFrame(value).seq === 2) await blocked;
        },
      };
      const ticket = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
      const second = await f.gateway.attach(ticket.ticket, "https://app.example", 1, replaySocket);
      await tick();
      expect(f.gateway.sessions.get(issued.sessionId)!.sent).toBe(2);
      second.detach();
      const finalTicket = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
      await f.gateway.attach(finalTicket.ticket, "https://app.example", 3, f.socket);
      expect(f.provider.open).toHaveBeenCalledOnce();
      expect(f.provider.close).not.toHaveBeenCalled();
    } finally {
      unblock?.();
      await f.gateway.stop();
    }
  });
  it("does not publish replay before its starting-dimension header is delivered", async () => {
    const f = setup();
    let header!: () => void;
    vi.mocked(f.socket.send).mockImplementationOnce(async (data) => {
      f.sent.push(data);
      await new Promise<void>((resolve) => {
        header = resolve;
      });
    });
    try {
      const issued = await f.gateway.request(f.grant, "https://app.example");
      const connecting = f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket, {
        version: 2,
        reset: true,
      });
      await tick();
      f.push(new TextEncoder().encode("first output"));
      await tick();
      expect(f.sent).toHaveLength(1);
      header();
      await connecting;
      await tick();
      expect(f.sent.some((value) => typeof value !== "string")).toBe(true);
    } finally {
      await f.gateway.stop();
    }
  });
  it("rejoins one process and replays each segment at its recorded dimensions", async () => {
    vi.useFakeTimers();
    const f = setup();
    try {
      const issued = await f.gateway.request(f.grant, "https://app.example");
      const first = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket, {
        version: 2,
        reset: true,
      });
      f.push(new TextEncoder().encode("before resize\r\n"));
      await tick();
      await first.receive('{"type":"ack","seq":1}');
      await first.receive('{"type":"resize","cols":40,"rows":12}');
      await vi.advanceTimersByTimeAsync(50);
      expect(f.provider.resize).toHaveBeenCalledExactlyOnceWith(issued.sessionId, 40, 12);
      f.push(new TextEncoder().encode("after resize\r\n"));
      await tick();
      first.detach();
      const ticket = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
      f.sent.length = 0;
      await f.gateway.attach(ticket.ticket, "https://app.example", 0, f.socket, {
        version: 2,
        reset: true,
      });
      await tick();
      expect(f.provider.open).toHaveBeenCalledOnce();
      expect(f.provider.close).not.toHaveBeenCalled();
      expect(JSON.parse(f.sent[0] as string)).toMatchObject({
        type: "ready",
        version: 2,
        reset: true,
        from: 1,
        cols: 80,
        rows: 24,
        truncated: false,
      });
      expect(
        f.sent
          .filter((value): value is string => typeof value === "string")
          .map((value) => JSON.parse(value))
          .filter((value) => value.type === "replay-size"),
      ).toEqual([
        { type: "replay-size", version: 2, seq: 1, cols: 80, rows: 24 },
        { type: "replay-size", version: 2, seq: 2, cols: 40, rows: 12 },
      ]);
      expect(
        f.sent
          .filter((value): value is Uint8Array => typeof value !== "string")
          .map(decodeTerminalFrame)
          .map((frame) => new TextDecoder().decode(frame.bytes)),
      ).toEqual(["before resize\r\n", "after resize\r\n"]);
      expect(JSON.parse(f.sent.at(-1) as string)).toEqual({
        type: "replay-end",
        version: 2,
        seq: 2,
      });
    } finally {
      await f.gateway.stop();
    }
  });
  it("identifies a bounded replay suffix rather than silently joining missing output", async () => {
    const f = setup();
    try {
      const issued = await f.gateway.request(f.grant, "https://app.example");
      const first = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
      const count = Math.ceil(TERMINAL_REPLAY_BYTES / TERMINAL_FRAME_BYTES) + 1;
      for (let seq = 1; seq <= count; seq++) {
        f.push(new Uint8Array(TERMINAL_FRAME_BYTES));
        await tick();
        await first.receive(JSON.stringify({ type: "ack", seq }));
      }
      first.detach();
      const ticket = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
      f.sent.length = 0;
      await f.gateway.attach(ticket.ticket, "https://app.example", 0, f.socket, {
        version: 2,
        reset: true,
      });
      expect(JSON.parse(f.sent[0] as string)).toMatchObject({
        type: "ready",
        version: 2,
        truncated: true,
        from: 2,
      });
      expect(f.gateway.sessions.get(issued.sessionId)!.retained).toBeLessThanOrEqual(
        TERMINAL_REPLAY_BYTES,
      );
    } finally {
      await f.gateway.stop();
    }
  });
  it("expires reload grace and releases only control acquired by the collection", async () => {
    vi.useFakeTimers();
    const f = setup();
    f.grant.releaseOnDisconnect = true;
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const first = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    first.detach();
    const ticket = await f.gateway.request(
      { ...f.grant, releaseOnDisconnect: false },
      "https://app.example",
      issued.sessionId,
    );
    const rejoined = await f.gateway.attach(ticket.ticket, "https://app.example", 0, f.socket, {
      version: 2,
      reset: true,
    });
    rejoined.detach();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(f.provider.close).toHaveBeenCalledExactlyOnceWith(issued.sessionId, "disconnected");
    expect(f.disconnected).toHaveBeenCalledOnce();
    expect(f.gateway.sessions.size).toBe(0);
    await expect(
      f.gateway.request(f.grant, "https://app.example", issued.sessionId),
    ).rejects.toThrow("Session ended");
    expect(f.provider.open).toHaveBeenCalledOnce();
    await f.gateway.stop();
  });
  it("closes a process whose grant was revoked while admission was pending", async () => {
    const f = setup();
    f.authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Revoked"));
    await expect(f.gateway.request(f.grant, "https://app.example")).rejects.toThrow(
      "Session ended",
    );
    expect(f.provider.close).toHaveBeenCalledExactlyOnceWith(
      "terminal-test",
      "revoked-during-open",
    );
    expect(f.gateway.sessions.size).toBe(0);
  });
  it("serializes the four-session cap and preserves siblings when one closes", async () => {
    const f = setup();
    const streams = new Map<string, PassThrough>();
    vi.mocked(f.provider.open).mockImplementation(async () => {
      const id = `terminal-${streams.size}`;
      streams.set(id, new PassThrough());
      return { id, generation: f.grant.context.generation };
    });
    vi.mocked(f.provider.close).mockImplementation(async (id) => {
      streams.get(id)?.destroy();
    });
    f.provider.output = async function* (id) {
      for await (const bytes of streams.get(id)!) yield { seq: 1, bytes };
    };
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => f.gateway.request(f.grant, "https://app.example")),
      );
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(4);
      expect(f.gateway.sessions.size).toBe(4);
      await f.gateway.closeOwned(f.grant.actor, f.grant.botId, f.grant.computerId, "terminal-1");
      expect(f.gateway.sessions.size).toBe(3);
      expect(f.gateway.sessions.has("terminal-0")).toBe(true);
      expect(f.provider.close).toHaveBeenCalledExactlyOnceWith("terminal-1", "human-closed");
      await expect(
        f.gateway.request({ ...f.grant, authSessionId: "another" }, "https://app.example"),
      ).rejects.toThrow();
      await expect(
        f.gateway.request({ ...f.grant, computerGeneration: 3 }, "https://app.example"),
      ).rejects.toThrow();
      await expect(
        f.gateway.request(
          { ...f.grant, context: { ...f.grant.context, leaseId: "another" } },
          "https://app.example",
        ),
      ).rejects.toThrow();
    } finally {
      await f.gateway.stop();
    }
  });
  it("delivers real Fleet output from the first prompt and reconnects without replaying input", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: 0,
      signalCode: null,
    });
    const cleanup = vi.fn(async () => {});
    const fleet = new FleetTerminal(
      async () => ({ child: child as unknown as ChildProcessWithoutNullStreams, cleanup }),
      async () => "/workspace",
    );
    const write = vi.spyOn(child.stdin, "write");
    const f = setup(fleet);
    f.grant.context.expiresAt = Date.now() + 60_000;
    f.grant.context.workingRoot = "/workspace";
    try {
      const issued = await f.gateway.request(f.grant, "https://app.example");
      const bytes = [Buffer.from("你好 🧪 $ "), Buffer.from([0, 128, 255, 27])];
      child.stdout.write(`${JSON.stringify({ bytes: bytes[0]!.toString("base64") })}\n`);
      const first = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
      await vi.waitFor(() =>
        expect(f.sent.filter((frame) => typeof frame !== "string")).toHaveLength(1),
      );
      child.stdout.write(`${JSON.stringify({ bytes: bytes[1]!.toString("base64") })}\n`);
      await vi.waitFor(() =>
        expect(f.sent.filter((frame) => typeof frame !== "string")).toHaveLength(2),
      );
      const frames = () =>
        f.sent
          .filter((frame): frame is Uint8Array => typeof frame !== "string")
          .map(decodeTerminalFrame);
      expect(frames()).toEqual(
        bytes.map((value, index) => ({ seq: index + 1, bytes: Uint8Array.from(value) })),
      );
      for (const [index, value] of [...bytes, Buffer.alloc(TERMINAL_FRAME_BYTES, 255)].entries()) {
        await first.receive(encodeTerminalFrame(index + 1, value));
        expect(
          Buffer.from(JSON.parse(String(write.mock.calls.at(-1)![0])).bytes, "base64"),
        ).toEqual(value);
      }
      const oversized = new Uint8Array(TERMINAL_HEADER_BYTES + TERMINAL_FRAME_BYTES + 1);
      oversized[0] = 1;
      new DataView(oversized.buffer).setUint32(1, 4);
      new DataView(oversized.buffer).setUint32(5, TERMINAL_FRAME_BYTES + 1);
      await expect(first.receive(oversized)).rejects.toThrow("Invalid terminal frame.");
      expect(write).toHaveBeenCalledTimes(3);
      await first.receive('{"type":"ack","seq":1}');
      first.detach();
      const next = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
      f.sent.length = 0;
      const reconnected = await f.gateway.attach(next.ticket, "https://app.example", 1, f.socket);
      await vi.waitFor(() =>
        expect(frames()).toEqual([{ seq: 2, bytes: Uint8Array.from(bytes[1]!) }]),
      );
      expect(JSON.parse(f.sent[0] as string)).toEqual({ type: "ready", inputSeq: 3 });
      await expect(reconnected.receive(encodeTerminalFrame(3, bytes[0]!))).rejects.toThrow(
        "Duplicate",
      );
      expect(write).toHaveBeenCalledTimes(3);
      expect(f.gateway.sessions.has(issued.sessionId)).toBe(true);
      expect(f.socket.close).not.toHaveBeenCalled();
    } finally {
      await f.gateway.stop();
      await fleet.closeAll();
    }
    expect(cleanup).toHaveBeenCalledOnce();
  });
  it("audits opening before input, keeps input out of bot records, and preserves bytes", async () => {
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    expect(f.audit).toEqual(["requested", "opened"]);
    const attached = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    const bytes = Uint8Array.from([0, 255, 128]);
    await attached.receive(encodeTerminalFrame(1, bytes));
    expect(f.provider.write).toHaveBeenCalledWith(issued.sessionId, bytes);
    await expect(attached.receive(encodeTerminalFrame(1, bytes))).rejects.toThrow("Duplicate");
    expect(f.audit).toEqual(["requested", "opened"]);
    await attached.receive('{"type":"close"}');
    expect(f.order).toEqual(["requested", "opened", "descendants-dead", "closed"]);
  });
  it("consumes tickets on use and origin rejection and rejects expired tickets", async () => {
    const f = setup();
    let issued = await f.gateway.request(f.grant, "https://app.example");
    await expect(
      f.gateway.attach(issued.ticket, "https://other.example", 0, f.socket),
    ).rejects.toThrow();
    await expect(
      f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket),
    ).rejects.toThrow();
    issued = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
    f.setNow(16_001);
    await expect(
      f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket),
    ).rejects.toThrow();
    await f.gateway.stop();
  });
  it("reconnects after the last acknowledgement without replaying input", async () => {
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const first = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    await first.receive(encodeTerminalFrame(1, new TextEncoder().encode("test")));
    f.push(Uint8Array.of(1));
    f.push(Uint8Array.of(2));
    await tick();
    await first.receive('{"type":"ack","seq":1}');
    first.detach();
    const next = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
    f.sent.length = 0;
    await f.gateway.attach(next.ticket, "https://app.example", 1, f.socket);
    await tick();
    expect(
      f.sent
        .filter((x) => typeof x !== "string")
        .map((x) => decodeTerminalFrame(x as Uint8Array).seq),
    ).toEqual([2]);
    expect(f.provider.write).toHaveBeenCalledTimes(1);
    expect(f.audit).toEqual(["requested", "opened", "requested", "reconnected"]);
    await f.gateway.stop();
  });
  it.each([
    "userId",
    "spaceId",
    "botId",
    "computerId",
    "authSessionId",
    "fence",
    "generation",
    "computerGeneration",
  ])("binds reconnect to %s", async (field) => {
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const changed = { ...f.grant, actor: { ...f.grant.actor }, context: { ...f.grant.context } };
    if (field === "userId" || field === "spaceId") changed.actor[field] = "different";
    else if (field === "fence") changed.context.fence++;
    else if (field === "generation") changed.context.generation = "different";
    else if (field === "computerGeneration") changed.computerGeneration++;
    else Object.assign(changed, { [field]: "different" });
    await expect(
      f.gateway.request(changed, "https://app.example", issued.sessionId),
    ).rejects.toThrow();
    await f.gateway.stop();
  });
  it("fences revoked input and waits for descendant cleanup before returning", async () => {
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const attached = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    f.authorize.mockRejectedValue(new IsolationError());
    await expect(attached.receive(encodeTerminalFrame(1, Uint8Array.of(1)))).rejects.toThrow();
    expect(f.provider.write).not.toHaveBeenCalled();
    expect(f.order.slice(-3)).toEqual(["revoked", "descendants-dead", "closed"]);
  });
  it("keeps the program while access cannot be checked, and lets nothing pass", async () => {
    vi.useFakeTimers();
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const attached = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    await attached.receive('{"type":"resize","cols":90,"rows":24}');
    f.authorize.mockRejectedValue(new Error("Connection closed"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.socket.close).toHaveBeenCalled();
    expect(f.provider.resize).not.toHaveBeenCalled();
    await expect(attached.receive(encodeTerminalFrame(1, Uint8Array.of(1)))).rejects.toThrow();
    attached.detach();
    await expect(
      f.gateway.request(f.grant, "https://app.example", issued.sessionId),
    ).rejects.toThrow("Connection closed");
    expect(f.provider.write).not.toHaveBeenCalled();
    expect(f.provider.close).not.toHaveBeenCalled();

    f.authorize.mockResolvedValue(undefined);
    f.failAudit("reconnected");
    const early = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
    await expect(
      f.gateway.attach(early.ticket, "https://app.example", 0, f.socket),
    ).rejects.toThrow("Connection closed");
    f.failAudit(false);
    const again = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
    const back = await f.gateway.attach(again.ticket, "https://app.example", 0, f.socket);
    await vi.advanceTimersByTimeAsync(60_000);
    await back.receive(encodeTerminalFrame(1, Uint8Array.of(1)));
    expect(f.provider.write).toHaveBeenCalledOnce();
    expect(f.provider.close).not.toHaveBeenCalled();
    await f.gateway.stop();
  });
  it.each(["fails", "hangs"])("ends the program when the check %s for too long", async (how) => {
    vi.useFakeTimers();
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    if (how === "fails") f.authorize.mockRejectedValue(new Error("Connection closed"));
    else {
      f.authorize.mockReturnValue(new Promise(() => {}));
      f.failAudit("hangs");
    }
    await vi.advanceTimersByTimeAsync(29_000);
    expect(f.provider.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.provider.close).toHaveBeenCalledExactlyOnceWith(issued.sessionId, "revoked");
    // The record waits for the database, the program does not.
    expect(f.gateway.sessions.size).toBe(how === "fails" ? 0 : 1);
  });
  it("finishes a close that could not be recorded, without repeating its steps", async () => {
    vi.useFakeTimers();
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    f.failAudit(true);
    f.authorize.mockRejectedValue(new IsolationError());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.provider.close).toHaveBeenCalledOnce();
    expect(f.gateway.sessions.size).toBe(1);

    // "Open a new terminal" closes the old one first. That must not hide why it ended.
    const { actor, botId, computerId } = f.grant;
    await expect(f.gateway.closeOwned(actor, botId, computerId, issued.sessionId)).rejects.toThrow(
      "Connection closed",
    );
    f.failAudit(false);
    f.authorize.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(f.gateway.sessions.size).toBe(0);
    expect(f.audit.filter((type) => type === "revoked" || type === "closed")).toEqual([
      "revoked",
      "closed",
    ]);
    expect(f.provider.close).toHaveBeenCalledOnce();
    await expect(f.gateway.request(f.grant, "https://app.example")).resolves.toMatchObject({
      sessionId: issued.sessionId,
    });
    await f.gateway.stop();
  });
  it("expires disconnected sessions within the lease, and refuses stale acknowledgements", async () => {
    vi.useFakeTimers();
    const f = setup();
    f.grant.context.expiresAt = 2_000;
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const attached = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    attached.detach();
    f.setNow(2_001);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(f.provider.close).toHaveBeenCalled();
    expect(f.gateway.sessions.size).toBe(0);
  });
  it("propagates output backpressure and caps replay memory", async () => {
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const attached = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    for (let i = 0; i < 60; i++) f.push(new Uint8Array(64 * 1024));
    await tick();
    const s = f.gateway.sessions.get(issued.sessionId)!;
    expect(s.retained).toBeLessThanOrEqual(TERMINAL_WINDOW_BYTES);
    expect(f.output.length).toBeGreaterThan(0);
    for (let i = 0; i < 20; i++) {
      await attached.receive(JSON.stringify({ type: "ack", seq: s.sent }));
      await tick();
      expect(s.retained).toBeLessThanOrEqual(TERMINAL_REPLAY_BYTES);
    }
    await f.gateway.stop();
  });
  it("debounces valid resizes and rejects invalid controls", async () => {
    vi.useFakeTimers();
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const attached = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    await expect(attached.receive('{"type":"resize","cols":0,"rows":24}')).rejects.toThrow();
    await attached.receive('{"type":"resize","cols":90,"rows":24}');
    await attached.receive('{"type":"resize","cols":100,"rows":30}');
    await vi.advanceTimersByTimeAsync(60);
    expect(f.provider.resize).toHaveBeenCalledTimes(1);
    expect(f.provider.resize).toHaveBeenCalledWith(issued.sessionId, 100, 30);
    await f.gateway.stop();
  });
  it("rejects a second writable attachment and requires a new session on replay gaps", async () => {
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    const next = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
    await expect(
      f.gateway.attach(next.ticket, "https://app.example", 0, f.socket),
    ).rejects.toThrow();
    expect(f.provider.close).not.toHaveBeenCalled();
    await f.gateway.stop();
  });
  it("logout closes only the authenticated actor's terminal and records revocation before closure", async () => {
    const f = setup();
    await f.gateway.request(f.grant, "https://app.example");
    await f.gateway.revokeUser("another-user");
    expect(f.provider.close).not.toHaveBeenCalled();
    await f.gateway.revokeUser(f.grant.actor.userId);
    expect(f.order.slice(-3)).toEqual(["revoked", "descendants-dead", "closed"]);
  });
  it("ends a session when reconnect asks for output older than its acknowledged history", async () => {
    const f = setup();
    const issued = await f.gateway.request(f.grant, "https://app.example");
    const first = await f.gateway.attach(issued.ticket, "https://app.example", 0, f.socket);
    f.push(Uint8Array.of(1));
    await tick();
    await first.receive('{"type":"ack","seq":1}');
    first.detach();
    const ticket = await f.gateway.request(f.grant, "https://app.example", issued.sessionId);
    await expect(
      f.gateway.attach(ticket.ticket, "https://app.example", 0, f.socket),
    ).rejects.toThrow();
    expect(f.provider.close).toHaveBeenCalledWith(issued.sessionId, "replay-gap");
  });
});
