import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MODEL_UNREACHABLE_MESSAGE } from "@ardurbot/contracts";
import { expect, it } from "vitest";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "./pi-openai-compatible-provider.js";
import { PiAgentRuntime } from "./pi-runtime.js";

// The library words this error, so the test takes it from there and not from a copy.
it("says in plain words that no model server answers", async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");

  const run = async () => {
    for await (const _event of new PiAgentRuntime().run(
      {
        botId: "bot",
        threadId: "thread",
        runId: "run",
        prompt: "hello",
        instructions: "test",
        history: [],
        tools: [],
        model: {
          provider: OPENAI_COMPATIBLE_PROVIDER_ID,
          id: "model",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        },
      },
      {
        operationId: "operation",
        traceId: "trace",
        spaceId: "space",
        userId: "user",
        signal: new AbortController().signal,
      },
    )) {
      // Only the end of the run matters here.
    }
  };

  await expect(run()).rejects.toMatchObject({ message: MODEL_UNREACHABLE_MESSAGE });
}, 30_000);
