import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ComputerRef, TerminalContext, TerminalProvider } from "@ardurbot/adapter-kit";
import type { Actor } from "@ardurbot/contracts";
import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  parseTerminalControl,
  TERMINAL_ENDED,
  TERMINAL_GRACE_MS,
  TERMINAL_REPLAY_BYTES,
  TERMINAL_REPLAY_VERSION,
  TERMINAL_SESSION_LIMIT,
  TERMINAL_WINDOW_BYTES,
} from "@ardurbot/contracts";
import { IsolationError } from "@ardurbot/db";

/** How often access is checked, and how soon an unfinished close is tried again. */
const CHECK_MS = 1_000;
const CLOSE_AGAIN_MS = 5_000;
/** Checks without an answer after which the connection is cut. The program stays longer. */
const CUT_AFTER = 3;

export type TerminalGrant = {
  actor: Actor;
  botId: string;
  computerId: string;
  computerGeneration: number;
  authSessionId: string;
  releaseOnDisconnect?: boolean;
  computer: ComputerRef;
  context: TerminalContext;
};
export type TerminalAuditType =
  | "requested"
  | "opened"
  | "denied"
  | "reconnected"
  | "revoked"
  | "closed";
export interface TerminalSocket {
  send(data: string | Uint8Array): Promise<void>;
  close(): void;
}
type Entry = {
  id: string;
  grant: TerminalGrant;
  origin: string;
  output: Array<{ seq: number; bytes: Uint8Array; cols: number; rows: number }>;
  cols: number;
  rows: number;
  version: 1 | 2;
  replaying: boolean;
  ready: boolean;
  retained: number;
  seq: number;
  ack: number;
  sent: number;
  highestSent: number;
  input: number;
  socket?: TerminalSocket;
  closed: boolean;
  wake?: () => void;
  grace?: ReturnType<typeof setTimeout>;
  monitor?: ReturnType<typeof setInterval>;
  monitoring?: boolean;
  pumping: boolean;
  attachments: number;
  writing?: Promise<void>;
  resize?: ReturnType<typeof setTimeout>;
  resizing?: Promise<void>;
  cleanup?: Promise<void>;
  closeAgain?: ReturnType<typeof setTimeout>;
  /** Why it was closed first, and why access ended, if it did. */
  ending?: { reason: string; revoked?: string };
  /** Steps of the close that are done, so that trying again does not repeat them. */
  done: Set<string>;
  /** Checks in a row without an answer about the access. */
  unconfirmed: number;
};
type Ticket = { session: Entry; expires: number };
export interface TerminalGatewayDeps {
  provider: TerminalProvider;
  /** Throws an IsolationError when access ended. Any other error says nothing about it. */
  authorize(grant: TerminalGrant): Promise<void>;
  audit(
    type: TerminalAuditType,
    grant: TerminalGrant,
    sessionId: string,
    reason: string,
  ): Promise<void>;
  now?: () => number;
  disconnected?(grant: TerminalGrant): Promise<void>;
}

/** All retained bytes are volatile. Audits contain references and fixed reasons only. */
export class TerminalGateway {
  readonly sessions = new Map<string, Entry>();
  private tickets = new Map<string, Ticket>();
  private admissions = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  constructor(private readonly deps: TerminalGatewayDeps) {
    this.now = deps.now ?? Date.now;
  }
  async request(grant: TerminalGrant, origin: string, sessionId?: string) {
    const previous = this.admissions.get(grant.computerId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.admit(grant, origin, sessionId));
    this.admissions.set(grant.computerId, next);
    try {
      return await next;
    } finally {
      if (this.admissions.get(grant.computerId) === next) this.admissions.delete(grant.computerId);
    }
  }
  private async admit(grant: TerminalGrant, origin: string, sessionId?: string) {
    await this.deps.audit("requested", grant, sessionId ?? "", "human-request");
    try {
      await this.deps.authorize(grant);
      if (sessionId) {
        const s = this.sessions.get(sessionId);
        if (!s || s.closed || s.origin !== origin || !sameGrant(s.grant, grant))
          throw new Error(TERMINAL_ENDED);
        return this.issue(s);
      }
      const siblings = [...this.sessions.values()].filter(
        (s) => s.grant.computerId === grant.computerId,
      );
      if (
        siblings.length >= TERMINAL_SESSION_LIMIT ||
        siblings.some((s) => s.closed || s.origin !== origin || !sameGrant(s.grant, grant))
      )
        throw new Error(TERMINAL_ENDED);
      const opened = await this.deps.provider.open(
        grant.computer,
        { cols: 80, rows: 24, shellProfileId: "default" },
        grant.context,
      );
      if (opened.generation !== grant.context.generation) {
        await this.deps.provider.close(opened.id, "stale-generation");
        throw new Error(TERMINAL_ENDED);
      }
      try {
        await this.deps.authorize(grant);
      } catch (error) {
        await this.deps.provider.close(opened.id, "revoked-during-open");
        throw error;
      }
      const s: Entry = {
        id: opened.id,
        grant,
        origin,
        output: [],
        cols: 80,
        rows: 24,
        version: 1,
        replaying: false,
        ready: false,
        retained: 0,
        seq: 0,
        ack: 0,
        sent: 0,
        highestSent: 0,
        input: 0,
        closed: false,
        pumping: false,
        attachments: 0,
        done: new Set(),
        unconfirmed: 0,
      };
      if (siblings.some((sibling) => sibling.grant.releaseOnDisconnect))
        s.grant.releaseOnDisconnect = true;
      this.sessions.set(s.id, s);
      try {
        await this.deps.audit("opened", grant, s.id, "human-control");
      } catch (error) {
        await this.close(s, "audit-failed");
        throw error;
      }
      this.armGrace(s);
      s.monitor = setInterval(() => {
        if (s.closed) return;
        // Counts checks, not time: after the computer slept, access is asked for first.
        if (s.unconfirmed >= TERMINAL_GRACE_MS / CHECK_MS) {
          void this.close(s, "revoked", true).catch(() => {});
          return;
        }
        if (s.unconfirmed >= CUT_AFTER) s.socket?.close();
        s.unconfirmed += 1;
        if (s.monitoring) return;
        s.monitoring = true;
        void this.validate(s)
          .catch(() => {})
          .finally(() => {
            s.monitoring = false;
          });
      }, CHECK_MS);
      s.monitor.unref?.();
      void this.collect(s);
      return this.issue(s);
    } catch (error) {
      await this.deps.audit("denied", grant, sessionId ?? "", "authorization-or-session");
      // The session may still be there: only say that it ended when that is known.
      if (sessionId && !isRefusal(error)) throw error;
      throw new Error(TERMINAL_ENDED);
    }
  }
  private issue(s: Entry) {
    for (const [key, value] of this.tickets)
      if (value.expires <= this.now() || value.session === s) this.tickets.delete(key);
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(hash(ticket), {
      session: s,
      expires: Math.min(this.now() + 15_000, s.grant.context.expiresAt),
    });
    return { sessionId: s.id, ticket, path: "/api/terminal/socket" };
  }
  async attach(
    ticket: string,
    origin: string,
    ack: number,
    socket: TerminalSocket,
    replay?: { version: 2; reset: boolean },
  ) {
    const key = hash(ticket),
      found = this.tickets.get(key);
    this.tickets.delete(key);
    if (!found || found.expires <= this.now() || found.session.origin !== origin)
      throw new Error(TERMINAL_ENDED);
    const s = found.session;
    await this.validate(s);
    if (s.socket) throw new Error("Terminal already attached.");
    const reset = replay?.version === TERMINAL_REPLAY_VERSION && replay.reset === true;
    if (reset && ack !== 0) throw new Error(TERMINAL_ENDED);
    if (reset) ack = s.output[0]?.seq ? s.output[0].seq - 1 : s.seq;
    if (
      !Number.isSafeInteger(ack) ||
      (!reset && ack < s.ack) ||
      ack > s.highestSent ||
      (s.output.length && ack < s.output[0]!.seq - 1)
    ) {
      await this.close(s, "replay-gap");
      throw new Error(TERMINAL_ENDED);
    }
    await s.writing;
    if (s.closed || s.socket) throw new Error(TERMINAL_ENDED);
    // Reserve the writable attachment before the audit await.
    s.socket = socket;
    s.ready = false;
    clearTimeout(s.grace);
    if (s.attachments++) {
      try {
        await this.deps.audit("reconnected", s.grant, s.id, "new-ticket");
      } catch (error) {
        // No connection without its record. The program stays for the next try.
        if (!s.closed && s.socket === socket) {
          s.socket = undefined;
          this.armGrace(s);
        }
        throw error;
      }
    }
    s.ack = ack;
    s.sent = ack;
    s.version = replay?.version === 2 ? 2 : 1;
    s.replaying = s.version === 2;
    const first = s.output.find((record) => record.seq > ack);
    try {
      await socket.send(
        JSON.stringify({
          type: "ready",
          inputSeq: s.input,
          ...(s.version === 2
            ? {
                version: 2,
                reset,
                from: ack + 1,
                cols: first?.cols ?? s.cols,
                rows: first?.rows ?? s.rows,
                truncated: reset && ack > 0,
              }
            : {}),
        }),
      );
    } catch {
      if (s.socket === socket) {
        s.socket = undefined;
        this.armGrace(s);
      }
      socket.close();
      throw new Error(TERMINAL_ENDED);
    }
    if (s.closed || s.socket !== socket) throw new Error(TERMINAL_ENDED);
    s.ready = true;
    s.wake?.();
    void this.flush(s);
    return {
      receive: async (data: string | Uint8Array) => {
        if (s.socket !== socket) throw new Error(TERMINAL_ENDED);
        await this.validate(s);
        if (s.socket !== socket) throw new Error(TERMINAL_ENDED);
        if (typeof data !== "string") {
          const frame = decodeTerminalFrame(data);
          if (frame.seq !== s.input + 1) throw new Error("Duplicate terminal input.");
          // Reserve before awaiting the provider: uncertain writes are never retried.
          s.input = frame.seq;
          s.writing = this.deps.provider.write(s.id, frame.bytes);
          await s.writing;
          return;
        }
        const frame = parseTerminalControl(data);
        if (frame.type === "ack") {
          if (frame.seq < s.ack || frame.seq > s.sent) throw new Error("Invalid acknowledgement.");
          s.ack = frame.seq;
          s.wake?.();
          void this.flush(s);
        } else if (frame.type === "resize") {
          clearTimeout(s.resize);
          s.resize = setTimeout(() => {
            s.resizing = (s.resizing ?? Promise.resolve())
              .then(() => this.validate(s))
              .then(
                async () => {
                  try {
                    await this.deps.provider.resize(s.id, frame.cols, frame.rows);
                    s.cols = frame.cols;
                    s.rows = frame.rows;
                  } catch {
                    await this.close(s, "resize-failed").catch(() => {});
                  }
                },
                // The page connects again and sends its size then.
                () => socket.close(),
              );
          }, 50);
        } else if (frame.type === "close") await this.close(s, "human-closed");
        else await socket.send(JSON.stringify({ type: "pong" }));
      },
      detach: () => {
        if (s.socket !== socket || s.closed) return;
        s.socket = undefined;
        s.ready = false;
        this.armGrace(s);
        s.wake?.();
      },
    };
  }
  private async validate(s: Entry) {
    if (s.closed) throw new Error(TERMINAL_ENDED);
    try {
      if (s.grant.context.expiresAt <= this.now()) throw new IsolationError();
      await this.deps.authorize(s.grant);
      s.unconfirmed = 0;
    } catch (error) {
      // Without an answer nothing passes, but the program stays until the monitor gives up.
      if (!isRefusal(error)) throw error;
      await this.close(s, "revoked", true);
      throw new Error(TERMINAL_ENDED);
    }
    if (s.closed) throw new Error(TERMINAL_ENDED);
  }
  private armGrace(s: Entry) {
    clearTimeout(s.grace);
    s.grace = setTimeout(
      () => {
        void this.close(s, "disconnected").catch(() => {});
      },
      Math.max(0, Math.min(TERMINAL_GRACE_MS, s.grant.context.expiresAt - this.now())),
    );
    s.grace.unref?.();
  }
  private outstanding(s: Entry) {
    return s.output.filter((f) => f.seq > s.ack).reduce((n, f) => n + f.bytes.length, 0);
  }
  private async collect(s: Entry) {
    try {
      const source = this.deps.provider.output(s.id)[Symbol.asyncIterator]();
      while (!s.closed) {
        // Pull only while there is space for another maximum-size frame.
        while (!s.closed && this.outstanding(s) > TERMINAL_WINDOW_BYTES - 64 * 1024)
          await new Promise<void>((resolve) => {
            s.wake = resolve;
          });
        if (s.closed) break;
        const next = await source.next();
        if (next.done || s.closed) break;
        const frame = next.value;
        if (frame.seq !== s.seq + 1 || !frame.bytes.length || frame.bytes.length > 64 * 1024)
          throw new Error("Invalid output sequence.");
        s.seq = frame.seq;
        s.output.push({ seq: frame.seq, bytes: frame.bytes.slice(), cols: s.cols, rows: s.rows });
        s.retained += frame.bytes.length;
        while (s.retained > TERMINAL_REPLAY_BYTES) {
          const first = s.output.shift()!;
          if (first.seq > s.ack) throw new Error("Replay overflow.");
          s.retained -= first.bytes.length;
        }
        await this.flush(s);
      }
      if (!s.closed) await this.close(s, "process-exited");
    } catch {
      if (!s.closed) await this.close(s, "process-ended").catch(() => {});
    }
  }
  private async flush(s: Entry) {
    if (s.pumping || !s.socket || !s.ready || s.closed) return;
    s.pumping = true;
    let sending: TerminalSocket | undefined;
    try {
      while (s.socket && s.ready && !s.closed) {
        const frame = s.output.find((f) => f.seq > s.sent);
        if (!frame) break;
        const socket: TerminalSocket = s.socket;
        sending = socket;
        if (s.version === 2) {
          await socket.send(
            JSON.stringify({
              type: "replay-size",
              version: 2,
              seq: frame.seq,
              cols: frame.cols,
              rows: frame.rows,
            }),
          );
        }
        if (s.socket !== socket) continue;
        s.sent = frame.seq;
        s.highestSent = Math.max(s.highestSent, frame.seq);
        await socket.send(encodeTerminalFrame(frame.seq, frame.bytes));
      }
      const socket = s.socket;
      if (socket && s.ready && !s.closed && s.replaying) {
        sending = socket;
        s.replaying = false;
        await socket.send(JSON.stringify({ type: "replay-end", version: 2, seq: s.sent }));
      }
    } catch {
      if (s.socket === sending) {
        s.socket?.close();
        s.socket = undefined;
        this.armGrace(s);
      }
    } finally {
      s.pumping = false;
      if (sending && s.socket && s.socket !== sending) void this.flush(s);
    }
  }
  async close(s: Entry, reason: string, revoked = false): Promise<void> {
    s.closed = true;
    // Closing again, by a retry or by a person, must not change what the records say.
    s.ending ??= { reason };
    if (revoked) s.ending.revoked ??= reason;
    const ending = s.ending;
    s.wake?.();
    clearTimeout(s.grace);
    clearTimeout(s.resize);
    clearInterval(s.monitor);
    clearTimeout(s.closeAgain);
    s.socket?.close();
    s.socket = undefined;
    for (const [key, value] of this.tickets) if (value.session === s) this.tickets.delete(key);
    if (s.cleanup) return s.cleanup;
    const once = async (step: string, work: () => Promise<unknown>) => {
      if (s.done.has(step)) return;
      await work();
      s.done.add(step);
    };
    s.cleanup = (async () => {
      // The program ends even when its record has to wait for the database.
      const steps = await Promise.allSettled([
        ending.revoked &&
          once("revoked", () => this.deps.audit("revoked", s.grant, s.id, ending.revoked!)),
        once("process", () => this.deps.provider.close(s.id, ending.reason)),
      ]);
      for (const step of steps) if (step.status === "rejected") throw step.reason;
      await once("closed", () => this.deps.audit("closed", s.grant, s.id, ending.reason));
      s.output = [];
      s.retained = 0;
      const remaining = [...this.sessions.values()].filter(
        (other) => other.id !== s.id && sameGrant(other.grant, s.grant),
      );
      if (s.grant.releaseOnDisconnect) {
        for (const other of remaining) other.grant.releaseOnDisconnect = true;
        if (!remaining.length && ending.reason === "disconnected")
          await this.deps.disconnected?.(s.grant);
      }
      this.sessions.delete(s.id);
    })();
    try {
      await s.cleanup;
    } catch (error) {
      s.cleanup = undefined;
      // A session that stays half closed would keep this computer from opening a new terminal.
      clearTimeout(s.closeAgain);
      s.closeAgain = setTimeout(() => {
        void this.close(s, ending.reason).catch(() => {});
      }, CLOSE_AGAIN_MS);
      s.closeAgain.unref?.();
      throw error;
    }
  }
  async closeOwned(actor: Actor, botId: string, computerId: string, sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (
      s.grant.actor.userId !== actor.userId ||
      s.grant.actor.spaceId !== actor.spaceId ||
      s.grant.botId !== botId ||
      s.grant.computerId !== computerId
    )
      throw new Error(TERMINAL_ENDED);
    await this.close(s, "human-closed");
  }
  async revokeUser(userId: string) {
    await Promise.all(
      [...this.sessions.values()]
        .filter((s) => s.grant.actor.userId === userId)
        .map((s) => this.close(s, "logout", true)),
    );
  }
  async stop() {
    await Promise.all(
      [...this.sessions.values()].map((s) => this.close(s, "server-stopped", true)),
    );
  }
}
function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function isRefusal(error: unknown) {
  return (
    error instanceof IsolationError || (error instanceof Error && error.message === TERMINAL_ENDED)
  );
}
function sameGrant(a: TerminalGrant, b: TerminalGrant) {
  return (
    a.actor.userId === b.actor.userId &&
    a.actor.spaceId === b.actor.spaceId &&
    a.botId === b.botId &&
    a.computerId === b.computerId &&
    a.computerGeneration === b.computerGeneration &&
    a.authSessionId === b.authSessionId &&
    a.context.leaseId === b.context.leaseId &&
    a.context.fence === b.context.fence &&
    a.context.generation === b.context.generation &&
    a.context.workingRoot === b.context.workingRoot &&
    a.context.userId === b.context.userId
  );
}
export const terminalRequestReference = () => randomUUID();
