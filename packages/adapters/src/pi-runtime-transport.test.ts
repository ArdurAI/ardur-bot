import { DEFAULT_MODEL_MAX_TOKENS } from "@ardurbot/contracts";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  conversationSessionId,
  isOpenCodeProvider,
  modelForCompletion,
  reliableStreamOptions,
} from "./pi-runtime.js";
import {
  LONG_MODEL_STREAM_TIMEOUT_MS,
  MODEL_STREAM_MAX_RETRIES,
  MODEL_STREAM_TIMEOUT_MS,
  modelRequestTimeoutMs,
  modelStreamTimeoutMs,
  runQuietLimitMs,
} from "./pi-runtime-limits.js";

const streamDefaults = {
  timeoutMs: MODEL_STREAM_TIMEOUT_MS + 60_000,
  maxRetries: MODEL_STREAM_MAX_RETRIES,
  maxTokens: DEFAULT_MODEL_MAX_TOKENS,
  disableContinuation: true,
  identity: { attribution: null },
};

describe("Pi runtime transport", () => {
  it.each([
    { source: "provider", provider: "openai-codex", api: "openai-completions" },
    { source: "API", provider: "custom-provider", api: "openai-codex-responses" },
  ])("forces SSE when Codex is identified by $source", ({ provider, api }) => {
    const model = { provider, api } as Model<Api>;

    expect(reliableStreamOptions(model, { transport: "auto", maxRetries: 4 })).toEqual({
      ...streamDefaults,
      transport: "sse",
      maxRetries: 4,
    });
  });

  it("applies a stream timeout and output cap without changing other transports", () => {
    const model = {
      provider: "openrouter",
      api: "openai-completions",
      maxTokens: 128_000,
    } as Model<Api>;
    const options = { transport: "auto" as const, maxRetries: 2 };

    expect(reliableStreamOptions(model, options)).toEqual({
      ...streamDefaults,
      transport: "auto",
      maxRetries: 2,
    });
  });

  it("sends a ChatGPT model only an answer limit that somebody set", () => {
    const model = { provider: "openai-codex", api: "openai-codex-responses" } as Model<Api>;

    expect(modelForCompletion(model).compat).toEqual({ supportsMaxOutputTokens: false });
    expect(modelForCompletion(model, 8_192).compat).toBeUndefined();
    const other = { provider: "openai", api: "openai-responses" } as Model<Api>;
    expect(modelForCompletion(other).compat).toBeUndefined();
  });

  it("keeps the library's app name out of the request", () => {
    const model = { provider: "openrouter", api: "openai-completions" } as Model<Api>;
    const identity = { client: "library", attribution: { name: "library", url: "https://x.test" } };

    expect(reliableStreamOptions(model, { identity }).identity).toEqual({
      client: "library",
      attribution: null,
    });
  });

  it.each([
    ["ollama", "http://ollama:11434/v1", LONG_MODEL_STREAM_TIMEOUT_MS],
    ["openai-compatible", "http://192.168.1.20:8000/v1", LONG_MODEL_STREAM_TIMEOUT_MS],
    ["openai-compatible", "http://host.docker.internal:1234/v1", LONG_MODEL_STREAM_TIMEOUT_MS],
    ["openai-compatible", "https://models.example.com/v1", MODEL_STREAM_TIMEOUT_MS],
    ["openrouter", undefined, MODEL_STREAM_TIMEOUT_MS],
  ])("gives %s at %s its own time to start answering", (provider, baseUrl, expected) => {
    expect(modelStreamTimeoutMs({ provider, baseUrl })).toBe(expected);
    const model = { provider, baseUrl, api: "openai-completions" } as Model<Api>;
    // The run's own limit comes first: it ends the run with a clear message.
    expect(modelRequestTimeoutMs({ provider, baseUrl })).toBeGreaterThan(expected);
    expect(reliableStreamOptions(model).timeoutMs).toBe(modelRequestTimeoutMs(model));
  });

  it("does not judge a native runtime by silence it cannot explain", () => {
    const model = { provider: "openai-codex" };
    expect(runQuietLimitMs("pi", model)).toBe(MODEL_STREAM_TIMEOUT_MS);
    for (const kind of ["codex-app-server", "claude-code", "antigravity", "hermes"])
      expect(runQuietLimitMs(kind, model)).toBe(LONG_MODEL_STREAM_TIMEOUT_MS);
  });

  it("keeps a configured maxTokens as the escape hatch", () => {
    const model = {
      provider: "openrouter",
      api: "openai-completions",
      maxTokens: 128_000,
    } as Model<Api>;

    expect(reliableStreamOptions(model, { transport: "auto" }, 8_192)?.maxTokens).toBe(8_192);
  });

  it.each(["opencode", "opencode-go"] as const)(
    "attaches a sticky OpenCode session header for %s",
    (provider) => {
      const model = { provider, api: "openai-completions" } as Model<Api>;
      const options = {
        sessionId: "thread-1:bot-1",
        transport: "auto" as const,
        headers: { "X-Custom": "1" },
      };

      expect(isOpenCodeProvider(provider)).toBe(true);
      expect(reliableStreamOptions(model, options)).toEqual({
        ...streamDefaults,
        sessionId: "thread-1:bot-1",
        transport: "auto",
        headers: {
          "x-opencode-session": "thread-1:bot-1",
          "x-opencode-client": "ardurbot",
          "X-Custom": "1",
        },
      });
    },
  );

  it("generates an OpenCode session id when the agent did not provide one", () => {
    const model = { provider: "opencode-go", api: "openai-completions" } as Model<Api>;
    const result = reliableStreamOptions(model, { transport: "auto" });

    expect(result.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(result.headers?.["x-opencode-session"]).toBe(result.sessionId);
    expect(result.headers?.["x-opencode-client"]).toBe("ardurbot");
    expect(result.timeoutMs).toBe(MODEL_STREAM_TIMEOUT_MS + 60_000);
  });

  it("keeps a stable conversation session id per bot thread", () => {
    expect(conversationSessionId("thread-1", "bot-1")).toBe("thread-1:bot-1");
    expect(conversationSessionId("thread-1", "bot-1", "sub-1")).toBe("thread-1:bot-1:sub-1");
  });
});
