import type { ServerResponse } from "node:http";

export const OLLAMA_MODEL = "tea-leaf:1b";

/** What the stand-in model answers as Ollama. A model is there only after somebody pulled it. */
export function standInOllama() {
  const installed = new Set<string>();
  const list = () => [...installed].map((name) => ({ name, details: { parameter_size: "1B" } }));
  return {
    installed,
    /** Answers a request below /api. The chat itself uses the same address as every other model. */
    answer(path: string, body: { model?: string }, response: ServerResponse) {
      const model = body.model ?? "";
      const json = (answer: unknown, status = 200) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(answer));
      };
      if (path === "/api/version") return json({ version: "0.14.0" });
      if (path === "/api/tags") return json({ models: list() });
      if (path === "/api/ps") {
        return json({ models: list().map((entry) => ({ ...entry, context_length: 32_768 })) });
      }
      if (path === "/api/pull") {
        installed.add(model);
        const steps = [
          { status: "pulling manifest" },
          { status: "pulling tea", total: 200, completed: 100 },
          { status: "success" },
        ];
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end(steps.map((step) => `${JSON.stringify(step)}\n`).join(""));
        return;
      }
      if (!installed.has(model)) return json({ error: `model '${model}' not found` }, 404);
      if (path === "/api/show") {
        const facts = { "general.architecture": "tea", "tea.context_length": 40_960 };
        return json({ capabilities: ["completion", "tools"], model_info: facts });
      }
      return json({ model, done: true });
    },
  };
}
