import type { AgentRunRequest } from "@ardurbot/adapter-kit";
import { expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  const agents: Array<{ aborted: boolean }> = [];
  const content: unknown[] = [{ type: "text", text: "saved response" }];
  class Agent {
    state = { messages: [] as unknown[], errorMessage: undefined };
    aborted = false;
    listener?: (event: unknown) => Promise<void>;
    constructor(_options: unknown) {
      agents.push(this);
    }
    subscribe(listener: (event: unknown) => Promise<void>) {
      this.listener = listener;
    }
    abort() {
      this.aborted = true;
    }
    async prompt() {
      const message = {
        role: "assistant",
        content: [...content],
        stopReason: "stop",
      };
      this.state.messages.push(message);
      await this.listener?.({ type: "message_end", message });
    }
    async waitForIdle() {}
  }
  return { Agent, agents, content };
});
vi.mock("@earendil-works/pi-agent-core", () => ({ Agent: fake.Agent }));
vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({ getModel: () => ({ provider: "test", id: "fake-model" }) }),
}));
vi.mock("./pi-local-provider.js", () => ({ registerLocalProvider: (models: unknown) => models }));
vi.mock("./pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

import { PiAgentRuntime } from "./pi-runtime.js";

const input: AgentRunRequest = {
  runId: "run",
  botId: "bot",
  threadId: "thread",
  prompt: "work",
  instructions: "",
  history: [],
  tools: "none",
  model: { provider: "test", id: "fake-model" },
};

it.each([
  ["a complete answer", [], true],
  ["a request for a tool", [{ type: "toolCall", id: "1", name: "shell", arguments: {} }], false],
])("tells whether a saved step is %s", async (_name, calls, answered) => {
  const saveCheckpoint = vi.fn(async (..._args: unknown[]) => false);
  fake.content.push(...calls);
  try {
    for await (const _event of new PiAgentRuntime().run({ ...input, saveCheckpoint })) {
    }
  } finally {
    fake.content.length = 1;
  }
  expect(saveCheckpoint.mock.calls[0]?.[2]).toBe(answered);
});

it("awaits a durable model boundary before stopping the runtime for restart", async () => {
  let finish!: () => void;
  const saved = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const saveCheckpoint = vi.fn(async (_state: unknown) => {
    await saved;
    return true;
  });
  const request: AgentRunRequest = { ...input, saveCheckpoint };
  const events = (async () => {
    for await (const _event of new PiAgentRuntime().run(request)) {
    }
  })();
  await vi.waitFor(() => expect(saveCheckpoint).toHaveBeenCalledOnce());
  expect(fake.agents.at(-1)?.aborted).toBe(false);
  finish();
  await events;
  expect(fake.agents.at(-1)?.aborted).toBe(true);
  expect(saveCheckpoint.mock.calls[0]?.[0]).toEqual([
    expect.objectContaining({ role: "assistant" }),
  ]);
});
