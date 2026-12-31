import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { preview } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { ownHosts, PAGE_HEADERS } from "./server-address.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function get(port: number, host: string) {
  return new Promise<{ status?: number; headers: Record<string, unknown> }>((resolve, reject) => {
    request(
      { port, host: "127.0.0.1", path: "/", headers: { host, accept: "text/html" } },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
      },
    )
      .on("error", reject)
      .end();
  });
}

describe("the address of the web server", () => {
  it("adds the host of the web address", () => {
    expect(ownHosts("localhost", "https://app.example.test")).toEqual([
      "localhost",
      "app.example.test",
    ]);
    expect(ownHosts("app.example.test", "https://app.example.test:8443")).toEqual([
      "app.example.test",
    ]);
    expect(ownHosts("localhost", undefined)).toEqual(["localhost"]);
    expect(ownHosts("localhost", "not an address")).toEqual(["localhost"]);
  });

  it("answers its own address only, and cannot be framed by others", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "web-address-"));
    cleanups.push(() => rm(root, { recursive: true }));
    await writeFile(path.join(root, "index.html"), "<p>tea</p>");
    const server = await preview({
      configFile: false,
      logLevel: "silent",
      root,
      build: { outDir: "." },
      preview: {
        host: "127.0.0.1",
        port: 0,
        allowedHosts: ownHosts("localhost", "https://app.example.test"),
        headers: PAGE_HEADERS,
      },
    });
    cleanups.push(() => server.close());
    const { port } = server.httpServer.address() as AddressInfo;
    const own = await get(port, "app.example.test");
    expect(own.status).toBe(200);
    expect(own.headers["content-security-policy"]).toBe("frame-ancestors 'self'");
    expect(own.headers["x-content-type-options"]).toBe("nosniff");
    expect((await get(port, "other.example.test")).status).toBe(403);
  });
});
