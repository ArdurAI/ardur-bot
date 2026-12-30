import { mkdir } from "node:fs/promises";
import type { HostRequest } from "@ardurbot/contracts/host-bridge";
import { HOST_IN_FLIGHT, HostRequestSchema } from "@ardurbot/contracts/host-bridge";
import type { HostWire } from "@ardurbot/host-runtime/bridge-wire";
import { hostLostProblem } from "@ardurbot/host-runtime/bridge-wire";
import type { HostGuardrailConfig } from "@ardurbot/host-runtime/host-guardrails";
import { HostMcpServers } from "@ardurbot/host-runtime/host-mcp";
import type { HostMcpDeps } from "./host-mcp-routes.js";
import { hostMcpRegistrations } from "./host-mcp-routes.js";

const REFRESH_MS = 30_000;

type Deps = HostMcpDeps & {
  /** Where a program starts when its configuration names no folder. */
  root: string;
  guard: HostGuardrailConfig;
  /** The owner of the computer these services run on, and nobody else. */
  available(userId: string): Promise<boolean>;
  servers?: HostMcpServers;
};

/**
 * The tool programs of a computer whose own services run Ardur: the installed desktop app. No
 * separate host service is paired there, so this process owns the programs. A paired computer
 * keeps its own, and both run them under the same host command guardrail.
 */
export class LocalToolPrograms {
  private readonly servers: HostMcpServers;
  private readonly calls = new WeakMap<HostWire, Map<string, AbortController>>();
  private readonly open = new Set<AbortController>();
  private refreshing?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  constructor(private readonly deps: Deps) {
    this.servers = deps.servers ?? new HostMcpServers([], deps.guard);
  }
  available(userId: string) {
    return this.closed ? Promise.resolve(false) : this.deps.available(userId);
  }
  /** Reads what is allowed to run, and ends what no longer is. */
  private refresh(userId: string) {
    const next = (this.refreshing ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        if (this.closed) return;
        await mkdir(this.deps.root, { recursive: true, mode: 0o700 });
        const registrations = await hostMcpRegistrations(this.deps, userId);
        if (this.closed) return;
        await this.servers.replace(
          registrations.map((entry) => ({
            ...entry,
            cwd: entry.cwd === "." ? this.deps.root : entry.cwd,
          })),
        );
        // Access can also end without a change to a server, such as a space the owner has left.
        this.timer ??= setInterval(() => {
          void this.available(userId)
            .then((allowed) => (allowed ? this.refresh(userId) : this.servers.replace([])))
            .catch(() => undefined);
        }, REFRESH_MS);
        this.timer.unref?.();
      });
    this.refreshing = next;
    return next;
  }
  /** After a server was changed or removed: a program that may no longer run ends now. */
  changed(userId: string) {
    if (this.timer) void this.refresh(userId).catch(() => undefined);
  }
  /** The caller has already checked that this request is allowed. */
  async execute(request: HostRequest, signal: AbortSignal) {
    const operation = request.operation;
    if (!("serverId" in operation)) throw new Error("Unexpected tool program request.");
    await this.refresh(request.scope.userId);
    signal.throwIfAborted();
    return this.servers.execute(operation, request.scope, signal);
  }
  /** Whether this connection's frame belongs to a call that runs here. */
  owns(wire: HostWire, id: string) {
    return this.calls.get(wire)?.has(id) ?? false;
  }
  cancel(wire: HostWire, id?: string) {
    for (const [callId, abort] of this.calls.get(wire) ?? [])
      if (id === undefined || id === callId) abort.abort();
  }
  /** Answers the worker as a paired computer would: one result, then the end. */
  async answer(wire: HostWire, frame: HostRequest, authorize: () => Promise<boolean>) {
    const request = HostRequestSchema.parse(frame);
    const end = (reason?: string) =>
      wire.send({
        v: 1,
        type: "end",
        id: request.id,
        ...(reason === undefined ? {} : { problem: hostLostProblem(request, reason) }),
      });
    if (this.open.size >= HOST_IN_FLIGHT * 4) return end("Too many tool programs are busy.");
    const abort = new AbortController();
    const calls = this.calls.get(wire) ?? new Map<string, AbortController>();
    this.calls.set(wire, calls.set(request.id, abort));
    this.open.add(abort);
    try {
      if (!(await authorize())) return await end("This tool is not available for this run.");
      const data = await this.execute(request, abort.signal);
      // Access can be taken away while a tool works. Its answer then stays here.
      if (!(await authorize())) return await end("This tool is not available for this run.");
      await wire.send({ v: 1, type: "stream", id: request.id, seq: 0, channel: "result", data });
      await end();
    } catch (error) {
      await end(error instanceof Error ? error.message : "The tool program failed.");
    } finally {
      this.open.delete(abort);
    }
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const abort of this.open) abort.abort();
    await this.refreshing?.catch(() => undefined);
    await this.servers.close();
  }
}
