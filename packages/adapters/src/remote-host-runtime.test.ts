import { createHash } from "node:crypto";
import type { AgentRunRequest, AgentUsage } from "@ardurbot/adapter-kit";
import { RuntimePinError, runtimePinProblem } from "@ardurbot/contracts";
import type { HostFrame, HostOperation } from "@ardurbot/contracts/host-bridge";
import { HermesRuntimeConfigV2Schema } from "@ardurbot/contracts/runtime-config";
import { effectiveRuntimeConfigHash } from "@ardurbot/core/node/runtime-config-hash";
import type { HostClient } from "@ardurbot/host-runtime/host-client";
import {
  compileHermesRuntimeConfig,
  validateCompiledHermesProfile,
} from "@ardurbot/host-runtime/runtimes/hermes-config";
import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import profileFixture from "../../host-runtime/python/tests/valid_profile.json" with {
  type: "json",
};
import { approvalPausedToolResult } from "./approval-effect.js";
import type { BrokerScope } from "./hermes-provider-broker.js";
import {
  HermesProviderBroker,
  summaryOperationHash,
  summaryOperationManifest,
} from "./hermes-provider-broker.js";
import { RemoteHostRuntime } from "./remote-host-runtime.js";
import { accountRuntimeUsage } from "./runtime-usage.js";

const request = (): AgentRunRequest => ({
  botId: "bot",
  threadId: "thread",
  runId: "run",
  prompt: "hello",
  instructions: "",
  history: [],
  nativeCwd: "host:computer",
  model: {
    provider: "anthropic",
    id: "claude-opus-4-6",
    thinkingLevel: "low",
    runtimePin: {
      runtimeKind: "claude-code",
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      effort: "low",
      revision: 1,
      credentialId: "credential",
    },
  },
  tools: [
    {
      name: "write_file",
      description: "Write",
      inputSchema: { type: "object" },
      route: { connectorId: "connector", toolName: "write" },
    },
  ],
});
type Callback = NonNullable<Parameters<HostClient["request"]>[2]>;
function frame(method: Extract<HostFrame, { type: "callback" }>["method"], args: unknown[]) {
  return { v: 1, type: "callback", id: "request", callId: "call", method, args } as const;
}
function runtime(invoke: (callback: Callback, operation: HostOperation) => Promise<void>) {
  return new RemoteHostRuntime(
    {
      request: async function* (operation: HostOperation, _context: unknown, callback: Callback) {
        await invoke(callback, operation);
        yield {
          v: 1,
          type: "stream",
          id: "request",
          seq: 0,
          channel: "event",
          data: { type: "done" },
        };
      },
    } as unknown as HostClient,
    "claude-code",
  );
}
async function collect(source: ReturnType<RemoteHostRuntime["run"]>) {
  const events = [];
  for await (const event of source) events.push(event);
  return events;
}
describe("worker-owned remote runtime callbacks", () => {
  it("sends a complete v2 envelope only to a matching host profile", async () => {
    const generation = crypto.randomUUID();
    const requestHost = vi.fn(async function* (operation: HostOperation) {
      expect(operation).toMatchObject({
        op: "runtime.turn",
        request: {
          executionEnvelope: profileFixture,
          model: { runtimePin: { runtimeKind: "hermes" } },
        },
      });
      yield {
        v: 1,
        type: "stream",
        id: "request",
        seq: 0,
        channel: "event",
        data: { type: "done" },
      } as const;
    });
    const remote = new RemoteHostRuntime(
      {
        health: async () => ({
          generation,
          capabilities: {
            providerRelay: 1,
            hermesConfigurationProfile: "hermes-ardur-v2",
            hermesLauncherGeneration: 1,
          },
        }),
        request: requestHost,
      } as unknown as HostClient,
      "hermes",
      async (_run, _context, fence) => ({
        broker: {
          grant: { id: crypto.randomUUID(), token: "a".repeat(43), expiresAt: Date.now() + 60000 },
          revoke: vi.fn(),
        } as unknown as HermesProviderBroker,
        scope: {
          runId: "run",
          botId: "bot",
          userId: "owner",
          spaceId: "space",
          operationId: fence.operationId,
          leaseOwner: "worker",
          leaseFence: 1,
          hostGeneration: createHash("sha256").update(generation).digest().readUIntBE(0, 6),
          configurationHash: profileFixture.effectiveRuntimeConfigHash,
          pin: {
            credentialId: "credential",
            provider: "fixture",
            modelId: "fixture-model",
            effort: "high",
          },
        },
      }),
    );
    const base = request();
    const run = {
      ...base,
      model: {
        ...base.model,
        provider: "fixture",
        id: "fixture-model",
        thinkingLevel: "high" as const,
        runtimePin: {
          runtimeKind: "hermes" as const,
          provider: "fixture",
          modelId: "fixture-model",
          effort: "high",
          credentialId: "credential",
          revision: 1,
          runtimeConfig: profileFixture.runtimeConfig,
          runtimeConfigHash: profileFixture.runtimeConfigHash,
          effectiveRuntimeConfig: profileFixture.effectiveRuntimeConfig,
          effectiveRuntimeConfigHash: profileFixture.effectiveRuntimeConfigHash,
        },
      },
    } as AgentRunRequest;
    expect(await collect(remote.run(run, { userId: "owner", spaceId: "space" }))).toEqual([
      { type: "done" },
    ]);
    expect(requestHost).toHaveBeenCalledOnce();
  });
  it("rejects a summary broker scoped to the root hash", async () => {
    const generation = crypto.randomUUID();
    const revoke = vi.fn();
    const requestHost = vi.fn();
    const remote = new RemoteHostRuntime(
      {
        health: async () => ({
          generation,
          capabilities: {
            providerRelay: 1,
            hermesConfigurationProfile: "hermes-ardur-v2",
            hermesLauncherGeneration: 1,
          },
        }),
        request: requestHost,
      } as unknown as HostClient,
      "hermes",
      async (_run, _context, fence) => ({
        broker: {
          grant: { id: crypto.randomUUID(), token: "a".repeat(43), expiresAt: Date.now() + 60000 },
          revoke,
        } as unknown as HermesProviderBroker,
        scope: {
          runId: "summary",
          botId: "bot",
          userId: "owner",
          spaceId: "space",
          operationId: fence.operationId,
          leaseOwner: "worker",
          leaseFence: 1,
          hostGeneration: createHash("sha256").update(generation).digest().readUIntBE(0, 6),
          configurationHash: profileFixture.effectiveRuntimeConfigHash,
          pin: {
            credentialId: "credential",
            provider: "fixture",
            modelId: "fixture-model",
            effort: "high",
          },
        },
      }),
    );
    const base = request();
    const run = {
      ...base,
      runId: "summary",
      providerSourceRunId: "run",
      providerPurpose: "summary" as const,
      providerRunMaxOutputTokens: 4096,
      tools: "none" as const,
      model: {
        ...base.model,
        provider: "fixture",
        id: "fixture-model",
        thinkingLevel: "high" as const,
        runtimePin: {
          runtimeKind: "hermes" as const,
          provider: "fixture",
          modelId: "fixture-model",
          effort: "high",
          credentialId: "credential",
          revision: 1,
          runtimeConfig: profileFixture.runtimeConfig,
          runtimeConfigHash: profileFixture.runtimeConfigHash,
          effectiveRuntimeConfig: profileFixture.effectiveRuntimeConfig,
          effectiveRuntimeConfigHash: profileFixture.effectiveRuntimeConfigHash,
        },
      },
    } as AgentRunRequest;
    await expect(collect(remote.run(run, { userId: "owner", spaceId: "space" }))).rejects.toThrow(
      "Provider broker scope does not match this host turn.",
    );
    expect(revoke).toHaveBeenCalled();
    expect(requestHost).not.toHaveBeenCalled();
  });
  it("uses the bounded summary output limit in the operation hash and host profile", async () => {
    const generation = crypto.randomUUID();
    const sourceManifest = compileHermesRuntimeConfig(
      HermesRuntimeConfigV2Schema.parse(profileFixture.runtimeConfig),
      {
        ...profileFixture.effectiveRuntimeConfig.model,
        maxTokens: 4_096,
        thinkingLevel: "high",
      },
    ).manifest;
    const pin = {
      runtimeKind: "hermes" as const,
      provider: "fixture",
      modelId: "fixture-model",
      effort: "high",
      credentialId: "credential",
      revision: 1,
      runtimeConfig: profileFixture.runtimeConfig,
      runtimeConfigHash: profileFixture.runtimeConfigHash,
      effectiveRuntimeConfig: sourceManifest,
      effectiveRuntimeConfigHash: effectiveRuntimeConfigHash(sourceManifest),
    } as AgentRunRequest["model"]["runtimePin"];
    const operationHash = summaryOperationHash(summaryOperationManifest(pin!, 2_000));
    const requestHost = vi.fn(async function* (operation: HostOperation) {
      expect(operation.op).toBe("runtime.turn");
      if (operation.op !== "runtime.turn") return;
      expect(operation.request.model.maxTokens).toBe(2_000);
      expect(operation.request.executionEnvelope?.effectiveRuntimeConfig.model.maxTokens).toBe(
        2_000,
      );
      validateCompiledHermesProfile(operation.request.executionEnvelope!, {
        id: operation.request.model.id,
        contextWindow: operation.request.model.contextWindow!,
        maxTokens: operation.request.model.maxTokens!,
        reasoning: operation.request.model.reasoning === true,
        acceptsImages: operation.request.model.acceptsImages === true,
        thinkingLevel: operation.request.model.thinkingLevel ?? "off",
      });
      yield {
        v: 1 as const,
        type: "stream" as const,
        id: "request",
        seq: 0,
        channel: "event" as const,
        data: { type: "done" },
      };
    });
    const remote = new RemoteHostRuntime(
      {
        health: async () => ({
          generation,
          capabilities: {
            providerRelay: 1,
            hermesConfigurationProfile: "hermes-ardur-v2",
            hermesLauncherGeneration: 1,
          },
        }),
        request: requestHost,
      } as unknown as HostClient,
      "hermes",
      async (_run, _context, fence) => ({
        broker: {
          grant: { id: crypto.randomUUID(), token: "a".repeat(43), expiresAt: Date.now() + 60_000 },
          revoke: vi.fn(),
        } as unknown as HermesProviderBroker,
        scope: {
          runId: "summary",
          botId: "bot",
          userId: "owner",
          spaceId: "space",
          operationId: fence.operationId,
          leaseOwner: "worker",
          leaseFence: 1,
          hostGeneration: createHash("sha256").update(generation).digest().readUIntBE(0, 6),
          configurationHash: operationHash,
          pin: {
            credentialId: "credential",
            provider: "fixture",
            modelId: "fixture-model",
            effort: "high",
          },
        },
      }),
    );
    const base = request();
    expect(
      await collect(
        remote.run(
          {
            ...base,
            runId: "summary",
            providerSourceRunId: "run",
            providerPurpose: "summary",
            providerRunMaxOutputTokens: 4_096,
            tools: "none",
            model: {
              ...base.model,
              provider: "fixture",
              id: "fixture-model",
              thinkingLevel: "high",
              contextWindow: 32_768,
              maxTokens: 2_000,
              reasoning: true,
              runtimePin: pin,
            },
          },
          { userId: "owner", spaceId: "space" },
        ),
      ),
    ).toEqual([{ type: "done" }]);
    expect(requestHost).toHaveBeenCalledOnce();
  });
  it("requires a matching host profile before opening a B12 broker", async () => {
    const brokerForTurn = vi.fn();
    const remote = new RemoteHostRuntime(
      {
        health: async () => ({
          generation: crypto.randomUUID(),
          capabilities: { providerRelay: 1 },
        }),
      } as unknown as HostClient,
      "hermes",
      brokerForTurn,
    );
    const base = request();
    const run: AgentRunRequest = {
      ...base,
      model: {
        ...base.model,
        provider: "fixture",
        id: "fixture-model",
        thinkingLevel: "high",
        runtimePin: {
          runtimeKind: "hermes",
          provider: "fixture",
          modelId: "fixture-model",
          effort: "high",
          credentialId: "credential",
          revision: 1,
          runtimeConfig: profileFixture.runtimeConfig,
          runtimeConfigHash: profileFixture.runtimeConfigHash,
          effectiveRuntimeConfig: profileFixture.effectiveRuntimeConfig,
          effectiveRuntimeConfigHash: profileFixture.effectiveRuntimeConfigHash,
        } as unknown as AgentRunRequest["model"]["runtimePin"],
      },
    };
    await expect(collect(remote.run(run))).rejects.toThrow(
      "Update the connected host to use these runtime settings.",
    );
    expect(brokerForTurn).not.toHaveBeenCalled();
  });
  it.each(["claude-code", "codex-app-server", "antigravity"] as const)(
    "keeps the three-argument host request for %s",
    async (kind) => {
      const requestHost = vi.fn(async function* () {
        yield {
          v: 1,
          type: "stream",
          id: "request",
          seq: 0,
          channel: "event",
          data: { type: "done" },
        } as const;
      });
      const remote = new RemoteHostRuntime({ request: requestHost } as unknown as HostClient, kind);
      expect(await collect(remote.run(request()))).toEqual([{ type: "done" }]);
      expect(requestHost).toHaveBeenCalledWith(
        expect.objectContaining({ op: "runtime.turn" }),
        expect.objectContaining({ botId: "bot", runId: "run" }),
        expect.any(Function),
      );
    },
  );
  it.each(["with ACP totals", "without ACP totals"])(
    "leaves Hermes provider accounting to the broker %s",
    async (scenario) => {
      const generation = crypto.randomUUID();
      const grant = {
        id: crypto.randomUUID(),
        token: "a".repeat(43),
        expiresAt: Date.now() + 60_000,
      };
      const broker = { grant, revoke: vi.fn(), open: vi.fn() } as unknown as HermesProviderBroker;
      const client = {
        health: async () => ({ capabilities: { providerRelay: 1 }, generation }),
        request: async function* (
          _operation: HostOperation,
          _context: unknown,
          _callback: Callback,
          operationId: string,
        ) {
          if (scenario === "with ACP totals")
            yield {
              v: 1,
              type: "stream",
              id: operationId,
              seq: 0,
              channel: "event",
              data: {
                type: "usage",
                provider: "fixture",
                model: "fixture-model",
                inputTokens: 30,
                outputTokens: 7,
              },
            };
          yield {
            v: 1,
            type: "stream",
            id: operationId,
            seq: 1,
            channel: "event",
            data: { type: "done" },
          };
        },
      } as unknown as HostClient;
      const remote = new RemoteHostRuntime(client, "hermes", async (_run, _context, fence) => {
        const scope: BrokerScope = {
          runId: "run",
          botId: "bot",
          userId: "owner",
          spaceId: "space",
          operationId: fence.operationId,
          leaseOwner: "worker",
          leaseFence: 1,
          hostGeneration: createHash("sha256")
            .update(fence.hostGeneration)
            .digest()
            .readUIntBE(0, 6),
          configurationHash: "fixture",
          pin: {
            credentialId: "credential",
            provider: "fixture",
            modelId: "fixture-model",
            effort: "high",
          },
        };
        return { broker, scope };
      });
      const base = request();
      const run: AgentRunRequest = {
        ...base,
        model: {
          ...base.model,
          provider: "fixture",
          id: "fixture-model",
          thinkingLevel: "high",
          runtimePin: {
            runtimeKind: "hermes",
            provider: "fixture",
            modelId: "fixture-model",
            effort: "high",
            credentialId: "credential",
            revision: 1,
          } as unknown as AgentRunRequest["model"]["runtimePin"],
        },
      };
      const record = vi.fn(async (_usage: AgentUsage) => undefined);
      const observed = accountRuntimeUsage(remote.run(run, { userId: "owner", spaceId: "space" }), {
        provider: "fixture",
        model: "fixture-model",
        accounting: remote.describe().capabilities.usageAccounting,
        record,
      });
      const events = [];
      for await (const event of observed) events.push(event);
      expect(events).toEqual([{ type: "done" }]);
      expect(record).not.toHaveBeenCalled();
      expect(broker.revoke).toHaveBeenCalledOnce();
    },
  );
  it.each(["claude-code", "codex-app-server", "antigravity"] as const)(
    "keeps runtime accounting for %s",
    async (kind) => {
      const remote = new RemoteHostRuntime({} as HostClient, kind);
      expect(remote.describe().capabilities).not.toHaveProperty("usageAccounting");
      const record = vi.fn(async (_usage: AgentUsage) => undefined);
      const events = accountRuntimeUsage(
        (async function* () {
          yield {
            type: "usage",
            provider: "fixture",
            model: "fixture-model",
            inputTokens: 30,
            outputTokens: 7,
          } as const;
          yield { type: "done" } as const;
        })(),
        {
          provider: "fixture",
          model: "fixture-model",
          accounting: remote.describe().capabilities.usageAccounting,
          record,
        },
      );
      for await (const _ of events) {
        // The terminal event completes accounting.
      }
      expect(record).toHaveBeenCalledTimes(2);
      expect(record.mock.calls[0]?.[0]).toMatchObject({
        inputTokens: 30,
        outputTokens: 7,
      });
    },
  );
  it("refuses an older host before creating a broker grant", async () => {
    const broker = vi.fn();
    const client = {
      health: vi.fn(async () => ({ platform: "linux", roots: [], load: 0 })),
    } as unknown as HostClient;
    const remote = new RemoteHostRuntime(client, "hermes", broker);
    await expect(collect(remote.run(request()))).rejects.toThrow("relay for the chosen provider");
    expect(broker).not.toHaveBeenCalled();
  });
  it.each(["health", "broker"] as const)(
    "cancels Hermes during %s setup before a host turn or provider call",
    async (stage) => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const generation = crypto.randomUUID();
      const requestHost = vi.fn();
      const open = vi.fn();
      const revoke = vi.fn();
      const broker = {
        grant: { id: crypto.randomUUID(), token: "a".repeat(43), expiresAt: Date.now() + 60_000 },
        open,
        revoke,
      } as unknown as HermesProviderBroker;
      const health = vi.fn(async () => {
        if (stage === "health") await pending;
        return { capabilities: { providerRelay: 1 }, generation };
      });
      const brokerForTurn = vi.fn(
        async (_run, _context, fence: { operationId: string; hostGeneration: string }) => {
          if (stage === "broker") await pending;
          return {
            broker,
            scope: {
              runId: "run",
              botId: "bot",
              userId: "owner",
              spaceId: "space",
              operationId: fence.operationId,
              leaseOwner: "worker",
              leaseFence: 1,
              hostGeneration: createHash("sha256")
                .update(fence.hostGeneration)
                .digest()
                .readUIntBE(0, 6),
              configurationHash: "fixture",
              pin: {
                credentialId: "credential",
                provider: "fixture",
                modelId: "fixture-model",
                effort: "high",
              },
            } satisfies BrokerScope,
          };
        },
      );
      const remote = new RemoteHostRuntime(
        { health, request: requestHost } as unknown as HostClient,
        "hermes",
        brokerForTurn,
      );
      const base = request();
      const run: AgentRunRequest = {
        ...base,
        model: {
          ...base.model,
          provider: "fixture",
          id: "fixture-model",
          thinkingLevel: "high",
          runtimePin: {
            ...base.model.runtimePin!,
            runtimeKind: "hermes" as const,
            provider: "fixture",
            modelId: "fixture-model",
            effort: "high",
          },
        },
      };
      const result = collect(remote.run(run, { userId: "owner", spaceId: "space" }));
      await vi.waitFor(() =>
        expect(stage === "health" ? health : brokerForTurn).toHaveBeenCalledOnce(),
      );
      await remote.abort("run");
      release();
      await expect(result).rejects.toThrow();
      expect(requestHost).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(revoke).toHaveBeenCalledTimes(stage === "broker" ? 1 : 0);
    },
  );
  it("binds provider callbacks to the negotiated host operation without a provider key", async () => {
    const generation = crypto.randomUUID();
    const grant = {
      id: crypto.randomUUID(),
      token: "a".repeat(43),
      expiresAt: Date.now() + 60_000,
    };
    const revoke = vi.fn();
    const open = vi.fn(
      async () =>
        new Response('{"model":"fixture-model"}', {
          headers: { "content-type": "application/json" },
        }),
    );
    const broker = { grant, revoke, open } as unknown as HermesProviderBroker;
    let expectedOperationId = "";
    const requestHost = vi.fn(async function* (
      operation: HostOperation,
      _context: unknown,
      callback: Callback,
      operationId: string,
    ) {
      expect(operation.op).toBe("runtime.turn");
      if (operation.op !== "runtime.turn") throw new Error("Wrong operation");
      expect(operationId).toBe(expectedOperationId);
      expect(operation.request.providerBroker).toMatchObject({
        protocol: 1,
        id: grant.id,
        hostGeneration: generation,
      });
      expect(JSON.stringify(operation)).not.toContain("real-provider-key");
      await expect(callback(frame("provider.read", [0]))).rejects.toThrow("sequence");
      expect(await callback(frame("provider.open", [{ model: "fixture-model" }]))).toEqual({
        status: 200,
        contentType: "application/json",
      });
      expect(await callback(frame("provider.read", [0]))).toEqual({
        seq: 0,
        chunk: Buffer.from('{"model":"fixture-model"}').toString("base64"),
        done: true,
      });
      yield {
        v: 1,
        type: "stream",
        id: operationId,
        seq: 0,
        channel: "event",
        data: { type: "done" },
      } as const;
    });
    const client = {
      health: async () => ({ capabilities: { providerRelay: 1 }, generation }),
      request: requestHost,
    } as unknown as HostClient;
    const remote = new RemoteHostRuntime(client, "hermes", async (_request, _context, fence) => {
      expectedOperationId = fence.operationId;
      const scope: BrokerScope = {
        runId: "run",
        botId: "bot",
        userId: "owner",
        spaceId: "space",
        operationId: fence.operationId,
        leaseOwner: "worker",
        leaseFence: 1,
        hostGeneration: createHash("sha256").update(fence.hostGeneration).digest().readUIntBE(0, 6),
        configurationHash: "fixture",
        pin: {
          credentialId: "credential",
          provider: "fixture",
          modelId: "fixture-model",
          effort: "high",
        },
      };
      return { broker, scope };
    });
    const original = request();
    const run: AgentRunRequest = {
      ...original,
      model: {
        ...original.model,
        provider: "fixture",
        id: "fixture-model",
        thinkingLevel: "high",
        contextWindow: 65_536,
        maxTokens: 1024,
        runtimePin: {
          runtimeKind: "hermes",
          provider: "fixture",
          modelId: "fixture-model",
          effort: "high",
          credentialId: "credential",
          revision: 1,
        } as unknown as AgentRunRequest["model"]["runtimePin"],
      },
    };
    expect(await collect(remote.run(run, { userId: "owner", spaceId: "space" }))).toEqual([
      { type: "done" },
    ]);
    expect(requestHost).toHaveBeenCalledWith(
      expect.objectContaining({ op: "runtime.turn" }),
      expect.objectContaining({ botId: "bot", runId: "run" }),
      expect.any(Function),
      expectedOperationId,
    );
    expect(open).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledOnce();
  });
  it.each([
    { provider: "anthropic", api: "anthropic-messages", ownerKey: "anthropic-owner-key" },
    { provider: "google", api: "google-generative-ai", ownerKey: "gemini-owner-key" },
  ] as const)(
    "runs a $provider key pin through the translated broker route in bridge mode",
    async ({ provider, api, ownerKey }) => {
      const generation = crypto.randomUUID();
      const records: AgentUsage[] = [];
      const captured: Array<{
        model: unknown;
        options: { apiKey?: string } | undefined;
      }> = [];
      const text = (value: string) => ({ type: "text" as const, text: value });
      type FixtureMessage = Extract<AssistantMessageEvent, { type: "done" }>["message"];
      const partial = (content: FixtureMessage["content"] = []) =>
        ({
          role: "assistant",
          content,
          api,
          provider,
          model: "fixture-model",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "pending",
          timestamp: Date.now(),
        }) as unknown as FixtureMessage;
      const streamSimple = async (model: unknown, _context: unknown, options?: unknown) => {
        captured.push({ model, options: options as { apiKey?: string } | undefined });
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: partial() });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "Bonjour", partial: partial() });
        stream.push({
          type: "done",
          reason: "stop",
          message: {
            ...partial([text("Bonjour")]),
            usage: {
              input: 7,
              output: 5,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 12,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
          },
        });
        stream.end();
        return stream;
      };
      const catalog = {
        model: {
          id: "fixture-model",
          name: "Fixture",
          api,
          provider,
          baseUrl: "https://provider.example.com",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 8_192,
        },
        apiKey: ownerKey,
      } as const;
      let expectedOperationId = "";
      const brokerForTurn = async (
        _run: AgentRunRequest,
        _context: unknown,
        fence: { operationId: string; hostGeneration: string },
      ) => {
        expectedOperationId = fence.operationId;
        const scope: BrokerScope = {
          runId: "run",
          botId: "bot",
          userId: "owner",
          spaceId: "space",
          operationId: fence.operationId,
          leaseOwner: "worker",
          leaseFence: 1,
          hostGeneration: createHash("sha256")
            .update(fence.hostGeneration)
            .digest()
            .readUIntBE(0, 6),
          configurationHash: "fixture",
          pin: {
            credentialId: "credential",
            provider,
            modelId: "fixture-model",
            effort: "off",
          },
        };
        const broker = new HermesProviderBroker({
          scope,
          credentialId: "credential",
          pinnedEffort: "off",
          connection: {
            credentialId: "credential",
            provider,
            modelId: "fixture-model",
            baseUrl: catalog.model.baseUrl,
            route: "provider-translated",
            contextWindow: 200_000,
            maxOutputTokens: 8_192,
            acceptsImages: false,
            supportsDeveloperRole: false,
            effort: { field: "none", supported: ["off"] },
            reportedModel: "required",
          },
          tools: [],
          maxRequests: 16,
          maxReservedTokens: 4_000_000,
          expiresAt: Date.now() + 60_000,
          active: async () => true,
          record: async (usage) => {
            records.push(usage);
          },
          catalog: catalog as never,
          streamSimple: streamSimple as never,
        });
        return { broker, scope };
      };
      const requestHost = vi.fn(async function* (
        operation: HostOperation,
        _context: unknown,
        callback: Callback,
        operationId: string,
      ) {
        expect(operation.op).toBe("runtime.turn");
        expect(operationId).toBe(expectedOperationId);
        // The grant reaches the host; the owner key stays inside the worker.
        expect(JSON.stringify(operation)).not.toContain(ownerKey);
        const opened = (await callback(
          frame("provider.open", [
            {
              model: "fixture-model",
              messages: [{ role: "user", content: "hi" }],
              stream: false,
            },
          ]),
        )) as { status: number; contentType: string };
        expect(opened).toEqual({ status: 200, contentType: "application/json" });
        const read = (await callback(frame("provider.read", [0]))) as {
          chunk: string;
          done: boolean;
        };
        const body = JSON.parse(Buffer.from(read.chunk, "base64").toString("utf8"));
        expect(body.object).toBe("chat.completion");
        expect(body.model).toBe("fixture-model");
        expect(body.choices[0].message.content).toBe("Bonjour");
        expect(body.usage).toEqual({ prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 });
        expect(read.done).toBe(true);
        yield {
          v: 1,
          type: "stream",
          id: operationId,
          seq: 0,
          channel: "event",
          data: { type: "done" },
        } as const;
      });
      const client = {
        health: async () => ({ capabilities: { providerRelay: 1 }, generation }),
        request: requestHost,
      } as unknown as HostClient;
      const remote = new RemoteHostRuntime(client, "hermes", brokerForTurn);
      const original = request();
      const run: AgentRunRequest = {
        ...original,
        model: {
          ...original.model,
          provider,
          id: "fixture-model",
          apiKey: ownerKey,
          thinkingLevel: "off",
          contextWindow: 200_000,
          maxTokens: 8_192,
          runtimePin: {
            runtimeKind: "hermes",
            provider,
            modelId: "fixture-model",
            effort: "off",
            credentialId: "credential",
            revision: 1,
          } as unknown as AgentRunRequest["model"]["runtimePin"],
        },
      };
      expect(await collect(remote.run(run, { userId: "owner", spaceId: "space" }))).toEqual([
        { type: "done" },
      ]);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.model).toMatchObject({ provider, id: "fixture-model", api });
      expect(captured[0]!.options?.apiKey).toBe(ownerKey);
      expect(records[0]?.request?.admission).toMatchObject({
        kind: "worker-provider-broker",
        maxRequests: 16,
        maxReservedTokens: 4_000_000,
      });
      expect(records.at(-1)?.request?.collection?.outcome).toBe("success");
    },
  );
  it("forwards receipt callbacks to the executor, which can refuse native acknowledgement", async () => {
    const acknowledgeInput = vi.fn(async () => {
      throw new Error("Input acknowledgement is unsupported by this runtime.");
    });
    const input = {
      runId: "run",
      leaseFence: 2,
      deliveryIds: ["delivery"],
      mode: "initial" as const,
    };
    const remote = runtime(async (callback) => {
      await callback(frame("acknowledgeInput", [input]));
    });
    await expect(collect(remote.run({ ...request(), acknowledgeInput }))).rejects.toThrow(
      "unsupported",
    );
    expect(acknowledgeInput).toHaveBeenCalledWith(input);
  });
  it("retains effort evidence across the host callback schema", async () => {
    const onRuntimeInfo = vi.fn();
    const info = {
      runtimeKind: "claude-code",
      sessionId: "session",
      effortAttested: false,
      effortAttestationReason: "Claude Code does not report the applied effort",
    };
    const remote = runtime(async (callback) => {
      await callback(frame("onRuntimeInfo", [info]));
    });
    await collect(remote.run({ ...request(), onRuntimeInfo }));
    expect(onRuntimeInfo).toHaveBeenCalledWith(info);
  });
  it("keeps routes private, records the local result, and refuses a replay after completion", async () => {
    const executeTool = vi.fn(async () => ({ ok: true })),
      onToolCompleted = vi.fn();
    const remote = runtime(async (callback, operation) => {
      expect(operation).toMatchObject({ op: "runtime.turn", homeKey: "computer" });
      expect(JSON.stringify(operation)).not.toContain("connectorId");
      await callback(frame("executeTool", ["write_file", { path: "file" }, "run:execution"]));
      await callback(
        frame("onToolCompleted", [
          {
            name: "write_file",
            executionId: "run:execution",
            durationMs: 1,
            result: "untrusted host value",
          },
        ]),
      );
      await expect(
        callback(frame("executeTool", ["write_file", {}, "run:execution"])),
      ).rejects.toThrow("Invalid");
      await expect(callback(frame("executeTool", ["unknown", {}, "run:second"]))).rejects.toThrow(
        "unavailable",
      );
    });
    await collect(remote.run({ ...request(), executeTool, onToolCompleted }));
    expect(executeTool).toHaveBeenCalledOnce();
    expect(executeTool).toHaveBeenCalledWith("write_file", { path: "file" }, "run:execution", {
      connectorId: "connector",
      toolName: "write",
    });
    expect(onToolCompleted).toHaveBeenCalledWith(expect.objectContaining({ result: { ok: true } }));
  });
  it("records an approval pause that never reaches executeTool", async () => {
    const paused = approvalPausedToolResult(),
      executeTool = vi.fn(),
      onToolCompleted = vi.fn();
    const remote = runtime(async (callback) => {
      expect(await callback(frame("authorizeTool", ["write_file"]))).toEqual(paused);
      await callback(
        frame("onToolCompleted", [
          { name: "write_file", executionId: "run:pause", paused: true, durationMs: 2 },
        ]),
      );
    });
    await collect(
      remote.run({ ...request(), authorizeTool: async () => paused, executeTool, onToolCompleted }),
    );
    expect(executeTool).not.toHaveBeenCalled();
    expect(onToolCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ paused: true, result: paused }),
    );
  });
  it("refuses credential material before opening a host request", async () => {
    const invoke = vi.fn();
    const turn = request();
    turn.model.apiKey = "fixture-secret";
    await expect(collect(runtime(invoke).run(turn))).rejects.toThrow("own sign-in");
    expect(invoke).not.toHaveBeenCalled();
  });
});

it("acknowledges host restart progress only after the executor persists it", async () => {
  const input = request();
  let release!: () => void;
  const stored = new Promise<void>((resolve) => {
    release = resolve;
  });
  input.saveCheckpoint = vi.fn(async () => {
    await stored;
    return true;
  });
  let acknowledged = false;
  const remote = runtime(async (callback) => {
    expect(
      await callback(
        frame("saveCheckpoint", [
          [{ role: "assistant", content: "saved" }],
          [{ type: "usage", provider: "test", model: "pinned", inputTokens: 3, outputTokens: 5 }],
        ]),
      ),
    ).toBe(true);
    acknowledged = true;
  });
  const work = collect(remote.run(input));
  await vi.waitFor(() => expect(input.saveCheckpoint).toHaveBeenCalledOnce());
  expect(acknowledged).toBe(false);
  release();
  await work;
  expect(acknowledged).toBe(true);
});

it("names a paired host provider 429 from the worker catalog without extending the host turn", async () => {
  const run = request();
  run.model = {
    ...run.model,
    provider: "zai-coding-cn",
    id: "glm-5.3",
    thinkingLevel: "high",
    runtimePin: {
      runtimeKind: "hermes",
      provider: "zai-coding-cn",
      modelId: "glm-5.3",
      effort: "high",
      credentialId: "fixture",
      revision: 1,
    },
  };
  const problem = runtimePinProblem(
    run.model.runtimePin!,
    "runtime-unavailable",
    "host sentence",
    "provider-rate-limit",
  );
  const adapter = new RemoteHostRuntime(
    {
      health: async () => ({
        generation: "00000000-0000-4000-8000-000000000001",
        capabilities: { providerRelay: 1 },
      }),
      request: async function* (operation: { request: { model: unknown } }) {
        expect(operation.request.model).not.toHaveProperty("providerName");
        yield { channel: "event", data: { type: "text", text: "fixture" } };
        throw new RuntimePinError(problem);
      },
    } as unknown as HostClient,
    "hermes",
    async (_request, _context, fence) => ({
      broker: {
        grant: {
          id: "00000000-0000-4000-8000-000000000002",
          token: "a".repeat(43),
          expiresAt: Date.now() + 60000,
        },
        revoke: vi.fn(),
      } as unknown as HermesProviderBroker,
      scope: {
        runId: run.runId,
        botId: run.botId,
        userId: "fixture",
        spaceId: "fixture",
        operationId: fence.operationId,
        leaseOwner: "fixture",
        leaseFence: 1,
        hostGeneration: createHash("sha256")
          .update("00000000-0000-4000-8000-000000000001")
          .digest()
          .readUIntBE(0, 6),
        configurationHash: "fixture",
        pin: {
          credentialId: "fixture",
          provider: "zai-coding-cn",
          modelId: "glm-5.3",
          effort: "high",
        },
      },
    }),
  );
  await expect(
    collect(adapter.run(run, { userId: "fixture", spaceId: "fixture" })),
  ).rejects.toMatchObject({
    problem: {
      reasonId: "provider-rate-limit",
      reason:
        "Z.AI Coding CN is refusing requests right now (rate or usage limit). Try again later or check your plan.",
    },
  });
});
