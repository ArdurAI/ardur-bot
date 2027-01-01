import type { AgentRunModel } from "@ardurbot/adapter-kit";
import type { RuntimePin } from "@ardurbot/contracts";
import { RuntimePinError } from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveModelKey } from "./executor.js";
import { requestedBotPin } from "./pin-resolution.js";
import { resolveRunModelPin } from "./run-model-pin.js";

const http = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }));
vi.mock("./undici-fetch.js", () => ({ dispatcherFetch: http.fetch }));
afterEach(() => vi.resetAllMocks());

function fixture(reasoning = true, supportsThinkingOff = true, loadedContext?: number) {
  let installed = true;
  let available = true;
  let secretPresent = true;
  http.fetch.mockImplementation(async (url) => {
    if (!available) throw new Error("fetch failed");
    const path = new URL(String(url)).pathname;
    if (path === "/api/tags")
      return Response.json({ models: installed ? [{ name: "qwen3:8b" }] : [] });
    if (path === "/api/show")
      return Response.json({
        capabilities: reasoning ? ["thinking", "completion"] : ["completion"],
        model_info: { "qwen3.context_length": 40960 },
        ...(supportsThinkingOff ? {} : { thinking: { values: [true] } }),
      });
    if (path === "/api/ps")
      return Response.json({
        models: loadedContext ? [{ name: "qwen3:8b", context_length: loadedContext }] : [],
      });
    if (path === "/api/generate") return Response.json({ done: true, done_reason: "load" });
    throw new Error("Inference must not run during pin resolution");
  });
  const credential = {
    id: "connection",
    provider: "ollama",
    secretId: "secret",
    defaultModel: "qwen3:8b",
  };
  const prisma = {
    userModelCredential: { findFirst: vi.fn(async () => credential) },
    spaceModelPreference: {
      findFirst: vi.fn(async () => ({ credential, modelId: "qwen3:8b", isDefault: true })),
    },
    secret: {
      findFirst: vi.fn(async () =>
        secretPresent ? { id: "secret", ciphertext: "encrypted" } : null,
      ),
    },
    space: { findUnique: vi.fn(async () => ({ allowedModelDestinations: { mode: "local" } })) },
  } as unknown as PrismaClient;
  const deps = {
    prisma,
    secretStore: {
      load: () => JSON.stringify({ kind: "openai_compatible", baseUrl: "http://127.0.0.1:11434" }),
    },
  } as unknown as Parameters<typeof resolveModelKey>[0];
  const pin: RuntimePin = {
    provider: "ollama",
    modelId: "qwen3:8b",
    effort: reasoning ? "low" : null,
    credentialId: "connection",
    revision: 1,
    runtimeKind: "pi",
  };
  return {
    pin,
    remove: () => {
      installed = false;
    },
    stop: () => {
      available = false;
    },
    removeSecret: () => {
      secretPresent = false;
    },
    prisma,
    key: (signal?: AbortSignal) =>
      resolveModelKey(
        deps,
        "user",
        "space",
        credential,
        "ollama",
        "qwen3:8b",
        undefined,
        pin,
        signal,
      ),
    input: {
      prisma,
      scope: { userId: "user", spaceId: "space" },
      scripted: false,
      bot: {},
      snapshot: pin,
      loadKey: async (
        _credential: unknown,
        requested: RuntimePin,
        selectDefaultEffort?: boolean,
      ): Promise<AgentRunModel> => {
        const { oauth: _oauth, ...key } = await resolveModelKey(
          deps,
          "user",
          "space",
          credential,
          "ollama",
          requested.modelId!,
          undefined,
          selectDefaultEffort ? undefined : requested,
        );
        return { provider: "ollama", id: requested.modelId!, ...key };
      },
    },
  };
}

describe("Ollama run pins", () => {
  it("resolves the selected connection without any environment model list", async () => {
    const { input, pin } = fixture();
    expect(await resolveRunModelPin(input)).toMatchObject({
      kind: "resolved",
      pin,
      provider: "ollama",
      id: "qwen3:8b",
      thinkingLevel: "low",
      baseUrl: "http://127.0.0.1:11434/v1",
      contextWindow: 40960,
    });
  });
  it("leaves a thinking model more room, because thinking is part of its answer", async () => {
    expect(await resolveRunModelPin(fixture().input)).toMatchObject({ maxTokens: 10_240 });
    expect(await resolveRunModelPin(fixture(false).input)).toMatchObject({ maxTokens: 4_096 });
  });
  it("works with the context the server really gives the model", async () => {
    expect(await resolveRunModelPin(fixture(true, true, 32768).input)).toMatchObject({
      kind: "resolved",
      contextWindow: 32768,
    });
  });
  it("explains a context that is too small for a bot instead of starting", async () => {
    expect(await resolveRunModelPin(fixture(true, true, 4096).input)).toMatchObject({
      kind: "problem",
      reason: expect.stringMatching(/only 4,096 tokens.*OLLAMA_CONTEXT_LENGTH=32768/),
    });
  });
  it("does not hold up other bots on the connection while a model loads, and stops the load", async () => {
    const f = fixture();
    const answer = http.fetch.getMockImplementation()!;
    let loads = 0;
    let loading!: () => void;
    const started = new Promise<void>((resolve) => {
      loading = resolve;
    });
    http.fetch.mockImplementation(async (url, init) => {
      if (!String(url).endsWith("/api/generate") || loads++ > 0) return answer(url, init);
      loading();
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    });
    const controller = new AbortController();
    const first = f.key(controller.signal);
    await started;
    expect(await f.key()).toMatchObject({ contextWindow: 40960 });
    const stop = new Error("stopped");
    controller.abort(stop);
    await expect(first).rejects.toBe(stop);
  });
  it("rechecks installed models and fails closed when a snapshotted model disappears", async () => {
    const f = fixture();
    expect(await resolveRunModelPin(f.input)).toHaveProperty("kind", "resolved");
    f.remove();
    expect(await resolveRunModelPin(f.input)).toMatchObject({
      kind: "problem",
      code: "pin-model-unknown",
      pin: f.pin,
      actions: ["change-pin"],
    });
    expect(
      http.fetch.mock.calls.every(([url]) => new URL(String(url)).hostname === "127.0.0.1"),
    ).toBe(true);
  });
  it("offers another try when the server is away", async () => {
    const f = fixture();
    const refused = Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
    http.fetch.mockRejectedValue(new TypeError("fetch failed", { cause: refused }));
    expect(await resolveRunModelPin(f.input)).toMatchObject({
      kind: "problem",
      reason: "Ollama is not running. Start it and try again.",
      actions: ["retry", "change-pin"],
    });
  });
  it("preserves not-applicable effort as null", async () => {
    const f = fixture(false);
    expect(await resolveRunModelPin(f.input)).toMatchObject({
      kind: "resolved",
      pin: { effort: null },
      thinkingLevel: "off",
    });
  });
  it("discovers default effort before creating a space-default run snapshot", async () => {
    for (const reasoning of [false, true]) {
      const f = fixture(reasoning);
      expect(await resolveRunModelPin({ ...f.input, snapshot: undefined })).toMatchObject({
        kind: "resolved",
        pin: { provider: "ollama", effort: reasoning ? "medium" : null },
      });
    }
  });
  it("rejects a stale effort when the model no longer supports thinking", async () => {
    const f = fixture(false);
    expect(
      await resolveRunModelPin({ ...f.input, snapshot: { ...f.pin, effort: "high" } }),
    ).toMatchObject({ kind: "problem", code: "pin-effort-unsupported" });
  });
  it("records an inherited space model with explicit thinking off as none", async () => {
    const f = fixture();
    expect(
      await resolveRunModelPin({ ...f.input, snapshot: undefined, bot: { thinkingLevel: "off" } }),
    ).toMatchObject({
      kind: "resolved",
      pin: { provider: "ollama", effort: "none" },
      thinkingLevel: "off",
    });
  });
  it("rejects thinking off when the selected reasoning model cannot disable it", async () => {
    const f = fixture(true, false);
    expect(
      await resolveRunModelPin({ ...f.input, snapshot: undefined, bot: { thinkingLevel: "off" } }),
    ).toMatchObject({ kind: "problem", code: "pin-effort-unsupported" });
  });
  it.each(["discovery", "missing secret"] as const)(
    "preserves the requested explicit-off pin after %s fails before a snapshot",
    async (failure) => {
      const f = fixture();
      const bot = {
        modelProvider: f.pin.provider,
        modelId: f.pin.modelId,
        modelCredentialId: f.pin.credentialId,
        thinkingLevel: "off",
        modelPinRevision: 7,
      };
      if (failure === "discovery") f.stop();
      else f.removeSecret();
      const result = await resolveRunModelPin({ ...f.input, snapshot: undefined, bot });
      expect(result.kind).toBe("problem");
      if (result.kind !== "problem") return;
      expect(result.pin).toEqual(requestedBotPin(bot));
      const message = new RuntimePinError(result).message;
      if (failure === "missing secret") expect(message).toContain("thinking off");
      expect(message).not.toContain("effort not applicable");
    },
  );
  it.each(["inherited", "explicit"] as const)(
    "admits a non-reasoning %s choice with thinking off",
    async (selection) => {
      const f = fixture(false);
      const bot =
        selection === "explicit"
          ? {
              modelProvider: "ollama",
              modelId: f.pin.modelId,
              modelCredentialId: f.pin.credentialId,
              thinkingLevel: "off",
            }
          : { thinkingLevel: "off" };
      expect(await resolveRunModelPin({ ...f.input, snapshot: undefined, bot })).toMatchObject({
        kind: "resolved",
        pin: { provider: "ollama", effort: null },
        thinkingLevel: "off",
      });
    },
  );
  it("snapshots the existing off storage value as Ollama none", () => {
    expect(
      requestedBotPin({ modelProvider: "ollama", modelId: "qwen3:8b", thinkingLevel: "off" })
        .effort,
    ).toBe("none");
  });
});
