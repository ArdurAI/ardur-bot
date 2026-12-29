import type { AgentRuntime } from "@ardurbot/adapter-kit";
import type { RuntimePin } from "@ardurbot/contracts";
import { RuntimePinSchema } from "@ardurbot/contracts";
import { describe, expect, it, vi } from "vitest";
import { canBotRun, requestedBotPin } from "./pin-resolution.js";
import { RuntimeRegistry } from "./runtime-registry.js";
import { claudeModels } from "./runtimes/claude-code-runtime.js";

const effortHelp = "--effort <level>  Effort (low, medium, high, xhigh, max)";
const pin: RuntimePin = {
  runtimeKind: "claude-code",
  provider: "anthropic",
  modelId: "model",
  effort: "low",
  credentialId: "native:claude-code",
  revision: 1,
};
describe("runtime pin selection", () => {
  it.each(["2.1.259", "2.1.281", "2.1.282"])(
    "resolves only offered Claude efforts for version %s",
    async (version) => {
      const runtime = {} as AgentRuntime;
      const registry = new RuntimeRegistry({
        "claude-code": {
          factory: () => runtime,
          probe: async () => ({
            runtimeKind: "claude-code",
            available: true,
            version,
            models: claudeModels(version, effortHelp),
          }),
        },
      });
      for (const modelId of ["claude-opus-4-6", "claude-opus-5"]) {
        for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
          const result = await registry.resolve({ ...pin, modelId, effort }, "desktop", true);
          const offered = modelId !== "claude-opus-4-6" || effort !== "xhigh";
          expect(result).toMatchObject(
            offered ? { runtime } : { code: "pin-effort-unsupported", pin: { modelId, effort } },
          );
        }
      }
    },
  );
  it("defaults only absent legacy runtime kinds to pi", () => {
    expect(requestedBotPin({}).runtimeKind).toBe("pi");
    const { runtimeKind: _, ...legacy } = pin;
    expect(RuntimePinSchema.parse(legacy).runtimeKind).toBe("pi");
    expect(RuntimePinSchema.safeParse({ ...pin, runtimeKind: "missing" }).success).toBe(false);
  });
  it("resolves current Hermes settings to v2 while leaving a dormant Pi document unused", () => {
    const bot = {
      runtimeKind: "hermes",
      runtimeConfig: { version: 1, maxProviderRequests: 5, timeoutMs: 90000 },
      modelProvider: "openai-compatible",
      modelId: "fixture",
      modelCredentialId: "connection",
      thinkingLevel: "off",
      modelPinRevision: 3,
    };
    expect(requestedBotPin(bot)).toMatchObject({
      runtimeConfig: { version: 2, limits: { maxProviderRequests: 5, timeoutMs: 90000 } },
      runtimeConfigHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(requestedBotPin({ ...bot, runtimeKind: "pi" })).not.toHaveProperty("runtimeConfig");
  });
  it("lets a signed-out Antigravity pin attempt immediate recovery when its catalogue is live", async () => {
    const runtime = {} as AgentRuntime;
    const agyPin: RuntimePin = {
      runtimeKind: "antigravity",
      provider: "antigravity",
      modelId: "gemini-3.8-flash-low",
      effort: "low",
      credentialId: "native:antigravity",
      revision: 1,
    };
    const availability = {
      runtimeKind: "antigravity" as const,
      available: false,
      signInStatus: "signed-out" as const,
      catalogStale: false,
      models: [{ id: agyPin.modelId!, label: agyPin.modelId!, efforts: ["low"] }],
      reason: "Sign in to Antigravity on this computer, then check again.",
      reasonId: "signed-out",
    };
    const registry = new RuntimeRegistry({
      antigravity: { factory: () => runtime, probe: async () => availability },
    });
    expect(await registry.resolve(agyPin, "desktop", true)).toMatchObject({ runtime });
    const stale = new RuntimeRegistry({
      antigravity: {
        factory: () => runtime,
        probe: async () => ({ ...availability, catalogStale: true }),
      },
    });
    expect(await stale.resolve(agyPin, "desktop", true)).toMatchObject({
      code: "runtime-unavailable",
      reasonId: "signed-out",
    });
  });
  it("selects only the factory bound to the saved kind", async () => {
    const runtime = {} as AgentRuntime;
    const pi = vi.fn();
    const native = vi.fn(() => runtime);
    const registry = new RuntimeRegistry({
      pi: { factory: pi, probe: vi.fn() },
      "claude-code": {
        factory: native,
        probe: async () => ({
          runtimeKind: "claude-code",
          available: true,
          version: "2.1.281",
          models: [{ id: "model", label: "Model", efforts: ["low"] }],
        }),
      },
    });
    expect(await registry.resolve(pin, "desktop", true)).toMatchObject({
      runtime,
      availability: { version: "2.1.281" },
    });
    expect(await registry.resolve(pin, "desktop")).toMatchObject({
      code: "runtime-unavailable",
      reason: expect.stringContaining("experimental"),
    });
    expect(native).toHaveBeenCalledOnce();
    expect(pi).not.toHaveBeenCalled();
    expect(await registry.resolve({ ...pin, effort: "max" }, "desktop", true)).toMatchObject({
      code: "pin-effort-unsupported",
    });
    expect(await registry.resolve({ ...pin, modelId: "other" }, "desktop", true)).toMatchObject({
      code: "pin-model-unknown",
    });
  });
  it("says the server has no computers instead of blaming the runtime", () => {
    const problem = canBotRun({
      pin,
      placement: { computer: { kind: "none", connectionId: null }, experimental: false },
    });
    expect(problem).toMatchObject({
      code: "runtime-unsupported-computer",
      reason: expect.stringContaining("this server has none set up"),
    });
    expect(problem?.reasonId).toBeUndefined();
  });
  it("fails before a probe or effect for containers and never replaces an unavailable runtime", async () => {
    const probe = vi.fn(async () => ({
      runtimeKind: "claude-code" as const,
      available: false,
      models: [],
      reason: "claude is not installed on this computer",
    }));
    const factory = vi.fn();
    const registry = new RuntimeRegistry({ "claude-code": { factory, probe } });
    expect(await registry.resolve(pin, "docker")).toMatchObject({
      code: "runtime-unsupported-computer",
      pin,
      reasonId: "computer-unsupported",
      reason:
        "Claude Code runs on the host computer, not in a sandbox. Change this bot's computer to use it.",
    });
    expect(probe).not.toHaveBeenCalled();
    expect(await registry.resolve(pin, "desktop", true)).toMatchObject({
      code: "runtime-unavailable",
      pin,
    });
    expect(factory).not.toHaveBeenCalled();
    expect(await new RuntimeRegistry({}).resolve(pin, "desktop", true)).toMatchObject({
      code: "runtime-unavailable",
      pin,
    });
  });
});
