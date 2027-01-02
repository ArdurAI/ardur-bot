import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { standInOllama } from "./stand-in-ollama";

type Message = { role: string; content?: unknown };
type Tool = { function: { name: string; parameters?: { properties?: Record<string, unknown> } } };
type Body = { messages?: Message[]; tools?: Tool[]; stream?: boolean };

export const STAND_IN_MODEL = "stand-in-1";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { text?: string }) => part.text ?? "").join("");
}

/** Suggests to remember what the person said after "remember:", as the review of a turn does. */
function review(asked: string): string {
  const { scope, evidence } = JSON.parse(asked) as {
    scope: object;
    evidence: { id: string; excerpt?: string }[];
  };
  const proposals = evidence.flatMap(({ id, excerpt }) => {
    const wish = /^remember: (.+)$/.exec(excerpt ?? "")?.[1];
    if (!wish) return [];
    const confidence = { label: "model estimate", value: 0.9 };
    const about = { rationale: "The person asked for it.", evidenceIds: [id], confidence };
    return [{ type: "memory", scope, target: {}, proposedContent: `Learned: ${wish}`, ...about }];
  });
  return JSON.stringify({ proposals });
}

/**
 * "run: <command>" asks for one shell command, "tool: <name> <JSON>" for one use of that tool.
 * "repeat: <words>" repeats the line of its instructions that starts with these words.
 * Everything else gets a short answer.
 */
function decide(body: Body): { text: string } | { name: string; arguments: string } {
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  if (last?.role === "tool") return { text: `The command said: ${textOf(last.content)}` };
  const said = textOf(messages.findLast((message) => message.role === "user")?.content);
  if (messages.some((message) => textOf(message.content).includes('return JSON {"proposals"'))) {
    return { text: review(said) };
  }
  const wanted = /repeat:\s*([^"\n]+)/.exec(said)?.[1]?.trim();
  if (wanted) {
    const given = messages.filter(({ role }) => role === "system" || role === "developer");
    const lines = given.flatMap((message) => textOf(message.content).split("\n"));
    return { text: lines.find((line) => line.startsWith(wanted)) ?? "No such line." };
  }
  // The bot hears that the person is done, and does not ask for the same again.
  if (JSON.stringify(messages).includes("The user finished the login")) {
    return { text: "Thank you for signing in." };
  }
  const tool = /tool:\s*(\w+)\s+(\{[^\n]*\})/.exec(said);
  if (tool && body.tools?.some((offered) => offered.function.name === tool[1])) {
    return { name: tool[1]!, arguments: tool[2]! };
  }
  const command = /run:\s*([^"\n]+)/.exec(said)?.[1]?.trim();
  const shell = body.tools?.find((tool) => /bash|shell|exec|command/i.test(tool.function.name));
  if (!command || !shell) return { text: "Hello from the stand-in model." };
  const names = Object.keys(shell.function.parameters?.properties ?? {});
  const key = names.find((name) => /command|cmd|script/i.test(name)) ?? "command";
  return { name: shell.function.name, arguments: JSON.stringify({ [key]: command }) };
}

/**
 * A model server on this computer that speaks the OpenAI protocol and needs no key. Containers
 * reach it only when it listens on every address. Without a port the system picks a free one.
 */
export async function startStandInModel(address = "127.0.0.1", wantedPort = 0) {
  const keys = { refused: false };
  const ollama = standInOllama();
  const server = createServer(async (request, response) => {
    const path = request.url ?? "";
    if (request.method === "GET" && path.startsWith("/api/")) {
      ollama.answer(path, {}, response);
      return;
    }
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: STAND_IN_MODEL }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
    if (path.startsWith("/api/")) {
      ollama.answer(path, body as { model?: string }, response);
      return;
    }
    if (keys.refused) {
      const error = { message: "Incorrect API key provided", code: "invalid_api_key" };
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error }));
      return;
    }
    const answer = decide(body);
    const call = "name" in answer;
    const calls = [{ index: 0, id: "call_1", type: "function", function: answer }];
    const said = call ? { content: null, tool_calls: calls } : { content: answer.text };
    const message = { role: "assistant", ...said };
    const reason = call ? "tool_calls" : "stop";
    const base = { id: "stand-in", created: 0, model: STAND_IN_MODEL };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      const choices = [{ index: 0, message, finish_reason: reason }];
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: unknown, finish: string | null) => {
      const choices = [{ index: 0, delta, finish_reason: finish }];
      const chunk = { ...base, object: "chat.completion.chunk", choices };
      response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };
    send(message, null);
    send({}, reason);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(wantedPort, address, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}/v1`,
    /** Set "refused" to answer like a provider that no longer accepts the key. */
    keys,
    ollama,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
