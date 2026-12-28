import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EncryptedSecretStore } from "@ardurbot/adapters";
import type { BotSecretDestination } from "@ardurbot/contracts";
import { createSpaceForMember } from "@ardurbot/db";
import { createLogger, createTestSink } from "@ardurbot/logging";
import { sessionCookieHeader } from "@ardurbot/testkit";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppHandles } from "./app.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const headers = { "content-type": "application/json", origin: "http://127.0.0.1:5173" };
const destination = {
  name: "example_api",
  origin: "https://api.example.test",
  auth: { type: "header", name: "X-Api-Key" },
} satisfies BotSecretDestination;
const marker = "private-answer-fixture";
const invalidHeader = "Credential cannot be used with this authentication method";

function failure(status: number, code: string, message: string) {
  return { status, body: { json: { code, message } } };
}

const stale = failure(409, "CONFLICT", "This prompt is no longer awaiting an answer");
const unexpected = failure(500, "INTERNAL_SERVER_ERROR", "Internal server error");

describe.skipIf(!enabled)("threads/answer errors", () => {
  let handles: AppHandles;
  let dataDir: string;
  let cookie: string;
  let owner: { userId: string; spaceId: string };
  const sink = createTestSink();

  async function signup() {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Fixture",
        email: `${randomUUID()}@example.test`,
        password: "offline-test-password",
      }),
    });
    expect(response.ok).toBe(true);
    return sessionCookieHeader(response);
  }

  beforeAll(async () => {
    const { createApp } = await import("./app.js");
    dataDir = await mkdtemp(join(tmpdir(), "threads-answer-"));
    handles = await createApp({
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      webOrigin: headers.origin,
      authUrl: headers.origin,
      logger: createLogger({ service: "ardurbot-api", sinks: [sink] }),
    });
    cookie = await signup();
    const me = await handles.app.request("/rpc/me", {
      method: "POST",
      headers: { ...headers, cookie },
      body: JSON.stringify({ json: {} }),
    });
    expect(me.ok).toBe(true);
    const { userId, spaceId } = (await me.json()).json;
    owner = { userId, spaceId };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    expect(JSON.stringify(sink.events.splice(0))).not.toContain(marker);
  });
  afterAll(async () => {
    await handles?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  async function card(
    credential: BotSecretDestination | null = destination,
    spaceId = owner.spaceId,
  ) {
    const { prisma } = handles;
    const member = { userId: owner.userId, spaceId };
    const bot = await prisma.bot.create({
      data: { ...member, name: "Fixture", color: "ink", thread: { create: member } },
      include: { thread: true },
    });
    const scope = { ...member, botId: bot.id, threadId: bot.thread!.id };
    const task = await prisma.task.create({
      data: { ...scope, prompt: "Save a credential", status: "waiting_input" },
    });
    const run = await prisma.run.create({
      data: { ...scope, taskId: task.id, trigger: "user", status: "waiting_input" },
    });
    const ask = { kind: "ask", text: "Key", input: "secret", status: "pending" };
    const message = await prisma.message.create({
      data: {
        threadId: scope.threadId,
        runId: run.id,
        seq: 1,
        role: "bot",
        blocks: [credential ? { ...ask, credential } : ask],
      },
    });
    return { botId: bot.id, runId: run.id, messageId: message.id };
  }

  async function answer(input: object, session = cookie) {
    const start = sink.events.length;
    const response = await handles.app.request("/rpc/threads/answer", {
      method: "POST",
      headers: { ...headers, cookie: session },
      body: JSON.stringify({ json: { answer: marker, ...input } }),
    });
    const body = await response.text();
    expect(body).not.toContain(marker);
    const logged = sink.events
      .slice(start)
      .some((event) => event.message === "rpc threads/answer failed");
    expect(logged).toBe(response.status === 500);
    return { status: response.status, body: JSON.parse(body) };
  }

  it("keeps validation, session and stale-card failures distinct", async () => {
    const target = await card();
    expect(await answer({ ...target, answer: "" })).toMatchObject(
      failure(400, "BAD_REQUEST", "Input validation failed"),
    );
    expect(await answer(target, "")).toMatchObject(failure(401, "UNAUTHORIZED", "Unauthorized"));
    expect(await answer({ ...target, messageId: "missing" })).toMatchObject(stale);
  });

  it("cannot distinguish another space's bot or another user's bot from a missing bot", async () => {
    const target = await card();
    const other = await createSpaceForMember(handles.prisma, {
      currentSpaceId: owner.spaceId,
      userId: owner.userId,
      name: "Other",
    });
    const missing = await answer({ ...target, botId: "missing" });
    const foreign = await card(destination, other.id);
    expect(await answer(foreign)).toEqual(missing);
    expect(await answer(target, await signup())).toEqual(missing);
    expect(await answer({ ...target, threadId: "missing" })).toEqual(missing);
    expect(await answer({ ...target, botId: undefined, groupId: "missing" })).toEqual(missing);
    expect(missing).toMatchObject(failure(404, "NOT_FOUND", "Not Found"));
  });

  it("treats a stored card with a disallowed header name as stale", async () => {
    const target = await card({ ...destination, auth: { type: "header", name: "Host" } });
    expect(await answer(target)).toMatchObject(stale);
  });

  it.each([
    ["overlong", marker.padEnd(16_385, "x"), "Invalid credential length"],
    ["invalid header", `${marker}\r\nnext`, invalidHeader],
    ["normalized header", `${marker} `, invalidHeader],
  ])("rejects %s input without exposing it or consuming the card", async (_, value, message) => {
    const target = await card();
    expect(await answer({ ...target, answer: value })).toMatchObject(
      failure(400, "BAD_REQUEST", message),
    );
    const run = await handles.prisma.run.findUniqueOrThrow({ where: { id: target.runId } });
    expect(run.status).toBe("waiting_input");
    expect(await handles.prisma.botSecret.count({ where: { botId: target.botId } })).toBe(0);
  });

  function stored(botId: string) {
    return { ...owner, botId, ...destination, id: randomUUID(), ciphertext: "unused" };
  }

  it("rejects a destination changed while the card was pending", async () => {
    const target = await card();
    await handles.prisma.botSecret.create({
      data: { ...stored(target.botId), origin: "https://other.example.test" },
    });
    expect(await answer(target)).toMatchObject(
      failure(409, "CONFLICT", "Remove the existing credential before changing its destination"),
    );
  });

  it("rejects a new credential at the per-bot limit", async () => {
    const target = await card();
    await handles.prisma.botSecret.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({ ...stored(target.botId), name: `key_${i}` })),
    });
    expect(await answer(target)).toMatchObject(
      failure(400, "BAD_REQUEST", "Credential limit reached"),
    );
  });

  it("does not blame the caller for malformed destination metadata in storage", async () => {
    const target = await card();
    await handles.prisma.botSecret.create({
      data: { ...stored(target.botId), auth: { type: "header", name: "Host" } },
    });
    expect(await answer(target)).toMatchObject(unexpected);
  });

  it.each([destination, null])(
    "keeps a store failure opaque even if its message matches a known error (%#)",
    async (credential) => {
      const target = await card(credential);
      vi.spyOn(EncryptedSecretStore.prototype, "put").mockRejectedValueOnce(
        new Error("Invalid credential length"),
      );
      expect(await answer(target)).toMatchObject(unexpected);
    },
  );

  it("keeps a failed transaction opaque", async () => {
    const target = await card();
    vi.spyOn(handles.prisma, "$transaction").mockRejectedValueOnce(
      new Error("Database unavailable"),
    );
    expect(await answer(target)).toMatchObject(unexpected);
  });
});
