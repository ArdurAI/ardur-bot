import path from "node:path";
import process from "node:process";
import {
  HOST_HEALTH_ACCEPT_HEADER,
  HOST_WRITE_FRAME_BYTES,
  HostMcpRegistrationSchema,
  hostSocketUrl,
  negotiateHostHealth,
} from "@ardurbot/contracts/host-bridge";
import { receiveFrames, wsWire } from "@ardurbot/host-runtime/bridge-wire";
import { installWin32NativeApi } from "@ardurbot/host-runtime/desktop-sandbox-win32-path";
import { HostAgent } from "@ardurbot/host-runtime/host-agent";
import { waitForTerminalCleanup } from "@ardurbot/host-runtime/terminal-cleanup";
import { keepToolsInThisGroup } from "@ardurbot/host-runtime/tool-group";
import WebSocket from "ws";
import * as z from "zod";
import { HostMcpAuthorizationError, readHostMcpConfiguration } from "./mcp-configuration.js";
import { loadWin32NativeAddon } from "./native-addon.js";

export { loadHostPty, macOSHostTerminalFactory } from "./host-terminal-pty.js";
// Export for explicit injection by platform conformance tests and the later
// platform-admission step. Shipping this adapter does not enable the capability.
export { linuxHostTerminalFactory } from "./host-terminal-pty-linux.js";
export { win32HostTerminalFactory, windowsTerminalJob } from "./host-terminal-pty-win32.js";

keepToolsInThisGroup();

// esbuild preserves the CJS bundle's own filename. ESM source mode has no packaged addon.
installWin32NativeApi(() =>
  typeof __filename === "string" ? loadWin32NativeAddon(__filename) : undefined,
);

const Config = z.strictObject({
  mcpServers: z.array(HostMcpRegistrationSchema).max(200).default([]),
  apiUrl: z.string().url(),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  root: z.string().max(4096).refine(path.isAbsolute),
  hostRoots: z.array(z.string().max(4096).refine(path.isAbsolute)).max(32),
  guardPaths: z.array(z.string().max(4096).refine(path.isAbsolute)).max(64).default([]),
  // Missing is invalid. An explicit empty list is how a stack with nothing on
  // this Mac says so; a default of [] would block nothing.
  guardPorts: z.array(z.number().int().min(1).max(65535)).max(64),
});
let socket: WebSocket | undefined;
let agent: HostAgent | undefined;
let stopped = false;
let configuration: z.infer<typeof Config> | undefined;
let reconnect: ReturnType<typeof setTimeout> | undefined;
let healthTimer: ReturnType<typeof setInterval> | undefined;
let mcpTimer: ReturnType<typeof setInterval> | undefined;
let failures = 0;
const MCP_CONFIGURATION_GRACE_MS = 60_000;
const idle = setInterval(() => undefined, 60_000);
function state(connected: boolean) {
  process.send?.({ type: "host-state", connected });
}
async function closeAgent(host = agent) {
  try {
    await waitForTerminalCleanup(host?.close());
  } catch {
    // The terminal provider already reported the failure by count; this entry
    // point never writes to process logs, which could carry the host token.
  }
}
async function revokeConfiguration() {
  stopped = true;
  configuration = undefined;
  clearTimeout(reconnect);
  clearInterval(healthTimer);
  clearInterval(mcpTimer);
  await closeAgent();
  socket?.terminate();
  state(false);
  await agent?.configureMcp([]);
}
async function connect() {
  if (stopped || !configuration) return;
  const config = configuration;
  try {
    let sendWire: ReturnType<typeof wsWire> | undefined;
    agent = new HostAgent(config, {
      send: (frame) =>
        sendWire ? sendWire.send(frame) : Promise.reject(new Error("Host is not connected.")),
      close: () => socket?.close(),
    });
    await agent.initialize();
    await agent.configureMcp(await readHostMcpConfiguration(config));
    socket = new WebSocket(hostSocketUrl(config.apiUrl), {
      headers: { authorization: `Bearer ${config.token}` },
      maxPayload: HOST_WRITE_FRAME_BYTES,
      perMessageDeflate: false,
      handshakeTimeout: 5000,
      followRedirects: false,
    });
    const current = socket;
    const wire = wsWire(current);
    sendWire = wire;
    const host = agent;
    let acceptedHealth: string | undefined;
    current.once("upgrade", (response) => {
      const header = response.headers[HOST_HEALTH_ACCEPT_HEADER];
      acceptedHealth = typeof header === "string" ? header : undefined;
      host.setAcceptedHealth(acceptedHealth);
    });
    let authenticatedAt = Date.now();
    let healthBusy = false;
    let mcpRefresh: Promise<void> | undefined;
    const refreshMcp = async () => {
      if (stopped) return;
      mcpRefresh ??= (async () => {
        try {
          const registrations = await readHostMcpConfiguration(config);
          if (stopped) return;
          await host.configureMcp(registrations);
          authenticatedAt = Date.now();
        } catch (error) {
          if (error instanceof HostMcpAuthorizationError) await revokeConfiguration();
          else if (Date.now() - authenticatedAt >= MCP_CONFIGURATION_GRACE_MS)
            await host.configureMcp([]);
        } finally {
          mcpRefresh = undefined;
        }
      })();
      await mcpRefresh;
    };
    host.refreshMcp = refreshMcp;
    const health = async () => {
      if (healthBusy) return;
      healthBusy = true;
      try {
        await wire.send({
          v: 1,
          type: "health",
          health: negotiateHostHealth(await host.health(), acceptedHealth),
        });
      } catch {
        current.close();
      } finally {
        healthBusy = false;
      }
    };
    receiveFrames(
      current,
      (frame) => host.receive(frame),
      () => {
        const cleanup = closeAgent(host);
        state(false);
        clearInterval(healthTimer);
        clearInterval(mcpTimer);
        void cleanup.then(() => {
          if (!stopped)
            reconnect = setTimeout(
              () => void connect(),
              Math.min(30_000, 500 * 2 ** Math.min(failures++, 6)),
            );
        });
      },
    );
    current.once("open", () => {
      failures = 0;
      state(true);
      void health();
      healthTimer = setInterval(() => void health(), 30_000);
      mcpTimer = setInterval(() => void refreshMcp(), 5000);
    });
    // A revoked token needs explicit setup. Never spin on a permanent authentication failure.
    current.on("unexpected-response", (_request, response) => {
      response.resume();
      stopped = true;
      current.terminate();
      state(false);
    });
  } catch (error) {
    if (error instanceof HostMcpAuthorizationError) await revokeConfiguration();
    state(false);
    void closeAgent();
    if (!stopped)
      reconnect = setTimeout(
        () => void connect(),
        Math.min(30_000, 500 * 2 ** Math.min(failures++, 6)),
      );
  }
}
function stop() {
  stopped = true;
  clearInterval(idle);
  clearTimeout(reconnect);
  clearInterval(healthTimer);
  clearInterval(mcpTimer);
  const cleanup = closeAgent();
  socket?.close();
  const grace = new Promise<void>((resolve) => setTimeout(resolve, 1500));
  void Promise.all([cleanup, grace]).then(() => process.exit(0));
}
process.on("message", (message) => {
  if (message && typeof message === "object" && "type" in message && message.type === "stop") {
    stop();
    return;
  }
  if (configuration) return;
  const parsed = Config.safeParse(message);
  if (!parsed.success) {
    stop();
    return;
  }
  configuration = parsed.data;
  void connect();
});
process.once("disconnect", stop);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);
