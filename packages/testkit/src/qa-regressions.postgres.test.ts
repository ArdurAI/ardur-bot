import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AppBootstrap,
  Comparison,
  MemoryBundle,
  MemoryDocumentHead,
  RunActivityRow,
  ThreadSnapshot,
} from "@ardurbot/contracts";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { createApp } from "../../../apps/api/src/app.js";
import { sessionCookieHeader } from "./index.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
describe.skipIf(!enabled)("QA fixes through persisted RPCs", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let dataDir: string;
  let cookie: string;
  async function start() {
    const { createApp } = await import("../../../apps/api/src/app.js");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      realtimeDatabaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      authUrl: origin,
      webOrigin: origin,
      signupsEnabled: "true",
      encryptionKey: "offline-qa-fixture-encryption-key",
    });
  }
  function request(procedure: string, input: unknown, spaceId?: string, signal?: AbortSignal) {
    return handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        origin,
        cookie,
        ...(spaceId && { "x-ardurbot-space-id": spaceId }),
      },
      body: JSON.stringify({ json: input }),
    });
  }
  async function rpc<T>(procedure: string, input: unknown = {}, spaceId?: string): Promise<T> {
    const response = await request(procedure, input, spaceId);
    const body = (await response.json()) as { json: T };
    expect(response.status, `${procedure}: ${JSON.stringify(body)}`).toBe(200);
    return body.json;
  }
  const bot = (name: string, spaceId?: string) =>
    rpc<{ id: string }>(
      "bots/create",
      { name, title: "", description: "", instructions: "", notifyOnFinish: false },
      spaceId,
    );
  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "qa-regressions-"));
    await start();
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `qa-${randomUUID()}@example.test`,
        password: "offline-password-123",
        name: "QA fixture",
      }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
  });
  afterAll(async () => {
    await handles?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("still opens an event stream for an owned thread", async () => {
    const { id: botId } = await bot("Subscribed bot");
    const controller = new AbortController();
    const response = await request(
      "threads/subscribe",
      { botId, cursor: -1 },
      undefined,
      controller.signal,
    );
    controller.abort();
    await response.body?.cancel();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
  });

  it("returns the same not-found response for missing and out-of-space resources", async () => {
    const owned = await bot("Private bot");
    const other = await rpc<{ id: string }>("spaces/create", { name: "Other space" });
    const headers = { origin, cookie, "x-ardurbot-space-id": other.id };
    const missing = randomUUID();
    const expected = {
      json: { defined: false, code: "NOT_FOUND", status: 404, message: "Not Found" },
    };

    for (const botId of [owned.id, missing]) {
      const cases: Record<string, unknown> = {
        "bots/get": { botId },
        "threads/head": { botId },
        "threads/subscribe": { botId, cursor: -1 },
        "botSections/create": { botId, name: "Section" },
        "workspace/tasks": { botId },
        "ide/target": { botId, rootId: "root", computerId: "computer", generation: 0 },
        "terminal/available": { botId, computerId: "computer" },
        "aiConsent/status": { botId },
        "runtimes/availability": { botId, runtimeKind: "hermes" },
        "models/validatePin": {
          botId,
          provider: null,
          modelId: null,
          effort: null,
          credentialId: null,
        },
        "metrics/context": { botId },
        "briefs/list": { botId },
        "context/settings": { botId },
        "fleet/bot": { botId, moveAutomatically: false },
        "computer/takeover": { botId },
        "memory/remember": { botId, text: "Test", nonce: "test" },
        "routines/list": { botId },
        "scratchpad/list": { botId },
        "skills/list": { botId },
        "integrations/available": { botId },
        "mcp/assignments/list": { botId },
        "onboarding/start": { botId },
        "approvalRules/set": {
          botId,
          effect: "require_approval",
          matchKind: "tool",
          matchValue: "test",
        },
        "artifacts/list": { botId },
        "export/bot": { botId },
        "delegations/policy": { botId },
      };
      for (const [path, input] of Object.entries(cases)) {
        const response = await request(path, input, other.id);
        expect.soft(response.status, path).toBe(404);
        if (response.status === 404) expect.soft(await response.json(), path).toEqual(expected);
        else await response.body?.cancel();
      }
      const archive = await handles.app.request(
        `/api/exports/bot?spaceId=${other.id}&botId=${botId}`,
        {
          headers,
        },
      );
      expect.soft(archive.status).toBe(404);
      if (archive.status === 404)
        expect(await archive.json()).toEqual({ error: "Resource not found" });
    }
  });

  it.each([
    ["groups/get", { groupId: "missing" }],
    ["commands/list", { runId: "missing" }],
    ["customizationSkills/get", { id: "missing", kind: "file" }],
    ["developer/logs", { serverId: "missing" }],
    ["plugins/files", { previewId: "missing" }],
    ["localImport/credentials", { serverId: "missing", env: {}, headers: {} }],
    ["learning/proposal", { proposalId: "missing" }],
    ["agentSkills/get", { skillId: "missing" }],
    ["mcp/servers/remove", { id: "missing" }],
    ["connections/complete", { connectionId: "missing" }],
    [
      "externalConversations/updatePolicy",
      {
        externalConversationId: "missing",
        teamChatAmbientEnabled: null,
        teamChatRules: null,
        automatedSenderPolicies: {},
      },
    ],
    ["botComms/getPolicy", { groupId: "missing" }],
    ["goals/stop", { goalId: "missing" }],
    ["voice/prepare", { botId: "missing", text: "Test" }],
    ["fleet/details", { connectionId: "missing" }],
    ["computer/engine", { connectionId: "missing" }],
    ["comparisons/get", { id: "missing" }],
    ["delegations/accept", { id: "missing" }],
    ["delegations/cancel", { rootTaskId: "missing" }],
  ] as const)("returns a typed error for a missing resource in %s", async (path, input) => {
    const response = await request(path, input);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ json: { code: "NOT_FOUND" } });
  });

  const pairingMessage = "This pairing code is unavailable; start pairing again at home.";
  it.each([
    [
      "models/submitOAuthCode",
      { loginId: "missing", code: "test" },
      404,
      "NOT_FOUND",
      "Sign-in session not found. Start sign-in again.",
    ],
    [
      "runtimes/connectStatus",
      { loginId: "missing" },
      404,
      "NOT_FOUND",
      "Sign-in expired. Connect Codex again.",
    ],
    [
      "devices/rename",
      { id: "missing", deviceName: "Test" },
      403,
      "FORBIDDEN",
      "This device is no longer available.",
    ],
    ["pairing/confirm", { id: "missing", allow: false }, 401, "UNAUTHORIZED", pairingMessage],
    [
      "channelPairing/start",
      { installationId: "missing" },
      403,
      "FORBIDDEN",
      "Connect a chat bot in Settings first.",
    ],
  ] as const)("explains how to recover in %s", async (path, input, status, code, message) => {
    const response = await request(path, input);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ json: { defined: false, code, status, message } });
  });

  it.each(["/device/code", "/device/pair"])("keeps the pairing failure on %s", async (path) => {
    const response = await handles.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instanceId: "other",
        challenge: "unavailable",
        deviceName: "Phone",
        devicePublicKey: "fixture",
        presencePublicKey: "fixture",
        signature: "fixture",
      }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ message: pairingMessage });
  });

  const chat = { provider: "telegram", workspaceId: "telegram", botToken: "fixture" };
  async function connectedChat(name: string) {
    const { id: botId } = await bot(name);
    const other = await rpc<{ id: string }>("spaces/create", { name });
    const foreign = await bot(name, other.id);
    const accountId = randomUUID();
    const verify = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ ok: true, result: { id: accountId } }));
    onTestFinished(() => verify.mockRestore());
    const installation = await rpc<{ id: string }>("channelPairing/configure", { ...chat, botId });
    return { installationId: installation.id, foreign, other };
  }

  it("gives the same bot choice prompt for archived, foreign and missing bots", async () => {
    const { installationId, foreign } = await connectedChat("Connected bot");
    const archived = await bot("Archived chat bot");
    await rpc("bots/archive", { botId: archived.id });
    const message = "Choose an available bot.";
    for (const botId of [archived.id, foreign.id, "missing"]) {
      for (const [path, input] of [
        ["channelPairing/start", { installationId, botId }],
        ["channelPairing/configure", { ...chat, botId }],
      ] as const) {
        const response = await request(path, input);
        expect(response.status, path).toBe(403);
        expect(await response.json()).toEqual({
          json: { defined: false, code: "FORBIDDEN", status: 403, message },
        });
      }
    }
  });

  it("explains when the verified chat account is already connected elsewhere", async () => {
    const { foreign, other } = await connectedChat("Chat conflict");
    const response = await request(
      "channelPairing/configure",
      { ...chat, botId: foreign.id },
      other.id,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      json: {
        code: "FORBIDDEN",
        message: "This bot is already connected to another space or workspace.",
      },
    });
  });

  it("exports and accepts a bot's seeded memory after its first edit", async () => {
    const created = await bot("Memory fixture");
    const seed = await handles.prisma.memoryDocument.findFirstOrThrow({
      where: { botId: created.id },
    });
    expect(await handles.prisma.memoryRevision.count({ where: { documentId: seed.id } })).toBe(0);
    await rpc<MemoryDocumentHead>("memory/update", {
      documentId: seed.id,
      content: "Edited memory",
      expectedRevision: seed.revision,
    });
    const bundle = await rpc<MemoryBundle>("memory/export");
    expect(
      bundle.documents.find((doc) => doc.id === seed.id)?.revisions.map(({ content }) => content),
    ).toEqual([seed.content, "Edited memory"]);
    await rpc("memory/import", { bundle });
    const history = await rpc<{ items: unknown[] }>("memory/history", { documentId: seed.id });
    expect(history.items).toHaveLength(2);
  });

  it("resets a computer after releasing the caller's open-screen lease", async () => {
    const created = await bot("Computer fixture");
    await rpc("computer/boot", { botId: created.id });
    await rpc("computer/takeover", { botId: created.id });
    const before = await handles.prisma.bot.findUniqueOrThrow({
      where: { id: created.id },
      include: { computer: true },
    });
    expect(before.computer?.controlLeaseId).toBeTruthy();
    await rpc("computer/reset", { botId: created.id });
    const after = await handles.prisma.computer.findUniqueOrThrow({
      where: { id: before.computerId! },
    });
    expect(after.controlLeaseId).toBeNull();
    expect(after.maintenanceId).toBeNull();
  });

  it("reads comparison threads, bootstrap and Activity after an API restart", async () => {
    const first = await bot("Comparison first");
    const second = await bot("Comparison second");
    const comparison = await rpc<Comparison>("comparisons/create", {
      coordinatorBotId: first.id,
      participantBotIds: [first.id, second.id],
      text: "Compare a short answer.",
      clientNonce: randomUUID(),
    });
    expect(comparison.participants).toHaveLength(2);
    const persisted = await handles.prisma.run.findMany({
      where: { botId: { in: [first.id, second.id] } },
    });
    expect(persisted.map((run) => run.trigger)).toEqual(
      expect.arrayContaining(["comparison", "comparison-coordinator"]),
    );
    const ids = persisted.map((run) => run.id);
    await expect
      .poll(
        () =>
          handles.prisma.run.count({
            where: { id: { in: ids }, status: { notIn: ["completed", "failed", "cancelled"] } },
          }),
        { timeout: 10000 },
      )
      .toBe(0);
    const answered = await rpc<Comparison>("comparisons/get", { id: comparison.id });
    expect(answered.status).toBe("completed");
    for (const result of answered.results) expect(result.output).not.toBe("");
    // Hold the persisted fixture at an approval boundary so restart cannot finish it
    // before both thread readers exercise their run validators.
    await handles.prisma.run.updateMany({
      where: { id: { in: ids } },
      data: { status: "waiting_input", completedAt: null },
    });
    await handles.stop();
    await start();
    for (const botId of [first.id, second.id]) {
      const thread = await rpc<ThreadSnapshot>("threads/get", { botId });
      expect(thread.botId).toBe(botId);
      expect(thread.run?.trigger).toMatch(/^comparison/);
      const bootstrap = await rpc<AppBootstrap>("bootstrap", { botId });
      expect(bootstrap.thread?.botId).toBe(botId);
    }
    const active = await rpc<{ runs: RunActivityRow[] }>("runs/list", { filter: "active" });
    const recent = await rpc<{ runs: RunActivityRow[] }>("runs/list", { filter: "recent" });
    expect(
      [...active.runs, ...recent.runs].some((run) => run.trigger.startsWith("comparison")),
    ).toBe(true);
    await handles.prisma.run.updateMany({
      where: { id: { in: ids } },
      data: { status: "cancelled", completedAt: new Date() },
    });
  });

  it("records actual routine Test run attempts with outcome and time", async () => {
    const created = await bot("Routine fixture");
    const routine = await rpc<{ id: string }>("routines/create", {
      botId: created.id,
      name: "Routine fixture",
      prompt: "Say hello.",
      crons: ["0 9 * * *"],
      timezone: "UTC",
      active: false,
    });
    expect(await rpc("routines/history", { routineId: routine.id })).toEqual([]);
    const run = await rpc<{ runId: string }>("routines/testRun", {
      routineId: routine.id,
      clientNonce: randomUUID(),
    });
    await expect
      .poll(
        async () =>
          (await handles.prisma.run.findUniqueOrThrow({ where: { id: run.runId } })).completedAt,
        { timeout: 10000 },
      )
      .not.toBeNull();
    const stored = await handles.prisma.run.findUniqueOrThrow({ where: { id: run.runId } });
    expect(await rpc("routines/history", { routineId: routine.id })).toEqual([
      {
        id: run.runId,
        status: stored.status,
        createdAt: stored.createdAt.toISOString(),
        completedAt: stored.completedAt!.toISOString(),
      },
    ]);
  });
});
