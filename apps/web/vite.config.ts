import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import type { DesktopStackProbeResponse } from "@ardurbot/contracts";
import {
  safeScreenProxyResponseHeaders,
  stripSensitiveHandshakeHeaders,
} from "@ardurbot/core/node/screen-proxy-response";
import { lingui } from "@lingui/vite-plugin";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { PreviewServer, ViteDevServer } from "vite";
import { defineConfig, loadEnv } from "vite";
import { resolveScreenProxySecret } from "../../packages/core/src/secrets-guard.ts";
import {
  resolveNovncTarget,
  safeProxyHeaders,
  watchScreenAuthorization,
} from "./src/screen-proxy.js";
import { ownHosts, PAGE_HEADERS } from "./src/server-address.js";

const webPort = Number(process.env.WEB_PORT ?? 5173);

// These come in through CSS, which the bundler's own licence report does not follow.
const CSS_PACKAGES = [
  "@fontsource-variable/instrument-sans",
  "@fontsource/ibm-plex-mono",
  "@fontsource/instrument-serif",
  "tailwindcss",
];

/** The project's own licence and notice, and the CSS packages' licences, for `dist/licenses`. */
function licenceFiles(): Array<{ fileName: string; source: string }> {
  const root = path.resolve(import.meta.dirname, "../..");
  const require = createRequire(import.meta.url);
  const css = CSS_PACKAGES.map((name) => {
    const folder = path.dirname(require.resolve(`${name}/package.json`));
    return `${name}\n\n${readFileSync(path.join(folder, "LICENSE"), "utf8").trim()}\n`;
  }).join("\n----------\n\n");
  return [
    { fileName: "licenses/LICENSE.txt", source: readFileSync(path.join(root, "LICENSE"), "utf8") },
    { fileName: "licenses/NOTICE.txt", source: readFileSync(path.join(root, "NOTICE"), "utf8") },
    { fileName: "licenses/fonts-and-css.txt", source: css },
  ];
}
const DESKTOP_STACK_PROBE_PATH = "/.well-known/ardurbot-desktop-stack";
const DESKTOP_STACK_TOKEN_HEADER = "x-ardurbot-desktop-stack-token";

function equalStackToken(expected: string, supplied: string | string[] | undefined) {
  if (expected === "" || typeof supplied !== "string") return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return (
    expectedBytes.byteLength === suppliedBytes.byteLength &&
    timingSafeEqual(expectedBytes, suppliedBytes)
  );
}

function attachDesktopStackProbe(
  server: ViteDevServer | PreviewServer,
  token: string,
  imageTag: string,
) {
  server.middlewares.use((req, res, next) => {
    if (req.url?.split("?", 1)[0] !== DESKTOP_STACK_PROBE_PATH) {
      next();
      return;
    }
    if (!equalStackToken(token, req.headers[DESKTOP_STACK_TOKEN_HEADER])) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    const body: DesktopStackProbeResponse = { ok: true, imageTag };
    res.statusCode = 200;
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify(body));
  });
}

function attachNovncProxy(server: ViteDevServer | PreviewServer, secret: string, api: string) {
  server.middlewares.use(async (req, res, next) => {
    if (!req.url?.startsWith("/novnc/")) {
      next();
      return;
    }
    const target = await resolveNovncTarget(req.url, secret, api);
    if (res.destroyed) return;
    if (!target) {
      res.statusCode = 403;
      res.end("Invalid or expired screen capability");
      return;
    }
    const headers = {
      ...safeProxyHeaders(req.headers),
      host: `${target.hostname}:${target.port}`,
    };
    const transport = target.protocol === "https:" ? https : http;
    let upstream: ClientRequest | undefined;
    let retries = 0;
    let retryPending = false;
    let stopChecking: () => void = () => undefined;
    const retryable = req.method === "GET";
    const scheduleRetry = (incoming?: IncomingMessage) => {
      if (!retryable || retryPending || retries >= 3 || res.destroyed) return false;
      retryPending = true;
      retries += 1;
      const delayMs = 50 * retries;
      const retry = () => {
        setTimeout(() => {
          retryPending = false;
          if (!res.destroyed) requestUpstream();
        }, delayMs);
      };
      if (incoming && !incoming.destroyed) {
        incoming.once("close", retry);
        incoming.destroy();
      } else {
        retry();
      }
      return true;
    };
    function requestUpstream() {
      if (res.destroyed) return;
      upstream = transport.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.path,
          method: req.method,
          headers,
          ...(target.protocol === "https:" ? { servername: target.hostname } : {}),
        },
        (incoming) => {
          if ((incoming.statusCode ?? 502) >= 500 && scheduleRetry(incoming)) {
            return;
          }
          res.writeHead(
            incoming.statusCode ?? 502,
            safeScreenProxyResponseHeaders(incoming.headers),
          );
          incoming.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (retryable && !res.headersSent && !res.destroyed && (retryPending || scheduleRetry())) {
          return;
        }
        stopChecking();
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res.statusCode = 502;
        res.end("Screen unavailable");
      });
      if (req.method === "GET" || req.readableEnded) upstream.end();
      else req.pipe(upstream);
    }
    stopChecking = watchScreenAuthorization(
      async () => Boolean(await resolveNovncTarget(req.url, secret, api)),
      () => {
        upstream?.destroy();
        res.destroy();
      },
    );
    res.once("close", () => {
      stopChecking();
      upstream?.destroy();
    });
    requestUpstream();
  });

  server.httpServer?.on("upgrade", async (req, socket, head) => {
    if (!req.url?.startsWith("/novnc/")) return;
    const target = await resolveNovncTarget(req.url, secret, api);
    if (socket.destroyed) return;
    if (!target) {
      socket.destroy();
      return;
    }
    const upstream =
      target.protocol === "https:"
        ? tls.connect({ port: target.port, host: target.hostname, servername: target.hostname })
        : net.connect(target.port, target.hostname);
    const stopChecking = watchScreenAuthorization(
      async () => Boolean(await resolveNovncTarget(req.url, secret, api)),
      () => {
        socket.destroy();
        upstream.destroy();
      },
    );
    socket.once("close", () => {
      stopChecking();
      upstream.destroy();
    });
    upstream.once("close", () => {
      stopChecking();
      socket.destroy();
    });
    upstream.once(target.protocol === "https:" ? "secureConnect" : "connect", () => {
      const headerLines = [
        `${req.method ?? "GET"} ${target.path} HTTP/1.1`,
        `Host: ${target.hostname}:${target.port}`,
      ];
      for (const [key, value] of Object.entries(safeProxyHeaders(req.headers))) {
        headerLines.push(`${key}: ${Array.isArray(value) ? value.join(",") : value}`);
      }
      upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      const responseChunks: Buffer[] = [];
      let responseSize = 0;
      let responseTail = Buffer.alloc(0);
      const forwardHandshake = (chunk: Buffer) => {
        responseChunks.push(chunk);
        responseSize += chunk.length;
        if (responseSize > 64 * 1024) {
          socket.destroy();
          upstream.destroy();
          return;
        }
        const boundarySearch = Buffer.concat([responseTail, chunk]);
        if (boundarySearch.indexOf("\r\n\r\n") < 0) {
          responseTail = Buffer.from(boundarySearch.subarray(-3));
          return;
        }
        const responseHead = Buffer.concat(responseChunks, responseSize);
        const safe = stripSensitiveHandshakeHeaders(responseHead);
        if (!safe) {
          socket.destroy();
          upstream.destroy();
          return;
        }
        upstream.off("data", forwardHandshake);
        socket.write(safe);
        upstream.pipe(socket);
      };
      upstream.on("data", forwardHandshake);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
}

export default defineConfig(({ mode }) => {
  const rootEnv =
    process.env.TESTKIT_SKIP_ROOT_ENV === "1"
      ? {}
      : loadEnv(mode, path.resolve(import.meta.dirname, "../.."), "");
  const api = process.env.API_PROXY_TARGET ?? rootEnv.API_PROXY_TARGET ?? "http://127.0.0.1:3100";
  const previewHost = process.env.ARDURBOT_HOST ?? rootEnv.ARDURBOT_HOST ?? "localhost";
  const screenProxySecret = () =>
    resolveScreenProxySecret({
      ...process.env,
      SCREEN_PROXY_SECRET: process.env.SCREEN_PROXY_SECRET ?? rootEnv.SCREEN_PROXY_SECRET,
      SANDBOX_SUPERVISOR_TOKEN:
        process.env.SANDBOX_SUPERVISOR_TOKEN ?? rootEnv.SANDBOX_SUPERVISOR_TOKEN,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? rootEnv.BETTER_AUTH_SECRET,
    });
  const performanceAssetDelayMs = Number(process.env.ARDURBOT_PERFORMANCE_ASSET_DELAY_MS ?? 0);
  const desktopStackToken =
    process.env.ARDURBOT_DESKTOP_STACK_TOKEN ?? rootEnv.ARDURBOT_DESKTOP_STACK_TOKEN ?? "";
  const imageTag = process.env.ARDURBOT_IMAGE_TAG ?? rootEnv.ARDURBOT_IMAGE_TAG ?? "edge";
  return {
    plugins: [
      react(),
      babel({ plugins: ["@lingui/babel-plugin-lingui-macro"] }),
      lingui(),
      tailwindcss(),
      {
        name: "ardurbot-licence-files",
        apply: "build",
        generateBundle() {
          for (const file of licenceFiles()) this.emitFile({ type: "asset", ...file });
        },
      },
      {
        name: "ardurbot-desktop-stack-probe",
        configureServer: (server) => attachDesktopStackProbe(server, desktopStackToken, imageTag),
        configurePreviewServer: (server) =>
          attachDesktopStackProbe(server, desktopStackToken, imageTag),
      },
      {
        name: "ardurbot-performance-asset-delay",
        configurePreviewServer(server) {
          if (!Number.isFinite(performanceAssetDelayMs) || performanceAssetDelayMs <= 0) return;
          server.middlewares.use((req, _res, next) => {
            const pathname = req.url?.split("?", 1)[0] ?? "/";
            if (
              ["/api", "/rpc", "/device", "/local/device-listener", "/local/system", "/novnc"].some(
                (prefix) => pathname.startsWith(prefix),
              )
            ) {
              next();
              return;
            }
            setTimeout(next, performanceAssetDelayMs);
          });
        },
      },
      {
        name: "ardurbot-novnc-proxy",
        configureServer: (server) => attachNovncProxy(server, screenProxySecret(), api),
        configurePreviewServer: (server) => attachNovncProxy(server, screenProxySecret(), api),
      },
    ],
    build: {
      manifest: true,
      // Every package that ends up in the bundle, with its licence text.
      license: { fileName: "licenses/third-party.md" },
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: "ide-codemirror",
                test: /(?:@codemirror|@lezer|style-mod|w3c-keyname|crelt)/,
              },
            ],
          },
        },
      },
    },
    server: {
      host: "127.0.0.1",
      port: webPort,
      strictPort: true,
      proxy: {
        "/api": { target: api, changeOrigin: true, ws: true },
        "/rpc": { target: api, changeOrigin: true },
        "/device": { target: api, changeOrigin: true },
        "/local/device-listener": { target: api, changeOrigin: true },
        "/local/system": { target: api, changeOrigin: true },
      },
    },
    preview: {
      // The Compose files pass 0.0.0.0. Started by hand, it is for this computer only.
      host: "127.0.0.1",
      port: Number(process.env.WEB_PORT ?? 5173),
      allowedHosts: ownHosts(previewHost, process.env.WEB_ORIGIN ?? rootEnv.WEB_ORIGIN),
      headers: PAGE_HEADERS,
      proxy: {
        "/api": { target: api, changeOrigin: true, ws: true },
        "/rpc": { target: api, changeOrigin: true },
        "/device": { target: api, changeOrigin: true },
        "/local/device-listener": { target: api, changeOrigin: true },
        "/local/system": { target: api, changeOrigin: true },
      },
    },
  };
});
