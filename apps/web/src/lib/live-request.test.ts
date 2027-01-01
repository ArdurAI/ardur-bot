import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { liveRequest } from "./live-request.js";

let server: ReadableStreamDefaultController<Uint8Array>;
const say = (text: string) => server.enqueue(new TextEncoder().encode(text));
const request = () => new Request("http://127.0.0.1/rpc/threads/subscribe", { method: "POST" });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (_: Request, { signal }: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        server = controller;
        signal?.addEventListener("abort", () => controller.error(signal.reason));
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("stays open as long as the server gives a sign of life", async () => {
  const response = await liveRequest(request(), {});
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const text = response.text();
  for (let count = 0; count < 20; count += 1) {
    await vi.advanceTimersByTimeAsync(5_000);
    say(":\n\n");
  }
  say("data: tea\n\n");
  server.close();
  expect(await text).toMatch(/data: tea\n\n$/);
});

it("ends when the connection went silent", async () => {
  const response = await liveRequest(request(), {});
  const ended = vi.fn();
  void response.text().catch(ended);
  say(":\n\n");
  await vi.advanceTimersByTimeAsync(19_000);
  expect(ended).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(ended).toHaveBeenCalledOnce();
});

it("gives up on a server that never answers", async () => {
  const neverAnswers = (_: Request, { signal }: RequestInit) => {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  };
  vi.stubGlobal("fetch", neverAnswers);
  const failed = vi.fn();
  void liveRequest(request(), {}).catch(failed);
  await vi.advanceTimersByTimeAsync(21_000);
  expect(failed).toHaveBeenCalledOnce();
});

it("still ends when the page leaves the chat", async () => {
  const page = new AbortController();
  const response = await liveRequest(new Request(request(), { signal: page.signal }), {});
  const ended = vi.fn();
  void response.text().catch(ended);
  page.abort();
  await vi.advanceTimersByTimeAsync(0);
  expect(ended).toHaveBeenCalledOnce();
});
